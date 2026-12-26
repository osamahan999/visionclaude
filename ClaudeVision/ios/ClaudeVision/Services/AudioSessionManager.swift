import Foundation
import AVFoundation

class AudioSessionManager {
    static let shared = AudioSessionManager()

    static let phoneMicKey = "phoneMic"
    static let phoneMicForMusicKey = "phoneMicForMusic"

    /// Another app, such as Spotify, is playing. Updated by SpeechManager.
    private(set) var isMusicPlaying = false
    private var differentReadings = 0

    /// Using the glasses' microphone turns everything they play into phone-call sound,
    /// so the phone listens instead: always, or only while music plays.
    var usesPhoneMic: Bool {
        Self.setting(Self.phoneMicKey) || (isMusicPlaying && Self.setting(Self.phoneMicForMusicKey))
    }

    private static func setting(_ key: String) -> Bool {
        UserDefaults.standard.object(forKey: key) as? Bool ?? true
    }

    /// The glasses play at the ear, too quietly for the phone's microphone. The phone's speaker is not.
    var micCanHearClaude: Bool {
        if !usesPhoneMic { return true }
        let playsOnPhone = AVAudioSession.sharedInstance().currentRoute.outputs.contains { $0.portType == .builtInSpeaker }
        return playsOnPhone && !isMusicPlaying // echo cancellation would spoil the music
    }

    /// Call once a second. Returns true when music started or stopped; gaps between songs do not count.
    func checkForMusic() -> Bool {
        guard AVAudioSession.sharedInstance().isOtherAudioPlaying != isMusicPlaying else {
            differentReadings = 0
            return false
        }
        differentReadings += 1
        guard differentReadings >= (isMusicPlaying ? 4 : 2) else { return false }
        differentReadings = 0
        isMusicPlaying.toggle()
        print("[Audio] Music \(isMusicPlaying ? "started" : "stopped")")
        return true
    }

    private init() {
        setupNotifications()
    }

    /// Configure for voice chat with Bluetooth mic support (Meta Ray-Ban glasses)
    /// `quietsMusic` turns other apps down while Claude speaks.
    func configureForVoiceChat(quietsMusic: Bool = false) throws {
        let session = AVAudioSession.sharedInstance()
        // Without mixing, opening the mic would stop Spotify
        let mixing: AVAudioSession.CategoryOptions = quietsMusic && isMusicPlaying ? [.mixWithOthers, .duckOthers] : .mixWithOthers

        if usesPhoneMic {
            try session.setCategory(.playAndRecord, mode: .default, options: [.defaultToSpeaker, .allowBluetoothA2DP, mixing])
            try session.setPreferredInput(session.availableInputs?.first { $0.portType == .builtInMic })
            try session.setActive(true)
            return
        }

        // .allowBluetooth = HFP (Hands-Free Profile) — enables Bluetooth MIC INPUT
        // .allowBluetoothA2DP = A2DP — high-quality Bluetooth OUTPUT only
        // .defaultToSpeaker = fallback to speaker when no Bluetooth connected
        // We need BOTH for glasses: mic input (HFP) + audio output (A2DP)
        try session.setCategory(
            .playAndRecord,
            mode: .voiceChat,
            options: [.defaultToSpeaker, .allowBluetooth, .allowBluetoothA2DP, mixing]
        )
        try session.setActive(true)

        // If Ray-Ban glasses are connected via Bluetooth, prefer their mic
        routeToBluetoothMicIfAvailable()
    }

