import Foundation
import Combine
import UIKit
import UserNotifications

enum SessionState: String {
    case disconnected = "Disconnected"
    case idle = "Ready"
    case listening = "Listening"
    case thinking = "Thinking"
    case speaking = "Speaking"
}

@MainActor
class SessionViewModel: ObservableObject {
    @Published var state: SessionState = .disconnected
    @Published var transcript: [TranscriptMessage] = []
    @Published var currentTranscription: String = ""
    @Published var isConnected: Bool = false
    @Published var errorMessage: String?
    @Published var isProcessing: Bool = false {
        didSet { if !isProcessing { thinkingCue.stop() } }
    }
    @Published var connectionMode: ClaudeBridge.ConnectionMode = .channel

    @Published var config: ClaudeConfig {
        didSet {
            bridge.updateConfig(config)
            speechManager.configureElevenLabs(
                apiKey: config.usesElevenLabs ? config.elevenLabsAPIKey : "",
                voiceId: config.elevenLabsVoiceId,
                expressive: config.usesExpressiveVoice,
                inPrivate: config.elevenLabsInPrivate != false
            )
            speechManager.setVoice(config.elevenLabsVoiceId)
            speechManager.setAppleVoice(config.appleVoiceId)
            speechManager.setPauseThreshold(config.speechPauseThreshold)
            config.save()
        }
    }

    // Frame sources
    @Published var activeFrameSource: FrameSourceType = .iPhone {
        didSet { switchFrameSource() }
    }
    @Published var frameSourceStatus: FrameSourceStatus = .disconnected
    @Published var rayBanFrame: UIImage?

    // Mode system
    @Published var modeManager = ModeManager()

    // Conversations (each one is a Claude session on the server)
    @Published var conversations: [ConversationSummary] = []
    @Published var currentConversationId: String?
    @Published var currentConversationTitle: String = ""
    /// Talking to the private model on the server instead of Claude.
    @Published private(set) var isPrivate = PrivateMode.isOn
    @Published private(set) var isTakingPhoto = false

    // QR/Barcode toast
    @Published var codeToastMessage: String?
    @Published var codeToastDetectedCode: DetectedCode?

    let bridge: ClaudeBridge
    let speechManager = SpeechManager()
    let cameraManager = CameraManager()
    let rayBanManager = RayBanManager()
    private let thinkingCue = ThinkingCue()
    /// The last reply came while the user was talking, so it was shown but not spoken.
    private var lastReplyUnheard = false
    private var cancellables = Set<AnyCancellable>()
    /// Lines waiting for their turn: one is spoken at a time, and never over the user.
    private var speechQueue: [ClaudeReply] = []
    /// The trigger phrase is on and has not been heard yet.
    @Published private(set) var isWaitingForPhrase = false
    /// The trigger phrase was heard and the message can follow.
    @Published private(set) var isExpectingMessage = false

    // Conversation mode: while true, the mic reopens by itself whenever nothing else is happening.
    @Published private(set) var wantsListening = false
    private var isVoiceMode = false
    private var listeningWatchdog: Timer?
    /// The mic is given up until then so Siri (or a call) can have it.
    private var steppedAsideUntil: Date?
    private var isSteppedAside: Bool {
        guard let until = steppedAsideUntil else { return false }
        if until > Date() { return true }
        steppedAsideUntil = nil
        return false
    }

