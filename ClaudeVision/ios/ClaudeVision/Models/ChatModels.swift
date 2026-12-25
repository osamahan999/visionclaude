import Foundation

struct ChatRequest: Encodable {
    let text: String
    let images: [String] // base64 JPEG strings
    let conversation_id: String?
}

struct ChatResponse: Decodable {
    let text: String
    let tool_calls: [ToolCallResult]
    let conversation_id: String
}

struct ToolCallResult: Decodable {
    let name: String
    let result: AnyCodable
}

struct HealthResponse: Decodable {
    let status: String
    let uptime: Double?       // gateway mode
    let mode: String?         // channel mode
    let clients: Int?         // channel mode
    let tts: Bool?            // channel mode
}

struct ConversationSummary: Identifiable, Decodable, Equatable {
    let id: String
    let title: String
    let updatedAt: String
    let count: Int
    let remote: Bool?
    let local: Bool?
}

struct ConversationMessage: Decodable {
    let role: String
    let text: String
    let image: String?
}

struct ConversationListResponse: Decodable {
    let current: String
    let conversations: [ConversationSummary]
    let messages: [ConversationMessage]?
}

// Wrapper for decoding arbitrary JSON values
struct AnyCodable: Decodable {
    let value: Any

    init(from decoder: Decoder) throws {
        let container = try decoder.singleValueContainer()
        if let dict = try? container.decode([String: AnyCodable].self) {
            value = dict.mapValues { $0.value }
        } else if let array = try? container.decode([AnyCodable].self) {
            value = array.map { $0.value }
        } else if let string = try? container.decode(String.self) {
            value = string
        } else if let int = try? container.decode(Int.self) {
            value = int
        } else if let double = try? container.decode(Double.self) {
            value = double
        } else if let bool = try? container.decode(Bool.self) {
            value = bool
        } else if container.decodeNil() {
            value = NSNull()
        } else {
            value = NSNull()
        }
    }
}

struct TranscriptMessage: Identifiable {
    let id = UUID()
    let role: Role
    var text: String
    let timestamp: Date
    let toolCalls: [ToolCallResult]
    let imageData: Data?     // a photo taken just now
    let imagePath: String?   // a photo kept on the server

    enum Role {
        case user
        case assistant
        case photo
    }

    init(role: Role, text: String, toolCalls: [ToolCallResult] = [], imageData: Data? = nil, imagePath: String? = nil) {
        self.role = role
        self.text = text
        self.timestamp = Date()
        self.toolCalls = toolCalls
        self.imageData = imageData
        self.imagePath = imagePath
    }
}
