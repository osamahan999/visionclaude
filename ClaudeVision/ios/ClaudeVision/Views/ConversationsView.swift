import SwiftUI

/// Pick which conversation the glasses talk to, or start a new one.
struct ConversationsView: View {
    @ObservedObject var viewModel: SessionViewModel
    @Environment(\.dismiss) private var dismiss

    var body: some View {
        NavigationStack {
            List {
                Section {
                    Button {
                        Task {
                            await viewModel.startNewConversation()
                            dismiss()
                        }
                    } label: {
                        Label("New conversation", systemImage: "plus.bubble")
                    }
                }

                Section("Conversations") {
                    ForEach(viewModel.conversations) { conversation in
                        Button {
                            Task {
                                await viewModel.selectConversation(conversation.id)
                                dismiss()
                            }
                        } label: {
                            HStack {
                                VStack(alignment: .leading, spacing: 3) {
                                    Text(conversation.title)
                                        .lineLimit(2)
                                    Text(conversation.remote == true ? "Open in Remote Control" : "\(conversation.count) messages")
                                        .font(.caption)
                                        .foregroundStyle(conversation.remote == true ? Color.orange : Color.secondary)
                                }
                                Spacer()
                                if conversation.id == viewModel.currentConversationId {
                                    Image(systemName: "checkmark")
                                        .foregroundStyle(.orange)
                                }
                            }
                        }
                        .foregroundStyle(.primary)
                        .swipeActions(edge: .leading) {
                            Button {
                                Task { await viewModel.setRemote(conversation.id, on: conversation.remote != true) }
                            } label: {
                                if conversation.remote == true {
                                    Label("Take back", systemImage: "eyeglasses")
                                } else {
                                    Label("Remote Control", systemImage: "desktopcomputer")
                                }
                            }
                            .tint(.orange)
                        }
                        .contextMenu {
                            Button {
                                Task { await viewModel.setRemote(conversation.id, on: conversation.remote != true) }
                            } label: {
                                if conversation.remote == true {
                                    Label("Take back for the glasses", systemImage: "eyeglasses")
                                } else {
                                    Label("Open in Remote Control", systemImage: "desktopcomputer")
                                }
                            }
                        }
                        .swipeActions {
                            Button(role: .destructive) {
                                Task { await viewModel.deleteConversation(conversation.id) }
                            } label: {
                                Label("Delete", systemImage: "trash")
                            }
                        }
                    }
                }
            }
            .navigationTitle("Conversations")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .topBarTrailing) {
                    Button("Done") { dismiss() }
                }
            }
            .task {
                await viewModel.refreshConversations()
            }
        }
    }
}
