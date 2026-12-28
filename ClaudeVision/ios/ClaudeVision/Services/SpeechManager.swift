import Foundation
import Speech
import AVFoundation

// MARK: - ElevenLabs Voice Directory

struct ElevenLabsVoice: Identifiable, Hashable {
    let id: String
    let name: String
    let description: String

    /// The voices this account has. Asked for each time, because ElevenLabs retires its stock voices.
    static func all(apiKey: String) async throws -> [ElevenLabsVoice] {
        struct Response: Decodable {
            struct Voice: Decodable {
                let voice_id: String
                let name: String
                let description: String?
            }
            let voices: [Voice]
        }
        var request = URLRequest(url: URL(string: "https://api.elevenlabs.io/v1/voices")!)
        request.setValue(apiKey, forHTTPHeaderField: "xi-api-key")
        request.timeoutInterval = 15
        let (data, response) = try await URLSession.shared.data(for: request)
        try ElevenLabsTTSClient.check(response, data)
        return try JSONDecoder().decode(Response.self, from: data).voices.map { voice in
            let parts = voice.name.components(separatedBy: " - ") // "Sarah - Mature, Reassuring"
            return ElevenLabsVoice(id: voice.voice_id, name: parts[0],
                                   description: parts.count > 1 ? parts[1] : voice.description ?? "")
        }
    }
}

// MARK: - ElevenLabs REST TTS Client (no package dependency)

class ElevenLabsTTSClient {
    /// Why ElevenLabs did not speak the last time; empty when it did. Shown in Settings.
    static let problemKey = "elevenLabsProblem"

    static func check(_ response: URLResponse, _ data: Data) throws {
        let status = (response as? HTTPURLResponse)?.statusCode ?? 0
        guard status != 200 else { return }
        struct Failure: Decodable {
            struct Detail: Decodable { let message: String? }
            let detail: Detail
        }
        let reason = (try? JSONDecoder().decode(Failure.self, from: data))?.detail.message ?? "error \(status)"
        throw NSError(domain: "ElevenLabs", code: status, userInfo: [NSLocalizedDescriptionKey: reason])
    }

    private let apiKey: String
    private let session = URLSession.shared

    init(apiKey: String) {
        self.apiKey = apiKey
    }

    func synthesize(text: String, voiceId: String, expressive: Bool) async throws -> Data {
        // Use streaming endpoint for lower time-to-first-byte
        let url = URL(string: "https://api.elevenlabs.io/v1/text-to-speech/\(voiceId)/stream")!
        var request = URLRequest(url: url)
        request.httpMethod = "POST"
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        request.setValue("audio/mpeg", forHTTPHeaderField: "Accept")
        request.setValue(apiKey, forHTTPHeaderField: "xi-api-key")
        request.timeoutInterval = expressive ? 25 : 15

        let body: [String: Any] = [
            "text": expressive ? text : VoiceTags.removed(from: text),
            "model_id": expressive ? "eleven_v4" : "eleven_flash_v2_5",
            // Lower stability varies the delivery more
            "voice_settings": ["stability": expressive ? 0.35 : 0.5, "similarity_boost": 0.75]
        ]
        request.httpBody = try JSONSerialization.data(withJSONObject: body)

        let (data, response) = try await session.data(for: request)
        try Self.check(response, data)
        return data
    }
}

// MARK: - Audio Player for MP3 data

class AudioDataPlayer: NSObject, AVAudioPlayerDelegate {
    static let shared = AudioDataPlayer()
    private var player: AVAudioPlayer?
    private var isPaused = false
    private var completion: (() -> Void)?

    /// `keepsMicOpen` leaves the audio session in its recording setup so the user can interrupt.
    func play(data: Data, keepsMicOpen: Bool = false, completion: @escaping () -> Void) {
        self.completion = completion

        do {
            if !keepsMicOpen {
                let session = AVAudioSession.sharedInstance()
                try session.setCategory(.playback, mode: .spokenAudio, options: [.duckOthers])
                try session.setActive(true)
            }

            player = try AVAudioPlayer(data: data)
            player?.delegate = self
            player?.play()
        } catch {
            print("[AudioPlayer] Error: \(error)")
            completion()
        }
    }

    func pause() {
        guard let player, player.isPlaying else { return }
        player.pause()
        isPaused = true
    }

    func resume() {
        guard isPaused else { return }
        isPaused = false
        player?.play()
    }

