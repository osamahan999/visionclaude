import Foundation

/// The optional "Hey Claude" phrase. While it is on, speech is ignored until the phrase is heard.
enum TriggerPhrase {
    // Renamed so the switch starts off again: talking normally is the default
    static let settingKey = "waitForTriggerPhrase"
    static let spoken = "Hey Claude"

    /// Always on while music plays, or the lyrics would be sent as messages.
    static var isEnabled: Bool {
        UserDefaults.standard.bool(forKey: settingKey) || AudioSessionManager.shared.isMusicPlaying
    }

    // Speech recognition often mishears the name, so close matches count after a greeting.
    private static let greetings: Set<String> = ["hey", "hay", "hi", "eh"]
    private static let names: Set<String> = [
        "claude", "claudes", "claud", "clawed", "clawd", "claw", "clod", "clyde",
        "cloud", "clouds", "clock", "clot", "klaud", "klaude",
    ]
    private static let joined: Set<String> = ["heyclaude", "heyclaud", "heycloud"]

    /// What was said after the phrase: "" if nothing yet, nil if the phrase was not said.
    static func message(in text: String) -> String? {
        let words = SpokenWord.all(in: text)
        guard let end = words.indices.lazy.compactMap({ phraseEnd(at: $0, in: words) }).first else { return nil }
        return withoutLeadingPhrase(SpokenWord.text(of: text, after: words[end]))
    }

    /// Drops the phrase from the start of a message that did not need it.
    static func withoutLeadingPhrase(_ text: String) -> String {
        var rest = text
        while true {
            let words = SpokenWord.all(in: rest)
            guard let end = phraseEnd(at: 0, in: words) else { return rest }
            rest = SpokenWord.text(of: rest, after: words[end])
        }
    }

    /// The index of the phrase's last word if the phrase starts at `index`.
    private static func phraseEnd(at index: Int, in words: [SpokenWord]) -> Int? {
        guard index < words.count else { return nil }
        if joined.contains(words[index].text) { return index }
        guard index + 1 < words.count, greetings.contains(words[index].text),
              names.contains(words[index + 1].text) else { return nil }
        return index + 1
    }
}

/// Spoken requests to let go of the mic so Siri can hear the user.
enum StepAsidePhrase {
    static let seconds: TimeInterval = 15
    private static let phrases: [[String]] = [
        ["hey", "siri"], ["hey", "seri"], ["hey", "series"], ["hey", "serious"], ["hey", "sorry"],
        ["stop", "listening"], ["talk", "to", "siri"],
    ]

    /// True when the text is (or starts with) one of the phrases.
    static func matches(_ text: String) -> Bool {
        let words = SpokenWord.all(in: text).map(\.text)
        if words.first == "heysiri" { return true }
        return phrases.contains { phrase in words.count >= phrase.count && Array(words.prefix(phrase.count)) == phrase }
    }
}

/// A recognized word in lower case without punctuation, and where it was in the original text.
struct SpokenWord {
    let text: String
    let range: Range<String.Index>

    static func all(in text: String) -> [SpokenWord] {
        text.split { !$0.isLetter && !$0.isNumber && $0 != "'" && $0 != "’" }.compactMap { part in
            let word = part.lowercased().filter { $0 != "'" && $0 != "’" }
            return word.isEmpty ? nil : SpokenWord(text: word, range: part.startIndex..<part.endIndex)
        }
    }

    /// The original text after `word`, without the punctuation in between.
    static func text(of text: String, after word: SpokenWord) -> String {
        let rest = text[word.range.upperBound...].drop { $0.isWhitespace || ",.!?;:-–—…".contains($0) }
        return rest.trimmingCharacters(in: .whitespacesAndNewlines)
    }
}