    /// Route audio input to Bluetooth mic (glasses) if available
    func routeToBluetoothMicIfAvailable() {
        guard !usesPhoneMic else { return }
        let session = AVAudioSession.sharedInstance()
        guard let availableInputs = session.availableInputs else {
            print("[Audio] No available inputs found")
            return
        }

        // Log all available inputs for debugging
        for input in availableInputs {
            print("[Audio] Available input: \(input.portName) type=\(input.portType.rawValue) uid=\(input.uid)")
        }

        // Log current route
        let currentRoute = session.currentRoute
        for input in currentRoute.inputs {
            print("[Audio] Current input route: \(input.portName) type=\(input.portType.rawValue)")
        }
        for output in currentRoute.outputs {
            print("[Audio] Current output route: \(output.portName) type=\(output.portType.rawValue)")
        }

        // Priority order: HFP first (best for mic), then any Bluetooth input
        let bluetoothTypes: [AVAudioSession.Port] = [.bluetoothHFP, .bluetoothA2DP, .bluetoothLE]
        for btType in bluetoothTypes {
            for input in availableInputs {
                if input.portType == btType {
                    do {
                        try session.setPreferredInput(input)
                        print("[Audio] ✅ Routed mic to Bluetooth: \(input.portName) (\(btType.rawValue))")
                        return
                    } catch {
                        print("[Audio] Failed to route to \(input.portName): \(error)")
                    }
                }
            }
        }

        // Also check for Ray-Ban by name as fallback
        for input in availableInputs {
            if input.portName.lowercased().contains("ray-ban") || input.portName.lowercased().contains("meta") {
                do {
                    try session.setPreferredInput(input)
                    print("[Audio] ✅ Routed mic to glasses by name: \(input.portName)")
                    return
                } catch {
                    print("[Audio] Failed to route to \(input.portName): \(error)")
                }
            }
        }

        print("[Audio] No Bluetooth mic found — using iPhone mic")
    }

    /// Claude talks while the mic is closed.
    func configureForSpeaking() {
        let session = AVAudioSession.sharedInstance()
        try? session.setCategory(.playback, mode: .spokenAudio, options: [.duckOthers])
        try? session.setActive(true)
    }

    /// Nobody is talking: free the mic and the glasses for other apps, and let music play on.
    func rest() {
        deactivate()
        try? AVAudioSession.sharedInstance().setCategory(.playback, mode: .default, options: [.mixWithOthers])
    }

    func deactivate() {
        try? AVAudioSession.sharedInstance().setActive(false, options: .notifyOthersOnDeactivation)
    }

    private func setupNotifications() {
        NotificationCenter.default.addObserver(
            self,
            selector: #selector(handleInterruption),
            name: AVAudioSession.interruptionNotification,
            object: nil
        )

        // Monitor audio route changes (glasses connect/disconnect)
        NotificationCenter.default.addObserver(
            self,
            selector: #selector(handleRouteChange),
            name: AVAudioSession.routeChangeNotification,
            object: nil
        )
    }

    @objc private func handleRouteChange(notification: Notification) {
        guard let userInfo = notification.userInfo,
              let reasonValue = userInfo[AVAudioSessionRouteChangeReasonKey] as? UInt,
              let reason = AVAudioSession.RouteChangeReason(rawValue: reasonValue) else {
            return
        }

        switch reason {
        case .newDeviceAvailable:
            // New Bluetooth device connected — try to route mic to it
            print("[Audio] New audio device connected")
            routeToBluetoothMicIfAvailable()
        case .oldDeviceUnavailable:
            print("[Audio] Audio device disconnected — falling back to iPhone mic")
        default:
            break
        }
    }

    @objc private func handleInterruption(notification: Notification) {
        guard let userInfo = notification.userInfo,
              let typeValue = userInfo[AVAudioSessionInterruptionTypeKey] as? UInt,
              let type = AVAudioSession.InterruptionType(rawValue: typeValue) else {
            return
        }

        switch type {
        case .began:
            NotificationCenter.default.post(name: .audioInterruptionBegan, object: nil)
        case .ended:
            // Siri often ends without .shouldResume; voice mode still wants the mic back
            NotificationCenter.default.post(name: .audioInterruptionEnded, object: nil)
        @unknown default:
            break
        }
    }
}

extension Notification.Name {
    static let audioInterruptionBegan = Notification.Name("audioInterruptionBegan")
    static let audioInterruptionEnded = Notification.Name("audioInterruptionEnded")
}