    init(config: ClaudeConfig = ClaudeConfig.load()) {
        self.config = config
        self.bridge = ClaudeBridge(config: config)
        setupBindings()
        setupBridgeCallbacks()
        setupCodeDetection()
        rayBanManager.startMonitoringRegistration()
        speechManager.configureElevenLabs(
            apiKey: config.usesElevenLabs ? config.elevenLabsAPIKey : "",
            voiceId: config.elevenLabsVoiceId,
            expressive: config.usesExpressiveVoice,
            inPrivate: config.elevenLabsInPrivate != false
        )
        speechManager.setAppleVoice(config.appleVoiceId)

        // Forward Ray-Ban frames for SwiftUI reactivity
        rayBanManager.$latestImage
            .receive(on: RunLoop.main)
            .assign(to: &$rayBanFrame)

        // Forward Ray-Ban connection status
        rayBanManager.$connectionStatus
            .receive(on: RunLoop.main)
            .sink { [weak self] status in
                guard let self, self.activeFrameSource == .rayBan else { return }
                self.frameSourceStatus = status
            }
            .store(in: &cancellables)

        // Forward bridge connection state
        bridge.$isConnected
            .receive(on: RunLoop.main)
            .assign(to: &$isConnected)

        bridge.$mode
            .receive(on: RunLoop.main)
            .assign(to: &$connectionMode)

        listeningWatchdog = Timer.scheduledTimer(withTimeInterval: 1.0, repeats: true) { [weak self] _ in
            Task { @MainActor [weak self] in self?.keepListening() }
        }
    }

    // MARK: - Bridge Callbacks

    private func setupBridgeCallbacks() {
        // When Claude replies via the channel
        bridge.onReply = { [weak self] reply in
            Task { @MainActor [weak self] in self?.receive(reply) }
        }

        // The server has the message and Claude is on it
        bridge.onThinking = { [weak self] _ in
            Task { @MainActor [weak self] in
                guard let self, self.isProcessing else { return }
                self.thinkingCue.messageReceived()
            }
        }
        thinkingCue.canTick = { [weak self] in
            guard let self else { return false }
            return self.isConnected && !self.isUserTalking && !self.speechManager.isSpeaking
        }

        bridge.onStatus = { [weak self] status in
            Task { @MainActor [weak self] in
                guard let self else { return }
                if status == "connected" {
                    self.state = .idle
                    self.errorMessage = nil
                    self.wantsListening = self.isVoiceMode
                    if !self.isVoiceMode && !self.speechManager.isSpeaking { AudioSessionManager.shared.rest() }
                    self.startActiveFrameSource()
                    await self.loadCurrentConversation()
                    // The reply may have come while the connection was down
                    if self.transcript.last?.role == .assistant { self.isProcessing = false }
                }
            }
        }

        // Claude asked to see: take one photo and send it
        bridge.onCaptureRequest = { [weak self] captureId in
            Task { @MainActor [weak self] in
                guard let self else { return }
                let photo = await self.capturePhotoForLook()
                if let photo {
                    self.transcript.append(TranscriptMessage(role: .photo, text: "", imageData: photo))
                }
                await self.bridge.uploadPhoto(captureId: captureId, image: photo)
            }
        }

        bridge.onConversation = { [weak self] id, title in
            Task { @MainActor [weak self] in
                self?.currentConversationId = id
                self?.currentConversationTitle = title
            }
        }

        // The server's filter decided the message was not meant for Claude: drop or stop the reply
        bridge.onCancel = { [weak self] replyId in
            Task { @MainActor [weak self] in
                guard let self else { return }
                self.speechQueue.removeAll { $0.id == replyId }
                if self.speakingReplyId == replyId && self.speechManager.isSpeaking {
                    self.speechManager.stopSpeaking()
                    self.finishedSpeaking(nil)
                }
            }
        }

        // The server needs an app opened on the phone, such as Spotify so music can play
        bridge.onOpenApp = { url, title in
            Task { @MainActor in AppOpener.open(url, title: title) }
        }

        bridge.onDisconnect = { [weak self] in
            Task { @MainActor in
                self?.state = .disconnected
            }
        }
    }

    // MARK: - Speaking replies