    func stop() {
        isPaused = false
        player?.stop()
        player = nil
        completion?()
        completion = nil
    }

    func audioPlayerDidFinishPlaying(_ player: AVAudioPlayer, successfully flag: Bool) {
        Task { @MainActor in
            self.completion?()
            self.completion = nil
        }
    }
}

// MARK: - Speech Manager

@MainActor
class SpeechManager: NSObject, ObservableObject {
    // STT state
    @Published var transcribedText: String = ""
    @Published var isListening: Bool = false
    @Published var isSpeaking: Bool = false

    // STT
    private let speechRecognizer = SFSpeechRecognizer(locale: Locale(identifier: "en-US"))
    private var recognitionRequest: SFSpeechAudioBufferRecognitionRequest?
    private var recognitionTask: SFSpeechRecognitionTask?
    private let audioEngine = AVAudioEngine()
    private var recognitionID = 0

    // Interrupting: while Claude speaks the mic stays open, and this decides if the user is talking.
    private var interruptionDetector: InterruptionDetector?
    private var wasInterrupted = false
    var canInterrupt: () -> Bool = { false }
    /// Called just before playback stops because the user started talking.
    var onInterrupted: (() -> Void)?

    // A voice over Claude's pauses the playback at once. Words then make it a real interruption;
    // without any it was a noise, and playback goes on where it stopped.
    private var isHeld = false
    private var holdTimer: Timer?
    private var voicedTime: TimeInterval = 0
    private var lastVoiced = Date.distantPast
    private var speakingStarted = Date.distantPast
    /// How far above the background a voice must be. Goes up after each false alarm in a reply.
    private var holdRatio: Float = 3.5
    private static let voiceBeforeHold: TimeInterval = 0.2
    private static let holdTime: TimeInterval = 1.5

    // Trigger phrase: what the words being heard are for
    private enum Capture {
        case waiting      // ignored until the phrase is heard
        case message      // all of it is the message
        case afterPhrase  // the message is what follows the phrase
        case afterStop    // the message is what follows "stop"
    }
    private var capture: Capture = .message {
        didSet { updatePublishedCapture() }
    }
    /// Until then a message needs no phrase: after a spoken reply, or after the phrase on its own.
    private var openUntil: Date?
    /// The phrase was said on its own and its message has not started yet.
    private var phraseAlone = false {
        didSet { updatePublishedCapture() }
    }
    private var recognitionStarted = Date.distantPast
    private var lastHeard = Date.distantPast
    private var lastHeardText = ""
    @Published private(set) var isWaitingForPhrase = false
    /// The phrase was heard, so the next words are a message even if there are none yet.
    @Published private(set) var isExpectingMessage = false
    /// The phrase was said on its own: time for a "go ahead" sound.
    var onPhraseAlone: (() -> Void)?

    // TTS — ElevenLabs (direct REST, no package)
    private var elevenLabsClient: ElevenLabsTTSClient?
    private var elevenLabsVoiceId = ClaudeConfig().elevenLabsVoiceId
    private var isExpressive = false
    private var speaksPrivateReplies = false
    private var speechID = 0 // goes up when Claude starts or stops talking
    private var appleVoiceId: String?

    // Fallback TTS — Apple (if no ElevenLabs key)
    private let appleSynthesizer = AVSpeechSynthesizer()

    /// Hears better than Apple's recognizer, which stays in charge of noticing when the user talks.
    /// Gets a WAV file; returns nil when it is not available.
    var transcribe: ((Data) async -> String?)?
    private let recorder = UtteranceRecorder()
    /// Started as soon as the user pauses, so the text is ready by the time the pause ends the message.
    private var earlyTranscription: (voices: Int, task: Task<String?, Never>)?
    private var earlyTimer: Timer?
    private static let pauseBeforeTranscribing: TimeInterval = 0.8

    // Pause detection
    private var silenceTimer: Timer?
    private var pauseThreshold: TimeInterval = 2.5
    var onSpeechPause: ((String) -> Void)?
    var onSpeechFinished: (() -> Void)?

    override init() {
        super.init()
        appleSynthesizer.delegate = self
    }

    // MARK: - Configuration

