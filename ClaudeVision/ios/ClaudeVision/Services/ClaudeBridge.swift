import Foundation
import AVFoundation

/// Something Claude says, sent by the server.
struct ClaudeReply {
    enum Kind {
        case answer      // the answer to the message being worked on
        case interim     // a short line while still working on it
        case background  // the result of an earlier job
    }
    let text: String
    let audioURL: String?
    let kind: Kind
    /// Already in the message list, so it only needs to be spoken.
    let isStored: Bool
    /// Server id, so a later "cancel" can stop it.
    var id: String? = nil
}

/// Bridges the iOS app to either:
/// - Channel mode (WebSocket → Claude Code session, uses ALL your MCP tools + skills)
/// - Gateway mode (REST → standalone gateway server, uses Claude API)
///
/// Channel mode is the default and preferred mode.
class ClaudeBridge: NSObject, ObservableObject, URLSessionWebSocketDelegate {
    @Published var isConnected: Bool = false
    @Published var mode: ConnectionMode = .channel

    enum ConnectionMode: String {
        case channel  // WebSocket → Claude Code session
        case gateway  // REST → gateway server (fallback)
    }

    // Callbacks
    var onReply: ((ClaudeReply) -> Void)?
    var onStatus: ((String) -> Void)?
    var onThinking: ((String) -> Void)?
    var onDisconnect: (() -> Void)?
    var onCaptureRequest: ((String) -> Void)?        // (capture id)
    var onConversation: ((String, String) -> Void)?  // (id, title)
    var onOpenApp: ((URL, String) -> Void)?          // (url, what to tell the user)
    var onCancel: ((String) -> Void)?                // (reply id) the server's filter withdrew it

    private var webSocket: URLSessionWebSocketTask?
    private var urlSession: URLSession?
    private var config: ClaudeConfig
    private var conversationId: String?
    private var reconnectAttempts = 0
    private let maxReconnectAttempts = 5
    private var isManualDisconnect = false
    private var pingTimer: Timer?
    private var reconnectScheduled = false
    private var seenReplyIds: [String] = []

    init(config: ClaudeConfig) {
        self.config = config
        super.init()
    }

    func updateConfig(_ config: ClaudeConfig) {
        self.config = config
    }

    // MARK: - Channel Mode (WebSocket)

    func connectWebSocket() {
        isManualDisconnect = false
        reconnectAttempts = 0

        let wsURL = config.wsURL
        print("[Bridge] Connecting WebSocket to \(wsURL)")

        let oldSocket = webSocket
        let oldSession = urlSession
        webSocket = nil
        oldSocket?.cancel(with: .goingAway, reason: nil)
        oldSession?.invalidateAndCancel()

        let session = URLSession(configuration: .default, delegate: self, delegateQueue: .main)
        self.urlSession = session
        var request = URLRequest(url: wsURL)
        if !config.channelToken.isEmpty {
            request.setValue("Bearer \(config.channelToken)", forHTTPHeaderField: "Authorization")
        }
        let task = session.webSocketTask(with: request)
        self.webSocket = task
        task.resume()
        receiveMessage(on: task)
    }

    func disconnect() {
        isManualDisconnect = true
        pingTimer?.invalidate()
        pingTimer = nil
        webSocket?.cancel(with: .goingAway, reason: nil)
        webSocket = nil
        isConnected = false
        onDisconnect?()
    }

    private func receiveMessage(on task: URLSessionWebSocketTask) {
        task.receive { [weak self] result in
            guard let self, task === self.webSocket else { return }
            switch result {
            case .success(let message):
                switch message {
                case .string(let text):
                    self.handleWebSocketMessage(text)
                case .data(let data):
                    if let text = String(data: data, encoding: .utf8) {
                        self.handleWebSocketMessage(text)
                    }
                @unknown default:
                    break
                }
                self.receiveMessage(on: task) // Keep listening
            case .failure(let error):
                print("[Bridge] WebSocket receive error: \(error)")
                DispatchQueue.main.async {
                    guard task === self.webSocket else { return }
                    self.isConnected = false
                    self.attemptReconnect()
                }
            }
        }
    }

