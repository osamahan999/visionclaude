import SwiftUI

/// The conversation: your words in bubbles on the right, Claude's answers as plain text,
/// and each photo Claude looked at shown where it was taken.
struct ChatTranscriptView: View {
    let messages: [TranscriptMessage]
    let isThinking: Bool
    /// What you are saying right now, before it is sent.
    let liveText: String
    let loadImage: (String) async -> Data?

    private let bottomAnchor = "bottom"

    var body: some View {
        ScrollViewReader { proxy in
            ScrollView(.vertical, showsIndicators: false) {
                LazyVStack(alignment: .leading, spacing: 20) {
                    ForEach(messages) { message in
                        ChatMessageRow(message: message, loadImage: loadImage)
                            .id(message.id)
                    }
                    if !liveText.isEmpty {
                        LiveSpeechBubble(text: liveText)
                            .transition(.opacity)
                    }
                    if isThinking {
                        ThinkingIndicator()
                    }
                    Color.clear
                        .frame(height: 1)
                        .id(bottomAnchor)
                }
                .padding(.horizontal, 20)
                .padding(.vertical, 14)
            }
            .scrollDismissesKeyboard(.interactively)
            .onChange(of: messages.count) { _, _ in
                withAnimation(.easeOut(duration: 0.25)) {
                    proxy.scrollTo(bottomAnchor, anchor: .bottom)
                }
            }
            .onChange(of: liveText) { _, _ in
                proxy.scrollTo(bottomAnchor, anchor: .bottom)
            }
            .onChange(of: isThinking) { _, _ in
                withAnimation(.easeOut(duration: 0.25)) {
                    proxy.scrollTo(bottomAnchor, anchor: .bottom)
                }
            }
            .onAppear {
                proxy.scrollTo(bottomAnchor, anchor: .bottom)
            }
        }
    }
}

struct ChatMessageRow: View {
    let message: TranscriptMessage
    let loadImage: (String) async -> Data?

    var body: some View {
        switch message.role {
        case .user:
            HStack {
                Spacer(minLength: 48)
                Text(message.text)
                    .font(.system(size: 17))
                    .foregroundStyle(Theme.text)
                    .padding(.horizontal, 14)
                    .padding(.vertical, 10)
                    .background(Theme.bubble, in: RoundedRectangle(cornerRadius: 18, style: .continuous))
            }
        case .assistant:
            Text(message.text)
                .font(.system(size: 18, weight: .regular, design: .serif))
                .lineSpacing(5)
                .foregroundStyle(Theme.text)
                .frame(maxWidth: .infinity, alignment: .leading)
                .textSelection(.enabled)
        case .photo:
            ChatPhoto(message: message, loadImage: loadImage)
        }
    }
}

// MARK: - Live speech

/// Your words as they are recognized, with the newest word highlighted.
struct LiveSpeechText: View {
    let text: String

    var body: some View {
        Text(styled)
    }

    private var styled: AttributedString {
        let lastWordStart = text.lastIndex(of: " ").map { text.index(after: $0) } ?? text.startIndex
        var settled = AttributedString(String(text[..<lastWordStart]))
        settled.foregroundColor = Theme.text
        var newest = AttributedString(String(text[lastWordStart...]))
        newest.foregroundColor = Theme.accent
        return settled + newest
    }
}

/// The message you are still speaking, placed where it will land once it is sent.
struct LiveSpeechBubble: View {
    let text: String

    var body: some View {
        HStack {
            Spacer(minLength: 48)
            VStack(alignment: .trailing, spacing: 6) {
                LiveSpeechText(text: text)
                    .font(.system(size: 17))
                    .padding(.horizontal, 14)
                    .padding(.vertical, 10)
                    .background(Theme.bubble, in: RoundedRectangle(cornerRadius: 18, style: .continuous))
                    .overlay(
                        RoundedRectangle(cornerRadius: 18, style: .continuous)
                            .strokeBorder(Theme.accent.opacity(0.6), lineWidth: 1.5)
                    )
                HStack(spacing: 5) {
                    Image(systemName: "waveform")
                        .symbolEffect(.variableColor.iterative, options: .repeating)
                        .foregroundStyle(Theme.accent)
                    Text("Listening")
                        .foregroundStyle(Theme.secondary)
                }
                .font(.system(size: 12))
            }
        }
    }
}

struct ChatPhoto: View {
    let message: TranscriptMessage
    let loadImage: (String) async -> Data?
    @State private var image: UIImage?
    @State private var isEnlarged = false

    var body: some View {
        VStack(alignment: .leading, spacing: 6) {
            Group {
                if let image {
                    Image(uiImage: image)
                        .resizable()
                        .scaledToFill()
                } else {
                    ZStack {
                        Theme.surface
                        Image(systemName: "photo")
                            .font(.system(size: 22))
                            .foregroundStyle(Theme.secondary)
                    }
                }
            }
            .frame(width: 220, height: 165)
            .clipShape(RoundedRectangle(cornerRadius: 14, style: .continuous))
            .onTapGesture {
                if image != nil { isEnlarged = true }
            }

            Label(message.imageData == nil && message.imagePath == nil ? "Photo not kept" : "Looked", systemImage: "eye")
                .font(.system(size: 12))
                .foregroundStyle(Theme.secondary)
        }
        .task {
            guard image == nil else { return }
            if let data = message.imageData {
                image = UIImage(data: data)
            } else if let path = message.imagePath, let data = await loadImage(path) {
                image = UIImage(data: data)
            }
        }
        .fullScreenCover(isPresented: $isEnlarged) {
            ZStack {
                Color.black.ignoresSafeArea()
                if let image {
                    Image(uiImage: image)
                        .resizable()
                        .scaledToFit()
                }
            }
            .onTapGesture { isEnlarged = false }
        }
    }
}

struct ThinkingIndicator: View {
    var body: some View {
        TimelineView(.animation) { timeline in
            let phase = timeline.date.timeIntervalSinceReferenceDate * 3.0
            Image(systemName: "sparkle")
                .font(.system(size: 22))
                .foregroundStyle(Theme.accent)
                .scaleEffect(1.0 + 0.18 * sin(phase))
                .rotationEffect(.degrees(12.0 * sin(phase * 0.5)))
        }
        .frame(width: 30, height: 30, alignment: .leading)
    }
}