    func configureElevenLabs(apiKey: String, voiceId: String? = nil, expressive: Bool, inPrivate: Bool) {
        isExpressive = expressive
        speaksPrivateReplies = inPrivate
        if !apiKey.isEmpty {
            elevenLabsClient = ElevenLabsTTSClient(apiKey: apiKey)
            if let voiceId { elevenLabsVoiceId = voiceId }
        } else {
            elevenLabsClient = nil
            print("[Speech] No ElevenLabs key — using Apple TTS fallback")
        }
    }

    func setAppleVoice(_ identifier: String?) {
        appleVoiceId = identifier
    }

    /// The chosen Apple voice if it is still installed, else the best Premium, then Enhanced, English voice.
    static func appleVoice(preferred identifier: String?) -> AVSpeechSynthesisVoice? {
        if let identifier, let voice = AVSpeechSynthesisVoice(identifier: identifier) {
            return voice
        }
        let english = AVSpeechSynthesisVoice.speechVoices().filter { $0.language.hasPrefix("en") }
        func best(_ quality: AVSpeechSynthesisVoiceQuality) -> AVSpeechSynthesisVoice? {
            english.first { $0.quality == quality && $0.language == "en-US" }
                ?? english.first { $0.quality == quality }
        }
        return best(.premium) ?? best(.enhanced) ?? AVSpeechSynthesisVoice(language: "en-US")
    }

    func setVoice(_ voiceId: String) {
        elevenLabsVoiceId = voiceId
    }

    // MARK: - Authorization

    func requestAuthorization() async -> Bool {
        let status = await withCheckedContinuation { continuation in
            SFSpeechRecognizer.requestAuthorization { status in
                continuation.resume(returning: status)
            }
        }
        return status == .authorized
    }

    // MARK: - STT (Apple Speech — on-device)

    func startListening() throws {
        if PrivateMode.isOn, speechRecognizer?.supportsOnDeviceRecognition != true {
            throw NSError(domain: "SpeechManager", code: -2, userInfo: [
                NSLocalizedDescriptionKey: "This iPhone has no on-device speech recognition for English, so private mode cannot listen",
            ])
        }
        // Stop any current speech first, then wait for audio session to settle
        if isSpeaking {
            stopSpeaking()
            // Give audio session time to transition before reconfiguring
            Thread.sleep(forTimeInterval: 0.15)
        }
        stopListening()

        // Reconfigure audio session for recording
        try? AudioSessionManager.shared.configureForVoiceChat()
        try openMic()
        transcribedText = ""
        chooseCapture()
    }

    /// Let the user talk without the trigger phrase for a few seconds.
    func openForMessage(seconds: TimeInterval) {
        guard !AudioSessionManager.shared.isMusicPlaying else { return } // the lyrics would be the answer
        openUntil = Date().addingTimeInterval(seconds)
    }

    private func chooseCapture() {
        if let openUntil, openUntil <= Date() { self.openUntil = nil }
        let next: Capture = !TriggerPhrase.isEnabled || openUntil != nil ? .message : .waiting
        if openUntil == nil { phraseAlone = false }
        if capture != next { capture = next }
    }

    private func updatePublishedCapture() {
        let waiting = capture == .waiting
        let expecting = capture == .afterPhrase || phraseAlone
        if isWaitingForPhrase != waiting { isWaitingForPhrase = waiting }
        if isExpectingMessage != expecting { isExpectingMessage = expecting }
    }

    /// Called once a second: switches how the mic works when music starts or stops.
    func followMusic() {
        guard !isSpeaking else { return }
        // When music stops, let the user finish. When it starts, what was heard may already be lyrics.
        let isUserTalking = !transcribedText.isEmpty || capture == .afterPhrase || phraseAlone
        guard !AudioSessionManager.shared.isMusicPlaying || !isUserTalking,
              AudioSessionManager.shared.checkForMusic() else { return }
        if AudioSessionManager.shared.isMusicPlaying { openUntil = nil }
        if isListening { try? startListening() }
    }

    /// Called once a second: closes the time to answer without the phrase, and keeps long waits
    /// fresh, because recognition stops by itself when it runs for too long.
    func maintainListening() {
        guard isListening, transcribedText.isEmpty else { return }
        recorder.keepLast(seconds: 6)
        guard interruptionDetector == nil else { return }
        if capture == .waiting || capture == .message { chooseCapture() }
        if capture == .waiting, Date().timeIntervalSince(recognitionStarted) > 45,
           Date().timeIntervalSince(lastHeard) > 3 {
            restartRecognition()
        }
    }

