import Foundation

struct ClaudeConfig: Codable {
    var gatewayHost: String = "MR-DULA-SOLUTIONS.local"
    var gatewayPort: Int = 18790
    var videoFrameInterval: TimeInterval = 1.0
    var videoJPEGQuality: Double = 0.85
    var speechPauseThreshold: TimeInterval = 2.5
    var elevenLabsAPIKey: String = ""
    var elevenLabsVoiceId: String = "EXAVITQu4vr4xnSDxMaL" // Sarah
    var channelToken: String = ""
    // Optional so settings saved before these existed still decode
    var ttsProvider: String? = nil   // "apple" or "elevenlabs"; nil means ElevenLabs when a key is set
    var appleVoiceId: String? = nil  // AVSpeechSynthesisVoice.identifier; nil means best English voice

    var elevenLabsFast: Bool? = nil  // the quicker voice model, which cannot laugh or sigh

    var elevenLabsInPrivate: Bool? = nil  // nil means yes: private replies are sent to ElevenLabs too

    /// Claude may write directions like "[laughs]", because the voice can act them out.
    var usesExpressiveVoice: Bool {
        usesElevenLabs && elevenLabsFast != true
    }

    /// ElevenLabs only speaks when chosen and a key is set.
    var usesElevenLabs: Bool {
        !elevenLabsAPIKey.isEmpty && ttsProvider != "apple"
    }

    var baseURL: URL {
        URL(string: "http://\(gatewayHost):\(gatewayPort)")!
    }

    var wsURL: URL {
        var comps = URLComponents()
        comps.scheme = "ws"
        comps.host = gatewayHost
        comps.port = gatewayPort
        comps.path = "/ws"
        if !channelToken.isEmpty {
            comps.queryItems = [URLQueryItem(name: "token", value: channelToken)]
        }
        return comps.url!
    }

    var chatURL: URL { baseURL.appendingPathComponent("chat") }
    var healthURL: URL { baseURL.appendingPathComponent("health") }
    var toolsURL: URL { baseURL.appendingPathComponent("tools") }

    // MARK: - Persistence

    private static let storageKey = "ClaudeConfig"
    private static let longerPauseKey = "longerPauseApplied"

    func save() {
        if let data = try? JSONEncoder().encode(self) {
            UserDefaults.standard.set(data, forKey: Self.storageKey)
        }
    }

    static func load() -> ClaudeConfig {
        guard let data = UserDefaults.standard.data(forKey: storageKey),
              var config = try? JSONDecoder().decode(ClaudeConfig.self, from: data) else {
            return ClaudeConfig()
        }
        // Once: the old default of 1.5 s cut people off, and it was saved with the other settings
        if !UserDefaults.standard.bool(forKey: longerPauseKey) {
            UserDefaults.standard.set(true, forKey: longerPauseKey)
            if config.speechPauseThreshold == 1.5 {
                config.speechPauseThreshold = 2.5
                config.save()
            }
        }
        return config
    }
}
