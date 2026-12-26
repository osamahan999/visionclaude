import SwiftUI

/// Full-screen voice conversation: an orb that shows whether Claude is listening,
/// thinking or speaking, with mute and close buttons. The mic is open while it is shown.
struct VoiceModeView: View {
    @ObservedObject var viewModel: SessionViewModel
    @Environment(\.dismiss) private var dismiss

    var body: some View {
        ZStack {
            Theme.background.ignoresSafeArea()

            VStack(spacing: 0) {
                HStack(alignment: .top) {
                    cameraThumbnail
                    Spacer()
                    if viewModel.isPrivate {
                        Image(systemName: "lock.fill")
                            .font(.system(size: 13))
                            .foregroundStyle(Color.green)
                    }
                    Text(viewModel.currentConversationTitle.isEmpty ? "New conversation" : viewModel.currentConversationTitle)
                        .font(.system(size: 13, weight: .medium))
                        .foregroundStyle(Theme.secondary)
                        .lineLimit(2)
                        .multilineTextAlignment(.trailing)
                        .frame(maxWidth: 200, alignment: .trailing)
                }
                .padding(.horizontal, 20)
                .padding(.top, 12)

                Spacer()

                orb
                    .scaleEffect(isShowingLiveSpeech ? 0.6 : 1.0)
                    .frame(width: 260, height: isShowingLiveSpeech ? 160 : 260)
                    .animation(.spring(duration: 0.45), value: isShowingLiveSpeech)
                    .onTapGesture {
                        if viewModel.state == .speaking {
                            viewModel.interruptSpeaking()
                        }
                    }

                Text(statusText)
                    .font(.system(size: 20, weight: .regular, design: .serif))
                    .foregroundStyle(Theme.text)
                    .padding(.top, 34)

                if isShowingLiveSpeech {
                    liveSpeech
                } else {
                    Text(caption)
                        .font(.system(size: 15))
                        .foregroundStyle(Theme.secondary)
                        .multilineTextAlignment(.center)
                        .lineLimit(5)
                        .padding(.horizontal, 32)
                        .padding(.top, 12)
                        .frame(minHeight: 96, alignment: .top)
                }

                Spacer()

                HStack(spacing: 32) {
                    Button {
                        if viewModel.isConnected {
                            viewModel.toggleListening()
                        } else {
                            Task { await viewModel.connect() }
                        }
                    } label: {
                        Image(systemName: viewModel.wantsListening ? "mic.fill" : "mic.slash.fill")
                            .font(.system(size: 22, weight: .medium))
                            .foregroundStyle(viewModel.wantsListening ? Theme.text : Color.red)
                            .frame(width: 64, height: 64)
                            .background(Theme.surface, in: Circle())
                    }

                    Button {
                        Task { await viewModel.takeAndSendPhoto() }
                    } label: {
                        Image(systemName: viewModel.isTakingPhoto ? "hourglass" : "camera.fill")
                            .font(.system(size: 22, weight: .medium))
                            .foregroundStyle(Theme.text)
                            .frame(width: 64, height: 64)
                            .background(Theme.surface, in: Circle())
                    }
                    .disabled(!viewModel.isConnected || viewModel.isTakingPhoto)
                    .accessibilityLabel("Take a photo")

                    Button {
                        dismiss()
                    } label: {
                        Image(systemName: "xmark")
                            .font(.system(size: 22, weight: .medium))
                            .foregroundStyle(Theme.text)
                            .frame(width: 64, height: 64)
                            .background(Theme.surface, in: Circle())
                    }
                }
                .padding(.bottom, 28)
            }
        }
        .onAppear { viewModel.setVoiceMode(true) }
        .onDisappear { viewModel.setVoiceMode(false) }
    }

    // MARK: - Live speech

    private var isShowingLiveSpeech: Bool {
        viewModel.errorMessage == nil && !viewModel.currentTranscription.isEmpty
    }