    private func receive(_ reply: ClaudeReply) {
        if !reply.isStored {
            transcript.append(TranscriptMessage(role: .assistant, text: VoiceTags.removed(from: reply.text)))
        }
        if reply.kind == .answer {
            isProcessing = false
            if isUserTalking {
                lastReplyUnheard = true
                speechQueue.removeAll { $0.kind == .interim }
                state = .listening
                return
            }
        }
        // It came while the app was away and is in the chat. Read out only in voice mode.
        if reply.isStored && !isVoiceMode { return }
        // An interim line is only worth saying now; the result of a job waits for a quiet moment
        if reply.kind == .interim && isUserTalking { return }
        speechQueue.append(reply)
        speakNext()
    }

    private var speakingReplyId: String?

    private func speakNext() {
        guard !isSteppedAside, isConnected, !speechQueue.isEmpty, !speechManager.isSpeaking, !isUserTalking else { return }
        let reply = speechQueue.removeFirst()
        speakingReplyId = reply.id
        state = .speaking
        if let audioURL = reply.audioURL, let url = URL(string: audioURL) {
            speechManager.playRemoteAudio(url: url, text: reply.text) { [weak self] in
                Task { @MainActor in self?.finishedSpeaking(reply) }
            }
        } else {
            speechManager.speak(reply.text)
            observeSpeechCompletion { [weak self] in self?.finishedSpeaking(reply) }
        }
    }

    private func finishedSpeaking(_ reply: ClaudeReply?) {
        guard isConnected, state == .speaking else { return }
        if !speechQueue.isEmpty {
            speakNext()
            if speechManager.isSpeaking { return }
        }
        guard wantsListening else {
            state = isProcessing ? .thinking : .idle
            return
        }
        if reply?.kind != .interim { speechManager.openForMessage(seconds: SpeechManager.answerTime) }
        startListening()
    }

    /// The user wants to talk: what Claude was about to say about the current work is out of date.
    private func dropInterimLines() {
        speechQueue.removeAll { $0.kind == .interim }
    }

    // MARK: - QR/Barcode Detection

    private func setupCodeDetection() {
        cameraManager.$lastDetectedCode
            .compactMap { $0 }
            .receive(on: RunLoop.main)
            .sink { [weak self] code in
                guard let self else { return }
                self.handleDetectedCode(code)
            }
            .store(in: &cancellables)
    }

    private func handleDetectedCode(_ code: DetectedCode) {
        if modeManager.activeMode.id == "qr_scanner" {
            // In QR Scanner mode: automatically send to Claude
            let message = "I scanned a \(code.type) code: \(code.value). What is this?"
            Task { await self.sendText(message) }
        } else {
            // In other modes: show a toast notification
            codeToastDetectedCode = code
            codeToastMessage = "\(code.type): \(code.value)"
            // Auto-dismiss toast after 5 seconds
            DispatchQueue.main.asyncAfter(deadline: .now() + 5.0) { [weak self] in
                if self?.codeToastDetectedCode?.timestamp == code.timestamp {
                    self?.codeToastMessage = nil
                    self?.codeToastDetectedCode = nil
                }
            }
        }
    }

    func sendCodeToChat(_ code: DetectedCode) {
        codeToastMessage = nil
        codeToastDetectedCode = nil
        let message = "I scanned a \(code.type) code: \(code.value). What is this?"
        Task { await self.sendText(message) }
    }

    func copyCodeToClipboard(_ code: DetectedCode) {
        UIPasteboard.general.string = code.value
        codeToastMessage = "Copied!"
        DispatchQueue.main.asyncAfter(deadline: .now() + 1.5) { [weak self] in
            self?.codeToastMessage = nil
            self?.codeToastDetectedCode = nil
        }
    }

    // MARK: - Connection

    func connect() async {
        errorMessage = nil

        // Try channel mode first (WebSocket -> Claude Code session)
        bridge.mode = .channel
        bridge.connectWebSocket()

        // Also check health endpoint for status
        do {
            let health = try await bridge.checkHealth()
            if health.status == "ok" {
                print("[Session] Channel server health OK")
            }
        } catch {
            print("[Session] Health check failed (channel may still connect via WS): \(error.localizedDescription)")
        }
    }