    private func openMic() throws {
        // Reset audio engine to pick up current route (iPhone mic vs Bluetooth)
        audioEngine.reset()

        let inputNode = audioEngine.inputNode
        // Echo cancellation, so the mic does not hear Claude's own voice
        let wantsEchoCancellation = InterruptionDetector.isEnabled && AudioSessionManager.shared.micCanHearClaude
        if inputNode.isVoiceProcessingEnabled != wantsEchoCancellation {
            try? inputNode.setVoiceProcessingEnabled(wantsEchoCancellation)
        }
        if inputNode.isVoiceProcessingEnabled {
            // Do not turn Claude's voice down while the mic is open
            inputNode.voiceProcessingOtherAudioDuckingConfiguration =
                AVAudioVoiceProcessingOtherAudioDuckingConfiguration(enableAdvancedDucking: false, duckingLevel: .min)
        }

        // Use the node's ACTUAL output format — this adapts to whatever
        // audio route is active (iPhone mic = 48kHz, Bluetooth HFP = 16kHz)
        let recordingFormat = inputNode.outputFormat(forBus: 0)

        // Guard against zero-channel format (happens during route transitions)
        guard recordingFormat.channelCount > 0, recordingFormat.sampleRate > 0 else {
            throw NSError(domain: "SpeechManager", code: -1,
                         userInfo: [NSLocalizedDescriptionKey: "Audio input not ready — try again"])
        }

        let meter = VoiceLevelMeter()
        let recorder = recorder
        recorder.start(sampleRate: recordingFormat.sampleRate)
        inputNode.installTap(onBus: 0, bufferSize: 2048, format: recordingFormat) { [weak self] buffer, _ in
            self?.recognitionRequest?.append(buffer)
            let voice = meter.voice(in: buffer)
            recorder.append(buffer, isVoice: voice != nil)
            // Thinking sounds ("hmm") often give no words, so the voice itself keeps the turn open
            if let voice {
                Task { @MainActor in self?.voiceHeard(voice) }
            }
        }

        audioEngine.prepare()
        try audioEngine.start()
        startRecognition()
        isListening = true
    }

    /// Start recognizing from now on. The mic can already be running; nothing it hears is missed.
    private func startRecognition() {
        let request = SFSpeechAudioBufferRecognitionRequest()
        request.shouldReportPartialResults = true
        request.addsPunctuation = true

        // In private mode never let Apple's servers hear it: without on-device recognition it fails instead
        if PrivateMode.isOn || speechRecognizer?.supportsOnDeviceRecognition == true {
            request.requiresOnDeviceRecognition = true
        }

        recognitionRequest = request
        recognitionStarted = Date()
        recognitionID += 1
        let id = recognitionID
        recognitionTask = speechRecognizer?.recognitionTask(with: request) { [weak self] result, error in
            Task { @MainActor in
                // A cancelled task can still report back after the next one has started
                guard let self, self.recognitionID == id, self.isListening else { return }
                if let result {
                    self.heard(result.bestTranscription.formattedString, isFinal: result.isFinal)
                }
                // The final result above may already have sent the message and closed the mic
                if error != nil, self.recognitionID == id, self.isListening { self.recognitionFailed() }
            }
        }
    }

    /// Swap in a new recognition while the mic keeps running.
    private func restartRecognition() {
        let previousRequest = recognitionRequest
        let previousTask = recognitionTask
        startRecognition()
        previousRequest?.endAudio()
        previousTask?.cancel()
    }

    private func heard(_ text: String, isFinal: Bool) {
        lastHeard = Date()
        let previousText = lastHeardText
        lastHeardText = text
        if let detector = interruptionDetector {
            let needsPhrase = TriggerPhrase.isEnabled
            guard detector.isInterruption(text, needsPhrase: needsPhrase, isHeld: isHeld) else {
                if isFinal { closeMic() }
                return
            }
            interruptionDetector = nil
            wasInterrupted = true
            if needsPhrase {
                capture = TriggerPhrase.message(in: text) != nil ? .afterPhrase : .afterStop
            } else {
                capture = .message
            }
            onInterrupted?()
            stopSpeaking()
        }
        if capture == .waiting {
            guard TriggerPhrase.message(in: text) != nil else {
                if isFinal { restartRecognition() }
                return
            }
            capture = .afterPhrase
        } else if capture == .afterPhrase, TriggerPhrase.message(in: text) == nil,
                  SpokenWord.all(in: text).first?.text == SpokenWord.all(in: previousText).first?.text {
            // The same words, now recognized as something else: it was not the phrase after all
            silenceTimer?.invalidate()
            silenceTimer = nil
            transcribedText = ""
            capture = .waiting
            if isFinal { restartRecognition() }
            return
        }
        transcribedText = message(in: text)
        if isFinal {
            handleFinalResult()
        } else {
            resetSilenceTimer()
        }
    }