    /// Your words in large type, following the newest line.
    private var liveSpeech: some View {
        ScrollViewReader { proxy in
            ScrollView(.vertical, showsIndicators: false) {
                LiveSpeechText(text: viewModel.currentTranscription)
                    .font(.system(size: 26, weight: .medium))
                    .lineSpacing(4)
                    .multilineTextAlignment(.center)
                    .frame(maxWidth: .infinity)
                    .id("live")
            }
            .onChange(of: viewModel.currentTranscription) { _, _ in
                proxy.scrollTo("live", anchor: .bottom)
            }
        }
        .frame(height: 200)
        .padding(.horizontal, 28)
        .padding(.top, 16)
    }

    // MARK: - Orb

    private var orb: some View {
        TimelineView(.animation) { timeline in
            let time = timeline.date.timeIntervalSinceReferenceDate
            let wave = sin(time * orbSpeed)
            ZStack {
                Circle()
                    .fill(Theme.accent.opacity(0.16))
                    .frame(width: 230, height: 230)
                    .scaleEffect(1.0 + orbAmplitude * 1.8 * wave)
                Circle()
                    .fill(Theme.accent.opacity(0.32))
                    .frame(width: 185, height: 185)
                    .scaleEffect(1.0 + orbAmplitude * 1.3 * sin(time * orbSpeed + 0.6))
                Circle()
                    .fill(Theme.accent)
                    .frame(width: 140, height: 140)
                    .scaleEffect(1.0 + orbAmplitude * wave)
            }
            .opacity(orbOpacity)
        }
        .frame(width: 260, height: 260)
    }

    private var orbSpeed: Double {
        switch viewModel.state {
        case .speaking: return 7.0
        case .thinking: return 4.0
        case .listening: return viewModel.isWaitingForPhrase ? 0.8 : 1.6
        case .idle, .disconnected: return 0.8
        }
    }

    private var orbAmplitude: Double {
        switch viewModel.state {
        case .speaking: return 0.09
        case .thinking: return 0.04
        case .listening: return viewModel.isWaitingForPhrase ? 0.015 : 0.05
        case .idle, .disconnected: return 0.015
        }
    }

    private var orbOpacity: Double {
        viewModel.isConnected && (viewModel.wantsListening || viewModel.state != .idle) ? 1.0 : 0.45
    }

    // MARK: - Text

    private var statusText: String {
        guard viewModel.isConnected else { return "Not connected" }
        switch viewModel.state {
        case .listening:
            if viewModel.isWaitingForPhrase { return "Say \"\(TriggerPhrase.spoken)\"" }
            return viewModel.isExpectingMessage && !isShowingLiveSpeech ? "Go ahead" : "Listening"
        case .thinking: return isShowingLiveSpeech ? "Adding to your message" : "Thinking"
        case .speaking: return "Speaking"
        case .idle: return viewModel.wantsListening ? "Ready" : "Mic off"
        case .disconnected: return "Not connected"
        }
    }

    private var caption: String {
        if let error = viewModel.errorMessage { return error }
        if viewModel.state == .speaking,
           let last = viewModel.transcript.last(where: { $0.role == .assistant }) {
            return last.text
        }
        if viewModel.state == .speaking { return "" }
        if viewModel.isWaitingForPhrase {
            return viewModel.state == .thinking ? "Say \"\(TriggerPhrase.spoken)\" to add something." : "Nothing is sent until you do."
        }
        return viewModel.state == .listening ? "Say \"look at this\" when you want me to see." : ""
    }

    // MARK: - Camera

    private var cameraThumbnail: some View {
        Group {
            if viewModel.activeFrameSource == .iPhone {
                CameraPreviewView(session: viewModel.cameraManager.captureSession)
            } else if viewModel.rayBanFrame != nil {
                RayBanVideoView(rayBanManager: viewModel.rayBanManager)
            } else {
                ZStack {
                    Theme.surface
                    Image(systemName: "eyeglasses")
                        .font(.system(size: 22, weight: .light))
                        .foregroundStyle(Theme.secondary)
                }
            }
        }
        .frame(width: 84, height: 112)
        .clipShape(RoundedRectangle(cornerRadius: 14, style: .continuous))
    }
}