    private func handleWebSocketMessage(_ text: String) {
        guard let data = text.data(using: .utf8),
              let json = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
              let type = json["type"] as? String else { return }

        DispatchQueue.main.async { [weak self] in
            guard let self else { return }
            switch type {
            case "status":
                let status = json["status"] as? String ?? ""
                print("[Bridge] Status: \(status)")
                if status == "connected" {
                    self.isConnected = true
                    self.reconnectAttempts = 0
                    self.startPingTimer()
                }
                self.onStatus?(status)

            case "reply", "interim":
                let replyText = json["text"] as? String ?? ""
                if let replyId = json["id"] as? String {
                    if self.seenReplyIds.contains(replyId) { return }
                    self.seenReplyIds.append(replyId)
                    if self.seenReplyIds.count > 50 { self.seenReplyIds.removeFirst() }
                }
                let audioUrl = json["audio_url"] as? String
                let fullAudioUrl: String?
                if let audioPath = audioUrl {
                    fullAudioUrl = "http://\(self.config.gatewayHost):\(self.config.gatewayPort)\(audioPath)"
                } else {
                    fullAudioUrl = nil
                }
                print("[Bridge] Reply: \(replyText.count) characters")
                let kind: ClaudeReply.Kind = type == "interim" ? .interim
                    : json["background"] as? Bool == true ? .background : .answer
                self.onReply?(ClaudeReply(text: replyText, audioURL: fullAudioUrl, kind: kind,
                                          isStored: json["stored"] as? Bool ?? false,
                                          id: json["id"] as? String))

            case "capture":
                if let captureId = json["id"] as? String {
                    self.onCaptureRequest?(captureId)
                }

            case "conversation":
                if let conversationId = json["id"] as? String {
                    self.onConversation?(conversationId, json["title"] as? String ?? "")
                }

            case "cancel":
                if let replyId = json["id"] as? String { self.onCancel?(replyId) }

            case "open_app":
                if let text = json["url"] as? String, let url = URL(string: text) {
                    self.onOpenApp?(url, json["title"] as? String ?? "Open the app")
                }

            case "thinking":
                let thinkText = json["text"] as? String ?? ""
                self.onThinking?(thinkText)

            default:
                break
            }
        }
    }

    // MARK: - Send Messages

    /// Send text + optional image via WebSocket (channel mode)
    func sendMessage(text: String, image: Data? = nil, source: String = "iphone", mode modeNote: String? = nil, voice: String? = nil, lastReplyUnheard: Bool = false) {
        guard mode == .channel else {
            if PrivateMode.isOn { return }
            // Fallback to REST
            Task { try? await chatREST(text: text, images: image.map { [$0] } ?? []) }
            return
        }

        var payload: [String: Any] = [
            "id": "ios-\(Date().timeIntervalSince1970)",
            "text": text,
            "source": source,
        ]

        if let imageData = image {
            payload["image"] = imageData.base64EncodedString()
        }
        if let modeNote {
            payload["mode"] = modeNote
        }
        if lastReplyUnheard {
            payload["unheard"] = true
        }
        if PrivateMode.isOn {
            payload["voice"] = voice // the private model gets no mode, only this
            payload["private"] = true // the server drops it if it is not in private mode itself
        }

        guard let jsonData = try? JSONSerialization.data(withJSONObject: payload),
              let jsonString = String(data: jsonData, encoding: .utf8) else { return }

        webSocket?.send(.string(jsonString)) { error in
            if let error {
                print("[Bridge] WebSocket send error: \(error)")
            }
        }

        print("[Bridge] Sent: \(text.count) characters source=\(source) image=\(image != nil)")
    }

    /// Upload image via HTTP multipart (for large images, avoids base64 bloat over WS)
    func uploadImage(text: String, image: Data, source: String = "iphone") async throws {
        let url = URL(string: "http://\(config.gatewayHost):\(config.gatewayPort)/upload")!
        var request = URLRequest(url: url)
        request.httpMethod = "POST"
        if !config.channelToken.isEmpty {
            request.setValue("Bearer \(config.channelToken)", forHTTPHeaderField: "Authorization")
        }

        let boundary = "VisionClaude-\(UUID().uuidString)"
        request.setValue("multipart/form-data; boundary=\(boundary)", forHTTPHeaderField: "Content-Type")

        var body = Data()
        let fields: [(String, String)] = [
            ("id", "ios-\(Date().timeIntervalSince1970)"),
            ("text", text),
            ("source", source),
        ]
        for (key, value) in fields {
            body.append("--\(boundary)\r\n".data(using: .utf8)!)
            body.append("Content-Disposition: form-data; name=\"\(key)\"\r\n\r\n".data(using: .utf8)!)
            body.append("\(value)\r\n".data(using: .utf8)!)
        }
        body.append("--\(boundary)\r\n".data(using: .utf8)!)
        body.append("Content-Disposition: form-data; name=\"image\"; filename=\"frame.jpg\"\r\n".data(using: .utf8)!)
        body.append("Content-Type: image/jpeg\r\n\r\n".data(using: .utf8)!)
        body.append(image)
        body.append("\r\n--\(boundary)--\r\n".data(using: .utf8)!)

        request.httpBody = body

        let (_, response) = try await URLSession.shared.data(for: request)
        guard let http = response as? HTTPURLResponse, http.statusCode == 204 else {
            throw ClaudeBridgeError.serverError(statusCode: (response as? HTTPURLResponse)?.statusCode ?? 0, message: "Upload failed")
        }
        print("[Bridge] Uploaded \(source) image (\(image.count / 1024)KB)")
    }

