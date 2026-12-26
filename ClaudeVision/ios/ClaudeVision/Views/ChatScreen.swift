import PhotosUI
import SwiftUI

// MARK: - Theme

enum Theme {
    static let background = Color(red: 0.149, green: 0.149, blue: 0.141)
    static let surface = Color(red: 0.192, green: 0.192, blue: 0.184)
    static let bubble = Color(red: 0.078, green: 0.078, blue: 0.075)
    static let text = Color(red: 0.961, green: 0.957, blue: 0.929)
    static let secondary = Color(red: 0.69, green: 0.68, blue: 0.64)
    static let accent = Color(red: 0.851, green: 0.467, blue: 0.341)
}

// MARK: - Chat screen

struct ContentView: View {
    @StateObject private var viewModel = SessionViewModel()
    @State private var showSettings = false
    @State private var showConversations = false
    @State private var showVoice = false
    @State private var textInput = ""
    @State private var hasRequestedPermissions = false
    @State private var pickedPhoto: PhotosPickerItem?
    @FocusState private var composerFocused: Bool
    @Environment(\.scenePhase) private var scenePhase

    var body: some View {
        ZStack {
            Theme.background.ignoresSafeArea()

            VStack(spacing: 0) {
                header

                if viewModel.transcript.isEmpty && viewModel.currentTranscription.isEmpty {
                    emptyState
                } else {
                    ChatTranscriptView(
                        messages: viewModel.transcript,
                        isThinking: viewModel.isProcessing,
                        liveText: viewModel.currentTranscription,
                        loadImage: { path in await viewModel.bridge.fetchData(path: path) }
                    )
                }

                if let error = viewModel.errorMessage {
                    Text(error)
                        .font(.system(size: 13))
                        .foregroundStyle(Color.red.opacity(0.9))
                        .frame(maxWidth: .infinity, alignment: .leading)
                        .padding(.horizontal, 20)
                        .padding(.bottom, 6)
                }

                composer
            }
        }
        .sheet(isPresented: $showSettings) {
            SettingsView(
                config: $viewModel.config,
                activeFrameSource: $viewModel.activeFrameSource,
                isConnected: viewModel.isConnected,
                frameSourceStatus: viewModel.frameSourceStatus,
                rayBanManager: viewModel.rayBanManager,
                modeManager: viewModel.modeManager,
                onConnect: { Task { await viewModel.connect() } },
                onConnectGlasses: { Task { await viewModel.connectGlasses() } }
            )
        }
        .sheet(isPresented: $showConversations) {
            ConversationsView(viewModel: viewModel)
        }
        .fullScreenCover(isPresented: $showVoice) {
            VoiceModeView(viewModel: viewModel)
        }
        .onAppear {
            UIApplication.shared.isIdleTimerDisabled = true
        }
        .onDisappear {
            UIApplication.shared.isIdleTimerDisabled = false
        }
        .onChange(of: scenePhase) { _, phase in
            if phase == .background { viewModel.leftScreen() }
        }
        .task {
            guard !hasRequestedPermissions else { return }
            hasRequestedPermissions = true
            let authorized = await viewModel.speechManager.requestAuthorization()
            if authorized {
                await viewModel.connect()
            }
        }
    }

    // MARK: - Header

    private var header: some View {
        HStack(spacing: 12) {
            Button {
                composerFocused = false
                showConversations = true
            } label: {
                Image(systemName: "line.3.horizontal")
                    .font(.system(size: 19, weight: .medium))
                    .foregroundStyle(Theme.text)
                    .frame(width: 40, height: 40)
            }

            Spacer(minLength: 0)

            VStack(spacing: 2) {
                Text(viewModel.currentConversationTitle.isEmpty ? "New conversation" : viewModel.currentConversationTitle)
                    .font(.system(size: 15, weight: .semibold))
                    .foregroundStyle(Theme.text)
                    .lineLimit(1)

                HStack(spacing: 5) {
                    Circle()
                        .fill(viewModel.isConnected ? Color.green : Color.red)
                        .frame(width: 6, height: 6)
                    if viewModel.isPrivate {
                        Label("Private", systemImage: "lock.fill")
                            .font(.system(size: 11, weight: .semibold))
                            .foregroundStyle(Color.green)
                    }
                    Text(statusLine)
                        .font(.system(size: 11))
                        .foregroundStyle(Theme.secondary)
                    Image(systemName: viewModel.activeFrameSource.icon)
                        .font(.system(size: 10))
                        .foregroundStyle(Theme.secondary)
                }
            }

            Spacer(minLength: 0)

            Button {
                composerFocused = false
                showSettings = true
            } label: {
                Image(systemName: "gearshape")
                    .font(.system(size: 18, weight: .medium))
                    .foregroundStyle(Theme.text)
                    .frame(width: 40, height: 40)
            }
        }
        .padding(.horizontal, 10)
        .padding(.vertical, 6)
    }