    /// Longest the voice alone can keep the mic open without any new words, so a noisy room still sends.
    private static let voiceOnlyHoldLimit: TimeInterval = 8

    /// Sound that is clearly a voice, while the user is saying their message: not silence yet.
    private func voiceHeard(_ voice: VoiceLevelMeter.Voice) {
        if interruptionDetector != nil {
            holdIfUserIsTalking(voice)
            return
        }
        guard isListening, silenceTimer != nil else { return }
        guard !transcribedText.isEmpty || capture == .afterPhrase || capture == .message else { return }
        guard Date().timeIntervalSince(lastHeard) < Self.voiceOnlyHoldLimit else { return }
        resetSilenceTimer()
    }

    /// Pause Claude as soon as a voice has lasted a moment, before any word is recognized.
    private func holdIfUserIsTalking(_ voice: VoiceLevelMeter.Voice) {
        guard isListening, isSpeaking, !isHeld, !TriggerPhrase.isEnabled, voice.ratio >= holdRatio,
              Date().timeIntervalSince(speakingStarted) > 0.5 else { return }
        let now = Date()
        // A knock or a click is one short burst; a voice goes on
        if now.timeIntervalSince(lastVoiced) > voice.duration + 0.15 { voicedTime = 0 }
        lastVoiced = now
        voicedTime += voice.duration
        guard voicedTime > voice.duration, voicedTime >= Self.voiceBeforeHold else { return }

        isHeld = true
        AudioDataPlayer.shared.pause()
        appleSynthesizer.pauseSpeaking(at: .immediate)
        holdTimer = Timer.scheduledTimer(withTimeInterval: Self.holdTime, repeats: false) { [weak self] _ in
            Task { @MainActor in
                guard let self, self.isHeld else { return }
                self.holdRatio *= 1.5
                self.releaseHold(resume: true)
            }
        }
    }

    private func releaseHold(resume: Bool) {
        holdTimer?.invalidate()
        holdTimer = nil
        voicedTime = 0
        guard isHeld else { return }
        isHeld = false
        if resume {
            AudioDataPlayer.shared.resume()
            appleSynthesizer.continueSpeaking()
        }
    }

    private func message(in text: String) -> String {
        switch capture {
        case .waiting: return ""
        case .message: return TriggerPhrase.isEnabled ? TriggerPhrase.withoutLeadingPhrase(text) : text
        case .afterPhrase: return TriggerPhrase.message(in: text) ?? text
        case .afterStop: return InterruptionDetector.messageAfterStop(in: text)
        }
    }

    /// The same for the better transcription: nil when the phrase that must come first is not in it.
    private func message(in text: String, capturedAs capture: Capture) -> String? {
        switch capture {
        case .waiting: return nil
        case .message: return TriggerPhrase.isEnabled ? TriggerPhrase.withoutLeadingPhrase(text) : text
        case .afterPhrase: return TriggerPhrase.message(in: text)
        case .afterStop: return InterruptionDetector.messageAfterStop(in: text)
        }
    }

    /// Recognition stopped with an error. Send what was already heard instead of dropping it.
    private func recognitionFailed() {
        let text = transcribedText.trimmingCharacters(in: .whitespacesAndNewlines)
        if interruptionDetector == nil, !text.isEmpty {
            finishUtterance(text)
        } else if interruptionDetector == nil, TriggerPhrase.isEnabled,
                  Date().timeIntervalSince(recognitionStarted) > 2 {
            restartRecognition() // long silences end recognition; do not miss the phrase meanwhile
        } else {
            closeMic()
        }
    }