    func disconnect() {
        wantsListening = false
        isProcessing = false
        speechQueue.removeAll()
        speechManager.stopListening()
        speechManager.stopSpeaking()
        cameraManager.stop()
        rayBanManager.stop()
        bridge.disconnect()
        frameSourceStatus = .disconnected
        state = .disconnected
    }

    func connectGlasses() async {
        await rayBanManager.register()
    }

    // MARK: - Frame Source

    private func switchFrameSource() {
        cameraManager.stop()
        rayBanManager.stop()

        if activeFrameSource == .rayBan {
            // Retry mic routing after DAT SDK has had time to set up streaming
            // The SDK may reset the audio route when it starts
            for delay in [0.5, 1.5, 3.0] {
                DispatchQueue.main.asyncAfter(deadline: .now() + delay) { [weak self] in
                    guard self?.wantsListening == true else { return }
                    AudioSessionManager.shared.routeToBluetoothMicIfAvailable()
                }
            }
            if isConnected && wantsListening && !speechManager.isListening {
                DispatchQueue.main.asyncAfter(deadline: .now() + 2.0) { [weak self] in
                    guard let self, self.wantsListening else { return }
                    self.startListening()
                }
            }
        }
        startActiveFrameSource()
    }

    private func startActiveFrameSource() {
        do {
            switch activeFrameSource {
            case .iPhone:
                cameraManager.configure(frameInterval: config.videoFrameInterval, jpegQuality: config.videoJPEGQuality)
                try cameraManager.start()
                frameSourceStatus = .connected
            case .rayBan:
                rayBanManager.configure(frameInterval: config.videoFrameInterval, jpegQuality: config.videoJPEGQuality)
                try rayBanManager.start()
            }
            errorMessage = nil
        } catch {
            frameSourceStatus = .error(error.localizedDescription)
            errorMessage = error.localizedDescription
        }
    }

    // MARK: - Interrupt

    func interruptSpeaking() {
        guard wantsListening else {
            dropInterimLines()
            speechManager.stopSpeaking()
            AudioSessionManager.shared.rest()
            state = isProcessing ? .thinking : .idle
            return
        }
        // Set first, so the end of playback does not also restart the mic and lose the first words
        state = .listening
        dropInterimLines()
        speechManager.openForMessage(seconds: SpeechManager.answerTime)
        print("[Session] Speaking interrupted by user — resuming listening")
        if speechManager.stopSpeakingAndKeepListening() { return }
        // Brief delay for audio session to settle after stopping playback
        DispatchQueue.main.asyncAfter(deadline: .now() + 0.3) { [weak self] in
            guard let self, self.wantsListening, !self.speechManager.isListening else { return }
            self.startListening()
        }
    }

    // MARK: - Voice

    /// The mic is open by itself only while the voice screen is.
    func setVoiceMode(_ on: Bool) {
        isVoiceMode = on
        wantsListening = on && isConnected
        if wantsListening {
            if !speechManager.isListening && !speechManager.isSpeaking { startListening() }
        } else {
            speechManager.stopListening()
            currentTranscription = ""
            if !speechManager.isSpeaking {
                AudioSessionManager.shared.rest()
                if isConnected { state = isProcessing ? .thinking : .idle }
            }
        }
    }

    /// The app is no longer on screen. Voice mode goes on in the pocket; anything else is quiet,
    /// or iOS would finish a half-spoken sentence the next time the app opens.
    func leftScreen() {
        guard !isVoiceMode else { return }
        wantsListening = false
        speechQueue.removeAll()
        speechManager.stopSpeaking()
        speechManager.stopListening()
        currentTranscription = ""
        AudioSessionManager.shared.rest()
        if isConnected { state = isProcessing ? .thinking : .idle }
    }

