import Foundation

/// Decides whether speech heard while Claude is talking is the user, not the mic picking up
/// Claude's own voice. Words that follow Claude's reply in order are treated as echo.
struct InterruptionDetector {
    static let settingKey = "interruptByTalking"

    static var isEnabled: Bool {
        UserDefaults.standard.object(forKey: settingKey) as? Bool ?? true
    }

    private static let stopWords: Set<String> = ["stop", "wait", "pause", "quiet", "claude"]

    private let spokenWords: Set<String>
    private let spokenPairs: Set<String>

    init(spokenText: String) {
        let words = Self.words(in: spokenText)
        spokenWords = Set(words)
        spokenPairs = Set(zip(words, words.dropFirst()).map { "\($0) \($1)" })
    }

    func isInterruption(_ heardText: String) -> Bool {
        let heard = Array(Self.words(in: heardText).suffix(4))
        if let last = heard.last, Self.stopWords.contains(last), !spokenWords.contains(last) {
            return true
        }
        // One odd word can be a misheard echo; two are someone talking.
        let unexplained = heard.indices.filter { index in
            let followsReply = index > 0 && spokenPairs.contains("\(heard[index - 1]) \(heard[index])")
            let leadsReply = index + 1 < heard.count && spokenPairs.contains("\(heard[index]) \(heard[index + 1])")
            return !followsReply && !leadsReply
        }
        return unexplained.count >= 2
    }

    /// True for "stop" or "wait" on its own: be quiet, with nothing to send.
    static func isOnlyStopCommand(_ text: String) -> Bool {
        let heard = words(in: text)
        return !heard.isEmpty && heard.allSatisfy(stopWords.contains)
    }

    private static func words(in text: String) -> [String] {
        text.lowercased()
            .filter { $0 != "'" && $0 != "’" }
            .split { !$0.isLetter && !$0.isNumber }
            .map(String.init)
    }
}
