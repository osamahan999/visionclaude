import SwiftUI

/// Who the private model is. It takes this on in every private conversation.
struct PersonalityView: View {
    @ObservedObject var viewModel: SessionViewModel
    @Environment(\.dismiss) private var dismiss
    @State private var text = ""
    @State private var isLoaded = false
    @State private var isSaving = false
    @State private var problem: String?

    var body: some View {
        Form {
            Section {
                TextEditor(text: $text)
                    .frame(minHeight: 220)
                    .disabled(!isLoaded || isSaving)
            } footer: {
                Text("Describe who it should be: a name, how it talks, what it cares about. It is used in every private conversation, starting with the next reply. Leave it empty for none. It is kept on your home server and never sent to Claude.")
            }
            if let problem {
                Section {
                    Text(problem).foregroundStyle(.red)
                    if !isLoaded {
                        Button("Try again") { Task { await load() } }
                    }
                }
            }
        }
        .navigationTitle("Personality")
        .navigationBarTitleDisplayMode(.inline)
        .toolbar {
            ToolbarItem(placement: .confirmationAction) {
                Button("Save") { Task { await save() } }
                    .disabled(!isLoaded || isSaving)
            }
        }
        .task { if !isLoaded { await load() } }
    }

    private func load() async {
        do {
            text = try await viewModel.loadPersonality()
            isLoaded = true
            problem = nil
        } catch {
            problem = "Could not reach the home server."
        }
    }

    private func save() async {
        isSaving = true
        defer { isSaving = false }
        do {
            try await viewModel.savePersonality(text)
            dismiss()
        } catch {
            problem = "Not saved. The home server did not accept it."
        }
    }
}