    func toggleListening() {
        if speechManager.isListening {
            wantsListening = false
            speechManager.stopListening()
            AudioSessionManager.shared.rest()
            state = isProcessing ? .thinking : .idle
        } else {
            wantsListening = true
            startListening()
        }
    }

    /// Reopen the mic when it closed by itself: recognition timed out, the audio route changed,
    /// or the input was not ready yet. Runs once a second and fails quietly until it works.
    private func keepListening() {
        if isSteppedAside { return }
        speechManager.followMusic()
        if wantsListening { speechManager.keepListeningForInterruption() }
        speechManager.maintainListening()
        speakNext()
        // In channel mode the mic is open while Claude thinks, so more can be added to the message
        guard wantsListening, isConnected, !isProcessing || bridge.mode == .channel,
              !speechManager.isListening, !speechManager.isSpeaking else { return }
        do {
            try speechManager.startListening()
            state = isProcessing ? .thinking : .listening
            if errorMessage?.hasPrefix("Mic:") == true {
                errorMessage = nil
            }
        } catch {
            state = isProcessing ? .thinking : .idle
        }
    }

    private var isUserTalking: Bool {
        speechManager.isListening && (!currentTranscription.isEmpty || speechManager.isExpectingMessage)
    }

    func startListening() {
        if speechManager.isSpeaking {
            speechManager.stopSpeaking()
        }
        do {
            try speechManager.startListening()
            state = isProcessing ? .thinking : .listening
            errorMessage = nil
        } catch {
            errorMessage = "Mic: \(error.localizedDescription)"
        }
    }

    private func setupBindings() {
        speechManager.$transcribedText
            .receive(on: RunLoop.main)
            .assign(to: &$currentTranscription)
        speechManager.$isWaitingForPhrase
            .receive(on: RunLoop.main)
            .assign(to: &$isWaitingForPhrase)
        speechManager.$isExpectingMessage
            .receive(on: RunLoop.main)
            .assign(to: &$isExpectingMessage)
        speechManager.onPhraseAlone = { [weak self] in self?.thinkingCue.goAhead() }

        speechManager.onSpeechPause = { [weak self] text in
            Task { @MainActor in
                await self?.handleUserSpeech(text)
            }
        }

        speechManager.transcribe = { [weak self] wav in await self?.bridge.transcribe(wav) }
        speechManager.canInterrupt = { [weak self] in self?.wantsListening ?? false }
        speechManager.onInterrupted = { [weak self] in
            // The mic is already open and has the first words, so do not restart it
            self?.state = .listening
            self?.dropInterimLines()
        }

        speechManager.setPauseThreshold(config.speechPauseThreshold)

        // "Hey Siri" / "stop listening": let go of the mic for a while so Siri can hear the user
        speechManager.$transcribedText
            .receive(on: RunLoop.main)
            .sink { [weak self] text in
                guard let self, !text.isEmpty, StepAsidePhrase.matches(text) else { return }
                self.stepAside(for: StepAsidePhrase.seconds)
            }
            .store(in: &cancellables)

        // Siri, a call or another app took the audio session: stay out of its way until it is done
        NotificationCenter.default.publisher(for: .audioInterruptionBegan)
            .receive(on: RunLoop.main)
            .sink { [weak self] _ in
                guard let self else { return }
                self.speechManager.stopListening()
                self.speechManager.stopSpeaking()
                self.state = .idle
                // Ended normally clears this; the limit covers an end that never arrives
                self.steppedAsideUntil = Date().addingTimeInterval(60)
            }
            .store(in: &cancellables)
        NotificationCenter.default.publisher(for: .audioInterruptionEnded)
            .receive(on: RunLoop.main)
            .sink { [weak self] _ in
                guard let self else { return }
                // Give Siri a moment to finish talking before the mic comes back
                self.steppedAsideUntil = Date().addingTimeInterval(2)
            }
            .store(in: &cancellables)
    }

