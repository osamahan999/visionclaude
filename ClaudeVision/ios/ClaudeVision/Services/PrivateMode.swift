import Foundation

/// Private mode: the conversation is with the model on the home server, and nothing said may leave
/// the house. Kept on the phone too, so speech stays on the device from the first word after a start.
enum PrivateMode {
    private static let key = "privateMode"

    static var isOn: Bool {
        get { UserDefaults.standard.bool(forKey: key) }
        set { UserDefaults.standard.set(newValue, forKey: key) }
    }
}
