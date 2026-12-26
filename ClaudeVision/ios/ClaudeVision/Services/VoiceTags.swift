import Foundation

/// Directions such as "[laughs]" that Claude writes for a voice that can act them out.
enum VoiceTags {
    static let instructions = """
    Your voice right now is an actor's voice that can perform. Sound like a real person talking: use contractions, \
    small hesitations ("hmm", "uh"), an ellipsis for a pause and a CAPITALIZED word for stress where a person would. \
    Where it fits the moment, add a short direction in square brackets, in lowercase English, such as [laughs], [sighs], \
    [chuckles], [grunts], [groans], [gasps], [clears throat], [whispers], [sarcastic], [excited] or [curious]. \
    Vary them, and leave them out where a person would just talk. They are heard, not shown, so never mention them.
    """

    static func removed(from text: String) -> String {
        text.replacingOccurrences(of: #"\[[a-z][a-z ,'-]{1,40}\][ ]?"#, with: "", options: .regularExpression)
            .trimmingCharacters(in: .whitespacesAndNewlines)
    }
}