    /// Close the mic and give up the audio session so Siri can listen, then come back by itself.
    func stepAside(for seconds: TimeInterval) {
        guard !isSteppedAside else { return }
        print("[Session] Stepping aside for \(Int(seconds))s so Siri can hear")
        steppedAsideUntil = Date().addingTimeInterval(seconds)
        speechManager.stopListening()
        speechManager.stopSpeaking()
        speechManager.transcribedText = ""
        currentTranscription = ""
        state = isProcessing ? .thinking : .idle
        // Short delay so the engine is fully stopped before the session is released
        DispatchQueue.main.asyncAfter(deadline: .now() + 0.3) {
            AudioSessionManager.shared.deactivate()
        }
        DispatchQueue.main.asyncAfter(deadline: .now() + seconds) { [weak self] in
            guard let self, !self.isSteppedAside else { return }
            self.keepListening()
        }
    }

    // MARK: - Send Message

    func sendText(_ text: String) async {
        guard !text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else { return }
        await handleUserSpeech(text.trimmingCharacters(in: .whitespacesAndNewlines))
    }

    /// What Claude is told about how to answer; the server passes it on when it changes.
    private var modeNote: String {
        let mode = "\(modeManager.activeMode.name). \(modeManager.activeMode.systemPrompt)"
        return voiceNote.map { "\(mode) \($0)" } ?? mode
    }

    /// How to write for the voice that will read the reply, when it can act.
    private var voiceNote: String? {
        guard config.usesExpressiveVoice, !PrivateMode.isOn || config.elevenLabsInPrivate != false else { return nil }
        return VoiceTags.instructions
    }

    private func handleUserSpeech(_ text: String) async {
        // Talking again before the reply adds to the message Claude is already working on
        if StepAsidePhrase.matches(text) { stepAside(for: StepAsidePhrase.seconds); return }
        let isAddition = isProcessing
        guard !isAddition || bridge.mode == .channel else { return }
        if PrivateMode.isOn, bridge.mode != .channel {
            errorMessage = "Private mode needs the home server. Nothing was sent."
            return
        }
        if !isVoiceMode { // the mic button in the chat takes one message
            wantsListening = false
            speechManager.stopListening()
        }
        isProcessing = true

        if isAddition, let index = transcript.lastIndex(where: { $0.role == .user }) {
            transcript[index].text += " \(text)"
        } else {
            transcript.append(TranscriptMessage(role: .user, text: text))
        }
        currentTranscription = ""
        state = .thinking
        errorMessage = nil

        // No photo is sent with a question. Claude asks for one (onCaptureRequest) when told to look.
        let mode = modeNote
        let source = activeFrameSource == .rayBan ? "rayban" : "iphone"

        if bridge.mode == .channel {
            bridge.sendMessage(text: text, source: source, mode: mode, voice: voiceNote, lastReplyUnheard: lastReplyUnheard)
            lastReplyUnheard = false
            keepListening()
            // Reply comes back via onReply callback — don't set isProcessing = false here

        } else {
            // Gateway mode: REST fallback
            do {
                let response = try await bridge.chatREST(text: "[Mode: \(mode)]\n\nUser: \(text)")
                transcript.append(TranscriptMessage(
                    role: .assistant,
                    text: response.text,
                    toolCalls: response.tool_calls
                ))
                state = .speaking
                speechManager.speak(response.text)
                observeSpeechCompletion { [weak self] in self?.finishedSpeaking(nil) }
            } catch {
                errorMessage = error.localizedDescription
                state = .idle
            }
            isProcessing = false
        }
    }

    private func observeSpeechCompletion(_ completion: @escaping () -> Void) {
        speechManager.$isSpeaking
            .dropFirst()
            .filter { !$0 }
            .first()
            .receive(on: RunLoop.main)
            .sink { _ in completion() }
            .store(in: &cancellables)
    }

    func resetConversation() async {
        await startNewConversation()
    }