    private var statusLine: String {
        guard viewModel.isConnected else { return "Not connected" }
        if viewModel.state == .idle && !viewModel.wantsListening { return "Mic off" }
        if viewModel.state == .listening && viewModel.isWaitingForPhrase { return "Say \"\(TriggerPhrase.spoken)\"" }
        return viewModel.state.rawValue
    }

    // MARK: - Empty state

    private var emptyState: some View {
        VStack(spacing: 18) {
            Spacer()
            Image(systemName: "sparkle")
                .font(.system(size: 44, weight: .regular))
                .foregroundStyle(Theme.accent)
            Text("What can I help with?")
                .font(.system(size: 28, weight: .regular, design: .serif))
                .foregroundStyle(Theme.text)
            Text("Type, or tap the waveform to talk.")
                .font(.system(size: 14))
                .foregroundStyle(Theme.secondary)
                .multilineTextAlignment(.center)
                .padding(.horizontal, 40)
            Spacer()
            Spacer()
        }
        .frame(maxWidth: .infinity)
        .contentShape(Rectangle())
        .onTapGesture { composerFocused = false }
    }

    // MARK: - Composer

    private var composer: some View {
        VStack(alignment: .leading, spacing: 10) {
            TextField(viewModel.isPrivate ? "Message" : "Reply to Claude", text: $textInput, axis: .vertical)
                .lineLimit(1...5)
                .font(.system(size: 17))
                .foregroundStyle(Theme.text)
                .tint(Theme.accent)
                .focused($composerFocused)

            HStack(spacing: 12) {
                Button {
                    if viewModel.isConnected {
                        viewModel.toggleListening()
                    } else {
                        Task { await viewModel.connect() }
                    }
                } label: {
                    Image(systemName: viewModel.wantsListening ? "mic.fill" : "mic.slash")
                        .font(.system(size: 17, weight: .medium))
                        .foregroundStyle(viewModel.wantsListening ? Theme.accent : Theme.secondary)
                        .frame(width: 36, height: 36)
                        .background(Theme.background, in: Circle())
                }

                Button {
                    let text = trimmedInput
                    textInput = ""
                    composerFocused = false
                    Task { await viewModel.takeAndSendPhoto(text: text) }
                } label: {
                    composerIcon(viewModel.isTakingPhoto ? "hourglass" : "camera.fill")
                }
                .disabled(!viewModel.isConnected || viewModel.isTakingPhoto)
                .accessibilityLabel("Take a photo")

                PhotosPicker(selection: $pickedPhoto, matching: .images) {
                    composerIcon("photo.on.rectangle")
                }
                .disabled(!viewModel.isConnected)
                .accessibilityLabel("Choose a photo")
                .onChange(of: pickedPhoto) { _, item in
                    guard let item else { return }
                    pickedPhoto = nil
                    let text = trimmedInput
                    textInput = ""
                    composerFocused = false
                    Task { await viewModel.sendPickedPhoto((try? await item.loadTransferable(type: Data.self)) ?? Data(), text: text) }
                }

                Spacer()

                if trimmedInput.isEmpty {
                    Button {
                        composerFocused = false
                        showVoice = true
                    } label: {
                        Image(systemName: "waveform")
                            .font(.system(size: 16, weight: .semibold))
                            .foregroundStyle(Theme.background)
                            .frame(width: 36, height: 36)
                            .background(Theme.text, in: Circle())
                    }
                } else {
                    Button(action: sendTextInput) {
                        Image(systemName: "arrow.up")
                            .font(.system(size: 16, weight: .bold))
                            .foregroundStyle(Color.white)
                            .frame(width: 36, height: 36)
                            .background(Theme.accent, in: Circle())
                    }
                }
            }
        }
        .padding(.horizontal, 16)
        .padding(.top, 14)
        .padding(.bottom, 10)
        .background(Theme.surface, in: RoundedRectangle(cornerRadius: 24, style: .continuous))
        .padding(.horizontal, 10)
        .padding(.bottom, 8)
    }

    private func composerIcon(_ name: String) -> some View {
        Image(systemName: name)
            .font(.system(size: 16, weight: .medium))
            .foregroundStyle(Theme.secondary)
            .frame(width: 36, height: 36)
            .background(Theme.background, in: Circle())
    }

    private var trimmedInput: String {
        textInput.trimmingCharacters(in: .whitespacesAndNewlines)
    }

    private func sendTextInput() {
        let text = trimmedInput
        guard !text.isEmpty else { return }
        textInput = ""
        composerFocused = false
        Task { await viewModel.sendText(text) }
    }
}