    // MARK: - Photos on request

    /// Answer a capture request from the server. An empty body tells it no photo is available.
    func uploadPhoto(captureId: String, image: Data?) async {
        var components = URLComponents()
        components.scheme = "http"
        components.host = config.gatewayHost
        components.port = config.gatewayPort
        components.path = "/photo"
        components.queryItems = [URLQueryItem(name: "id", value: captureId)]
        guard let url = components.url else { return }
        var request = URLRequest(url: url)
        request.httpMethod = "POST"
        request.setValue("image/jpeg", forHTTPHeaderField: "Content-Type")
        if !config.channelToken.isEmpty {
            request.setValue("Bearer \(config.channelToken)", forHTTPHeaderField: "Authorization")
        }
        request.httpBody = image ?? Data()
        do {
            _ = try await URLSession.shared.data(for: request)
            print("[Bridge] Sent requested photo (\((image?.count ?? 0) / 1024)KB)")
        } catch {
            print("[Bridge] Photo upload failed: \(error)")
        }
    }

    /// Fetch a file from the server (a photo kept with a conversation).
    func fetchData(path: String) async -> Data? {
        guard let url = URL(string: "http://\(config.gatewayHost):\(config.gatewayPort)\(path)") else { return nil }
        var request = URLRequest(url: url)
        if !config.channelToken.isEmpty {
            request.setValue("Bearer \(config.channelToken)", forHTTPHeaderField: "Authorization")
        }
        guard let (data, response) = try? await URLSession.shared.data(for: request),
              (response as? HTTPURLResponse)?.statusCode == 200 else { return nil }
        return data
    }

    // MARK: - Conversations

    private func conversationCall(_ path: String, body: [String: String]? = nil) async throws -> ConversationListResponse {
        try JSONDecoder().decode(ConversationListResponse.self, from: try await serverCall(path, body: body))
    }

    private func serverCall(_ path: String, body: [String: String]? = nil) async throws -> Data {
        let url = URL(string: "http://\(config.gatewayHost):\(config.gatewayPort)\(path)")!
        var request = URLRequest(url: url)
        request.timeoutInterval = 15
        if !config.channelToken.isEmpty {
            request.setValue("Bearer \(config.channelToken)", forHTTPHeaderField: "Authorization")
        }
        if let body {
            request.httpMethod = "POST"
            request.setValue("application/json", forHTTPHeaderField: "Content-Type")
            request.httpBody = try JSONSerialization.data(withJSONObject: body)
        }
        let (data, response) = try await URLSession.shared.data(for: request)
        guard let http = response as? HTTPURLResponse, http.statusCode == 200 else {
            throw ClaudeBridgeError.serverError(
                statusCode: (response as? HTTPURLResponse)?.statusCode ?? 0,
                message: "Conversation request failed"
            )
        }
        return data
    }

    func listConversations() async throws -> ConversationListResponse {
        try await conversationCall("/conversations")
    }

    func newConversation() async throws -> ConversationListResponse {
        try await conversationCall("/conversations", body: [:])
    }

    func selectConversation(id: String) async throws -> ConversationListResponse {
        try await conversationCall("/conversations/select", body: ["id": id])
    }

    /// Switch to the private model on the server (on) or back to Claude (off).
    func setPrivate(_ on: Bool) async throws -> ConversationListResponse {
        try await conversationCall("/conversations/local", body: ["on": on ? "true" : "false"])
    }

    /// Who the private model is in every conversation. It is kept on the home server only.
    func personality() async throws -> String {
        struct Response: Decodable { let text: String }
        return try JSONDecoder().decode(Response.self, from: try await serverCall("/local/personality")).text
    }

    func setPersonality(_ text: String) async throws {
        _ = try await serverCall("/local/personality", body: ["text": text])
    }