    // MARK: - Photos on request

    /// Photo button: take one with the glasses (or the phone camera in use) and send it.
    func takeAndSendPhoto(text: String = "") async {
        guard isConnected, !isTakingPhoto else { return }
        isTakingPhoto = true
        defer { isTakingPhoto = false }
        let wasPrivate = PrivateMode.isOn
        guard let photo = await capturePhotoForLook() else {
            errorMessage = activeFrameSource == .rayBan
                ? "No photo came from the glasses. Check that they are on and connected in Settings."
                : "The phone camera is not ready."
            return
        }
        guard wasPrivate == PrivateMode.isOn else { return } // switched while the photo was taken
        await sendPhoto(photo, text: text)
    }

    /// Send a photo picked from the library. Drawn again first, which drops its location and other details.
    func sendPickedPhoto(_ data: Data, text: String = "") async {
        guard isConnected, let image = UIImage(data: data) else {
            errorMessage = "Could not read that photo"
            return
        }
        let scale = min(1, 2048 / max(image.size.width * image.scale, image.size.height * image.scale))
        let size = CGSize(width: image.size.width * image.scale * scale, height: image.size.height * image.scale * scale)
        let format = UIGraphicsImageRendererFormat()
        format.scale = 1
        let jpeg = UIGraphicsImageRenderer(size: size, format: format).jpegData(withCompressionQuality: 0.88) { _ in
            image.draw(in: CGRect(origin: .zero, size: size))
        }
        await sendPhoto(jpeg, text: text)
    }

    private func sendPhoto(_ photo: Data, text: String) async {
        guard bridge.mode == .channel else { return }
        speechQueue.removeAll()
        speechManager.stopSpeaking()
        isProcessing = true
        errorMessage = nil
        if !text.isEmpty { transcript.append(TranscriptMessage(role: .user, text: text)) }
        transcript.append(TranscriptMessage(role: .photo, text: "", imageData: photo))
        state = .thinking
        let mode = modeNote
        bridge.sendMessage(text: text, image: photo, source: "photo", mode: mode, voice: voiceNote, lastReplyUnheard: lastReplyUnheard)
        lastReplyUnheard = false
        keepListening()
    }

    private func capturePhotoForLook() async -> Data? {
        switch activeFrameSource {
        case .iPhone:
            return cameraManager.consumeFrame()
        case .rayBan:
            if let photo = await rayBanManager.capturePhoto() {
                return photo
            }
            return rayBanManager.consumeFrame()
        }
    }

    // MARK: - Conversations

    private func apply(_ response: ConversationListResponse, leavingPrivate: Bool = false) {
        let current = response.conversations.first { $0.id == response.current }
        let nowPrivate = current?.local == true
        if PrivateMode.isOn && !nowPrivate && !leavingPrivate {
            // Only the switch turns private mode off, so bring the server along instead
            Task { await setPrivate(true) }
            return
        }
        conversations = response.conversations
        currentConversationId = response.current
        currentConversationTitle = current?.title ?? ""
        if nowPrivate != PrivateMode.isOn {
            speechManager.stopListening() // half a sentence must not go to the other model
            PrivateMode.isOn = nowPrivate
        }
        isPrivate = nowPrivate
        if let messages = response.messages {
            transcript = messages.map { message in
                switch message.role {
                case "user":
                    return TranscriptMessage(role: .user, text: message.text)
                case "photo":
                    return TranscriptMessage(role: .photo, text: "", imagePath: message.image)
                default:
                    return TranscriptMessage(role: .assistant, text: VoiceTags.removed(from: message.text))
                }
            }
        }
    }

    private func leaveCurrentExchange() {
        speechQueue.removeAll()
        speechManager.stopSpeaking()
        speechManager.stopListening() // voice mode opens it again, without what was half said
        if !isVoiceMode { wantsListening = false }
        currentTranscription = ""
        isProcessing = false
        errorMessage = nil
        if isConnected && state != .listening {
            state = .idle
        }
    }