    /// Stop Claude's voice and listen to the user from this moment, without closing a mic that is
    /// already open. Returns false if it was not open.
    func stopSpeakingAndKeepListening() -> Bool {
        guard interruptionDetector != nil, isListening else {
            stopSpeaking()
            return false
        }
        // A fresh recognition, so Claude's own words do not end up in the message
        interruptionDetector = nil
        restartRecognition()
        transcribedText = ""
        chooseCapture()
        stopSpeaking()
        return true
    }

    /// Open the mic while Claude says `text`, so talking over it interrupts. Returns whether it is open.
    private func listenForInterruption(of text: String) -> Bool {
        stopListening()
        chooseCapture() // the last message is done
        guard InterruptionDetector.isEnabled, canInterrupt() else { return false }
        try? AudioSessionManager.shared.configureForVoiceChat(quietsMusic: true)
        interruptionDetector = InterruptionDetector(spokenText: text)
        holdRatio = 3.5
        speakingStarted = Date()
        do {
            try openMic()
            return true
        } catch {
            print("[Speech] Cannot listen while speaking: \(error.localizedDescription)")
            stopListening()
            return false
        }
    }

    /// Reopen the mic if recognition ended by itself while Claude is still talking.
    func keepListeningForInterruption() {
        guard isSpeaking, interruptionDetector != nil, !isListening else { return }
        if (try? openMic()) == nil { closeMic() }
    }

    private func finishedSpeaking() {
        if interruptionDetector != nil { stopListening() }
        isSpeaking = false
        if !canInterrupt() { AudioSessionManager.shared.rest() }
    }

    func stopListening() {
        interruptionDetector = nil
        wasInterrupted = false
        phraseAlone = false
        closeMic()
    }

    private func closeMic() {
        releaseHold(resume: true) // nothing can confirm the interruption any more
        silenceTimer?.invalidate()
        silenceTimer = nil
        if isListening || audioEngine.isRunning { // even asking for the input can wake the mic
            audioEngine.stop()
            audioEngine.inputNode.removeTap(onBus: 0)
        }
        earlyTimer?.invalidate()
        earlyTimer = nil
        recognitionRequest?.endAudio()
        recognitionRequest = nil
        recognitionTask?.cancel()
        recognitionTask = nil
        isListening = false
    }

    /// Words that rarely end a sentence: the user is probably still thinking.
    private static let unfinishedEndings: Set<String> = [
        "a", "an", "the", "my", "our", "your", "their", "to", "of", "for", "from", "with", "and", "or",
        "but", "because", "so", "if", "when", "how", "what", "which", "whether", "like", "um", "uh", "maybe",
        "hmm", "hm", "mm", "mmm", "uhh", "umm", "er", "erm",
    ]
    private static let unfinishedExtraPause: TimeInterval = 2

    private var pauseBeforeSending: TimeInterval {
        guard let last = SpokenWord.all(in: transcribedText).last?.text,
              Self.unfinishedEndings.contains(last) else { return pauseThreshold }
        return pauseThreshold + Self.unfinishedExtraPause
    }

    private func resetSilenceTimer() {
        silenceTimer?.invalidate()
        silenceTimer = Timer.scheduledTimer(withTimeInterval: pauseBeforeSending, repeats: false) { [weak self] _ in
            Task { @MainActor in self?.handleSpeechPause() }
        }
        earlyTimer?.invalidate()
        earlyTimer = Timer.scheduledTimer(withTimeInterval: Self.pauseBeforeTranscribing, repeats: false) { [weak self] _ in
            Task { @MainActor in
                guard let self, self.isListening, !self.transcribedText.isEmpty else { return }
                _ = self.transcription()
            }
        }
    }

    /// The transcription of everything said so far; the one already running if nothing was said since.
    private func transcription() -> Task<String?, Never>? {
        guard let transcribe, let recording = recorder.recording() else { return nil }
        if let earlyTranscription, earlyTranscription.voices == recording.voices { return earlyTranscription.task }
        earlyTranscription?.task.cancel()
        let task = Task { await transcribe(recording.wav) }
        earlyTranscription = (recording.voices, task)
        return task
    }

    private func handleSpeechPause() {
        let text = transcribedText.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !text.isEmpty || capture == .afterPhrase || capture == .afterStop else { return }
        finishUtterance(text)
    }

    private func handleFinalResult() {
        finishUtterance(transcribedText.trimmingCharacters(in: .whitespacesAndNewlines))
    }