    /// Have the home server write down what was said. Nil if it cannot; the sound goes nowhere else.
    func transcribe(_ wav: Data) async -> String? {
        guard mode == .channel, let url = URL(string: "http://\(config.gatewayHost):\(config.gatewayPort)/transcribe") else { return nil }
        struct Response: Decodable { let text: String }
        var request = URLRequest(url: url)
        request.httpMethod = "POST"
        request.timeoutInterval = 8
        request.setValue("audio/wav", forHTTPHeaderField: "Content-Type")
        if !config.channelToken.isEmpty {
            request.setValue("Bearer \(config.channelToken)", forHTTPHeaderField: "Authorization")
        }
        guard let (data, response) = try? await URLSession.shared.upload(for: request, from: wav),
              (response as? HTTPURLResponse)?.statusCode == 200 else { return nil }
        return try? JSONDecoder().decode(Response.self, from: data).text
    }

    /// Hand a conversation to Remote Control (on) or take it back for the glasses (off).
    func setRemote(id: String, on: Bool) async throws -> ConversationListResponse {
        try await conversationCall("/conversations/remote", body: ["id": id, "on": on ? "true" : "false"])
    }

    func deleteConversation(id: String) async throws -> ConversationListResponse {
        try await conversationCall("/conversations/delete", body: ["id": id])
    }

    // MARK: - Gateway Mode (REST fallback)

    func chatREST(text: String, images: [Data] = []) async throws -> ChatResponse {
        let base64Images = images.map { $0.base64EncodedString() }
        let request = ChatRequest(text: text, images: base64Images, conversation_id: conversationId)

        var urlRequest = URLRequest(url: config.chatURL)
        urlRequest.httpMethod = "POST"
        urlRequest.setValue("application/json", forHTTPHeaderField: "Content-Type")
        urlRequest.timeoutInterval = 60
        urlRequest.httpBody = try JSONEncoder().encode(request)

        let (data, response) = try await URLSession.shared.data(for: urlRequest)
        guard let http = response as? HTTPURLResponse, http.statusCode == 200 else {
            let body = String(data: data, encoding: .utf8) ?? "Unknown error"
            throw ClaudeBridgeError.serverError(statusCode: (response as? HTTPURLResponse)?.statusCode ?? 0, message: body)
        }

        let chatResponse = try JSONDecoder().decode(ChatResponse.self, from: data)
        conversationId = chatResponse.conversation_id
        return chatResponse
    }

    func checkHealth() async throws -> HealthResponse {
        let url = config.healthURL
        let (data, _) = try await URLSession.shared.data(from: url)
        return try JSONDecoder().decode(HealthResponse.self, from: data)
    }

    // MARK: - Reconnection

    private func attemptReconnect() {
        guard !reconnectScheduled else { return }
        guard !isManualDisconnect, reconnectAttempts < maxReconnectAttempts else {
            print("[Bridge] Giving up reconnection after \(reconnectAttempts) attempts")
            return
        }
        reconnectAttempts += 1
        let delay = min(Double(reconnectAttempts) * 2.0, 10.0)
        print("[Bridge] Reconnecting in \(delay)s (attempt \(reconnectAttempts))")
        reconnectScheduled = true
        let attempts = reconnectAttempts
        DispatchQueue.main.asyncAfter(deadline: .now() + delay) { [weak self] in
            guard let self else { return }
            self.reconnectScheduled = false
            guard !self.isManualDisconnect else { return }
            self.connectWebSocket()
            self.reconnectAttempts = attempts
        }
    }

    private func startPingTimer() {
        pingTimer?.invalidate()
        pingTimer = Timer.scheduledTimer(withTimeInterval: 30, repeats: true) { [weak self] _ in
            self?.webSocket?.sendPing { error in
                if let error {
                    print("[Bridge] Ping failed: \(error)")
                }
            }
        }
    }

    // MARK: - URLSessionWebSocketDelegate

    func urlSession(_ session: URLSession, webSocketTask: URLSessionWebSocketTask, didOpenWithProtocol proto: String?) {
        print("[Bridge] WebSocket opened")
    }

    func urlSession(_ session: URLSession, webSocketTask: URLSessionWebSocketTask, didCloseWith closeCode: URLSessionWebSocketTask.CloseCode, reason: Data?) {
        print("[Bridge] WebSocket closed: \(closeCode)")
        DispatchQueue.main.async { [weak self] in
            guard let self, webSocketTask === self.webSocket else { return }
            self.isConnected = false
            self.attemptReconnect()
        }
    }

    func resetConversation() {
        conversationId = nil
    }
}

enum ClaudeBridgeError: LocalizedError {
    case invalidResponse
    case serverError(statusCode: Int, message: String)

    var errorDescription: String? {
        switch self {
        case .invalidResponse:
            return "Invalid response from server"
        case .serverError(let code, let message):
            return "Server error (\(code)): \(message)"
        }
    }
}