    func refreshConversations() async {
        guard let response = try? await bridge.listConversations() else { return }
        apply(response)
    }

    private func loadCurrentConversation() async {
        guard let list = try? await bridge.listConversations(),
              let response = try? await bridge.selectConversation(id: list.current) else { return }
        apply(response)
    }

    func startNewConversation() async {
        leaveCurrentExchange()
        do {
            apply(try await bridge.newConversation())
        } catch {
            errorMessage = "Could not start a new conversation"
        }
    }

    func selectConversation(_ id: String) async {
        leaveCurrentExchange()
        do {
            apply(try await bridge.selectConversation(id: id))
        } catch {
            errorMessage = "Could not open that conversation"
        }
    }

    func setPrivate(_ on: Bool) async {
        leaveCurrentExchange()
        if on { PrivateMode.isOn = true } // from this moment, whatever the server answers
        do {
            apply(try await bridge.setPrivate(on), leavingPrivate: !on)
        } catch {
            isPrivate = PrivateMode.isOn
            errorMessage = on ? "Private mode could not start on the server. Nothing you say is sent." : "Could not leave private mode"
        }
    }

    func loadPersonality() async throws -> String {
        try await bridge.personality()
    }

    func savePersonality(_ text: String) async throws {
        try await bridge.setPersonality(text)
    }

    func setRemote(_ id: String, on: Bool) async {
        do {
            apply(try await bridge.setRemote(id: id, on: on))
        } catch {
            errorMessage = on ? "Could not open it in Remote Control" : "Could not take it back"
        }
    }

    func deleteConversation(_ id: String) async {
        if id == currentConversationId { leaveCurrentExchange() }
        do {
            apply(try await bridge.deleteConversation(id: id))
        } catch {
            errorMessage = "Could not delete that conversation"
        }
    }
}

/// Opens another app for the server. iOS only lets an app open another while it is on screen,
/// so otherwise the user gets a notification to tap.
@MainActor
enum AppOpener {
    static let urlKey = "openURL"

    static func requestPermission() {
        UNUserNotificationCenter.current().requestAuthorization(options: [.alert, .sound]) { _, _ in }
    }

    static func open(_ url: URL, title: String) {
        if UIApplication.shared.applicationState == .active {
            UIApplication.shared.open(url) { opened in
                if !opened { notify(url, title: title) }
            }
        } else {
            notify(url, title: title)
        }
    }

    private static func notify(_ url: URL, title: String) {
        let content = UNMutableNotificationContent()
        content.title = title
        content.body = "Tap to open it."
        content.sound = .default
        content.interruptionLevel = .timeSensitive
        content.userInfo = [urlKey: url.absoluteString]
        UNUserNotificationCenter.current().add(
            UNNotificationRequest(identifier: "open-\(url.scheme ?? "app")", content: content, trigger: nil))
    }
}

/// Tapping one of AppOpener's notifications opens its app.
final class NotificationTapHandler: NSObject, UNUserNotificationCenterDelegate {
    static let shared = NotificationTapHandler()

    func userNotificationCenter(_ center: UNUserNotificationCenter, didReceive response: UNNotificationResponse,
                                withCompletionHandler completionHandler: @escaping () -> Void) {
        if let text = response.notification.request.content.userInfo[AppOpener.urlKey] as? String,
           let url = URL(string: text) {
            DispatchQueue.main.async { UIApplication.shared.open(url) }
        }
        completionHandler()
    }

    // Shown even while the app is open (it is opened straight away then, so this is rare)
    func userNotificationCenter(_ center: UNUserNotificationCenter, willPresent notification: UNNotification,
                                withCompletionHandler completionHandler: @escaping (UNNotificationPresentationOptions) -> Void) {
        completionHandler([.banner, .sound])
    }
}
