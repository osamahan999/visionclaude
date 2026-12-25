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
    private let spokenPhrase: Bool

    init(spokenText: String) {
        let words = Self.words(in: spokenText)
        spokenPhrase = TriggerPhrase.message(in: spokenText) != nil
        spokenWords = Set(words)
        spokenPairs = Set(zip(words, words.dropFirst()).map { "\($0) \($1)" })
    }

    /// `needsPhrase`: only the trigger phrase or a stop word counts, so other people talking does not.
    /// `isHeld`: a voice already paused Claude, so one new word is enough.
    func isInterruption(_ heardText: String, needsPhrase: Bool, isHeld: Bool) -> Bool {
        if needsPhrase, !spokenPhrase, TriggerPhrase.message(in: heardText) != nil { return true }
        let heard = Array(Self.words(in: heardText).suffix(4))
        if let last = heard.last, Self.stopWords.contains(last), !spokenWords.contains(last) {
            return true
        }
        if needsPhrase { return false }
        // One odd word can be a misheard echo; two are someone talking.
        let unexplained = heard.indices.filter { index in
            let followsReply = index > 0 && spokenPairs.contains("\(heard[index - 1]) \(heard[index])")
            let leadsReply = index + 1 < heard.count && spokenPairs.contains("\(heard[index]) \(heard[index + 1])")
            return !followsReply && !leadsReply
        }
        if isHeld, let last = unexplained.last, last == heard.indices.last { return true }
        return unexplained.count >= 2
    }

    /// True for "stop" or "wait" on its own: be quiet, with nothing to send.
    static func isOnlyStopCommand(_ text: String) -> Bool {
        let heard = words(in: text)
        return !heard.isEmpty && heard.allSatisfy(stopWords.contains)
    }

    /// What was said after a stop word: "" if nothing.
    static func messageAfterStop(in text: String) -> String {
        guard let first = SpokenWord.all(in: text).first(where: { stopWords.contains($0.text) }) else { return text }
        var rest = SpokenWord.text(of: text, after: first)
        while let next = SpokenWord.all(in: rest).first, stopWords.contains(next.text) {
            rest = SpokenWord.text(of: rest, after: next)
        }
        return rest
    }

    private static func words(in text: String) -> [String] {
        SpokenWord.all(in: text).map(\.text)
    }
}