    private func finishUtterance(_ text: String) {
        if capture == .afterPhrase, text.isEmpty {
            waitForMessage()
            return
        }
        let better = text.isEmpty ? nil : transcription()
        earlyTranscription = nil
        let heardAs = capture
        let onlyStopped = wasInterrupted && (text.isEmpty || InterruptionDetector.isOnlyStopCommand(text))
        stopListening()
        openUntil = nil
        if onlyStopped {
            transcribedText = ""
            openForMessage(seconds: Self.answerTime)
        } else if let better {
            Task {
                let whole = await better.value ?? ""
                let message = message(in: whole, capturedAs: heardAs)?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
                onSpeechPause?(message.isEmpty ? text : message)
            }
        } else if !text.isEmpty {
            onSpeechPause?(text)
        }
    }

    /// The phrase was said on its own: keep the mic open for the message.
    private func waitForMessage() {
        silenceTimer?.invalidate()
        silenceTimer = nil
        wasInterrupted = false
        openUntil = Date().addingTimeInterval(Self.answerTime)
        capture = .message
        phraseAlone = true
        restartRecognition()
        onPhraseAlone?()
    }

    /// How long a message can start without the trigger phrase.
    static let answerTime: TimeInterval = 7

    // MARK: - TTS

    func speak(_ text: String) {
        isSpeaking = true
        speechID += 1

        if let client = elevenLabsClient, !PrivateMode.isOn || speaksPrivateReplies {
            speakWithElevenLabs(client, text: text)
        } else {
            speakWithApple(text)
        }
    }

    func stopSpeaking() {
        speechID += 1
        releaseHold(resume: false)
        if interruptionDetector != nil { stopListening() }
        AudioDataPlayer.shared.stop()
        appleSynthesizer.stopSpeaking(at: .immediate)
        isSpeaking = false
    }

    /// Play TTS audio from a remote URL (used in channel mode where server generates TTS)
    func playRemoteAudio(url: URL, text: String, completion: @escaping () -> Void) {
        isSpeaking = true
        Task {
            do {
                let (data, response) = try await URLSession.shared.data(from: url)
                guard let http = response as? HTTPURLResponse, http.statusCode == 200 else {
                    print("[Speech] Remote audio fetch failed")
                    await MainActor.run { self.isSpeaking = false }
                    completion()
                    return
                }
                print("[Speech] Playing remote audio: \(data.count) bytes from \(url.lastPathComponent)")
                let micOpen = self.listenForInterruption(of: text)
                AudioDataPlayer.shared.play(data: data, keepsMicOpen: micOpen) { [weak self] in
                    Task { @MainActor in
                        self?.finishedSpeaking()
                        print("[Speech] Remote audio playback finished")
                    }
                    completion()
                }
            } catch {
                print("[Speech] Remote audio error: \(error)")
                await MainActor.run { self.isSpeaking = false }
                completion()
            }
        }
    }

    private func speakWithElevenLabs(_ client: ElevenLabsTTSClient, text: String) {
        let id = speechID
        Task {
            do {
                let audioData = try await client.synthesize(text: text, voiceId: elevenLabsVoiceId, expressive: isExpressive)
                UserDefaults.standard.removeObject(forKey: ElevenLabsTTSClient.problemKey)
                guard id == speechID else { return } // stopped before the audio arrived

                let micOpen = self.listenForInterruption(of: VoiceTags.removed(from: text))
                AudioDataPlayer.shared.play(data: audioData, keepsMicOpen: micOpen) { [weak self] in
                    Task { @MainActor in
                        self?.finishedSpeaking()
                        self?.onSpeechFinished?()
                        print("[Speech] ElevenLabs playback finished")
                    }
                }
            } catch {
                print("[Speech] ElevenLabs error: \(error.localizedDescription)")
                UserDefaults.standard.set(error.localizedDescription, forKey: ElevenLabsTTSClient.problemKey)
                guard id == speechID else { return }
                speakWithApple(text)
            }
        }
    }

    private func speakWithApple(_ taggedText: String) {
        let text = VoiceTags.removed(from: taggedText)
        let utterance = AVSpeechUtterance(string: text)
        utterance.voice = Self.appleVoice(preferred: appleVoiceId)
        utterance.rate = AVSpeechUtteranceDefaultSpeechRate

        if !listenForInterruption(of: text) { AudioSessionManager.shared.configureForSpeaking() }
        appleSynthesizer.speak(utterance)
    }

    func setPauseThreshold(_ threshold: TimeInterval) {
        pauseThreshold = threshold
    }
}

// MARK: - AVSpeechSynthesizerDelegate (Apple TTS fallback)

extension SpeechManager: AVSpeechSynthesizerDelegate {
    nonisolated func speechSynthesizer(_ synthesizer: AVSpeechSynthesizer, didFinish utterance: AVSpeechUtterance) {
        Task { @MainActor in
            self.finishedSpeaking()
            self.onSpeechFinished?()
        }
    }

    nonisolated func speechSynthesizer(_ synthesizer: AVSpeechSynthesizer, didCancel utterance: AVSpeechUtterance) {
        Task { @MainActor in self.isSpeaking = false }
    }
}

// MARK: - Recording

/// The user's current message as sound, in memory only. Filled on the audio tap's thread.
final class UtteranceRecorder: @unchecked Sendable {
    private let lock = NSLock()
    private var samples: [Int16] = []
    private var sampleRate = 48_000
    private var voices = 0
    private static let longest = 60 // seconds

    func start(sampleRate: Double) {
        lock.withLock {
            samples = []
            voices = 0
            self.sampleRate = Int(sampleRate)
        }
    }

    func append(_ buffer: AVAudioPCMBuffer, isVoice: Bool) {
        guard let channel = buffer.floatChannelData?[0] else { return }
        let new = UnsafeBufferPointer(start: channel, count: Int(buffer.frameLength)).map { Int16(max(-1, min(1, $0)) * 32_767) }
        lock.withLock {
            samples += new
            if isVoice { voices += 1 }
            trim(to: Self.longest)
        }
    }

    /// Forget what came before the user started talking.
    func keepLast(seconds: Int) {
        lock.withLock { trim(to: seconds) }
    }

    private func trim(to seconds: Int) {
        let extra = samples.count - seconds * sampleRate
        if extra > 0 { samples.removeFirst(extra) }
    }

    /// `voices` changes whenever more was said.
    func recording() -> (wav: Data, voices: Int)? {
        let (samples, sampleRate, voices) = lock.withLock { (self.samples, self.sampleRate, self.voices) }
        guard samples.count > sampleRate / 4 else { return nil }
        let bytes = samples.count * 2
        var wav = Data()
        func add<T: FixedWidthInteger>(_ value: T) { withUnsafeBytes(of: value.littleEndian) { wav.append(contentsOf: $0) } }
        wav.append(contentsOf: Array("RIFF".utf8)); add(UInt32(36 + bytes)); wav.append(contentsOf: Array("WAVEfmt ".utf8))
        add(UInt32(16)); add(UInt16(1)); add(UInt16(1))
        add(UInt32(sampleRate)); add(UInt32(sampleRate * 2)); add(UInt16(2)); add(UInt16(16))
        wav.append(contentsOf: Array("data".utf8)); add(UInt32(bytes))
        samples.withUnsafeBytes { wav.append(contentsOf: $0) }
        return (wav, voices)
    }
}

// MARK: - Voice Level

/// Tells voice from background noise by loudness. Used only on the audio tap's thread.
final class VoiceLevelMeter: @unchecked Sendable {
    struct Voice: Sendable {
        let ratio: Float // how many times louder than the background
        let duration: TimeInterval
    }

    private var noiseFloor: Float = 0.005
    private static let voiceRatio: Float = 3
    private static let minimumVoiceLevel: Float = 0.01

    /// Set while the buffer is clearly louder than the background.
    func voice(in buffer: AVAudioPCMBuffer) -> Voice? {
        guard let channel = buffer.floatChannelData?[0], buffer.frameLength > 0 else { return nil }
        let count = Int(buffer.frameLength)
        var sum: Float = 0
        for i in 0..<count { sum += channel[i] * channel[i] }
        let level = (sum / Float(count)).squareRoot()
        let ratio = level / noiseFloor

        let isVoice = ratio > Self.voiceRatio && level > Self.minimumVoiceLevel
        // The floor follows quiet sound quickly and loud sound only slowly
        let rate: Float = level < noiseFloor ? 0.2 : (isVoice ? 0.002 : 0.05)
        noiseFloor = max(noiseFloor + (level - noiseFloor) * rate, 0.0005)

        return isVoice ? Voice(ratio: ratio, duration: Double(count) / buffer.format.sampleRate) : nil
    }
}
