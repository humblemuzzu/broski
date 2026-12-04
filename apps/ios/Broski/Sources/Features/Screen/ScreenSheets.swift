import BroskiCore
import SwiftUI

struct ScreenAuthSheet: View {
    let machineName: String
    let schemes: [AuthScheme]
    let initialUsername: String
    let errorMessage: String?
    let onSubmit: (String, String, Bool) -> Void
    let onCancel: () -> Void

    @State private var username: String
    @State private var password = ""
    @State private var remember = true

    init(
        machineName: String,
        schemes: [AuthScheme],
        initialUsername: String = "",
        errorMessage: String?,
        onSubmit: @escaping (String, String, Bool) -> Void,
        onCancel: @escaping () -> Void
    ) {
        self.machineName = machineName
        self.schemes = schemes
        self.initialUsername = initialUsername
        self.errorMessage = errorMessage
        self.onSubmit = onSubmit
        self.onCancel = onCancel
        _username = State(initialValue: initialUsername)
    }

    private var needsUsername: Bool {
        schemes.contains(.appleCredentials)
    }

    var body: some View {
        NavigationStack {
            Form {
                Section {
                    VStack(spacing: Spacing.s) {
                        Image(systemName: "laptopcomputer")
                            .font(.system(size: 40, weight: .light))
                            .foregroundStyle(.secondary)
                        Text(machineName)
                            .font(.title3.weight(.semibold))
                            .multilineTextAlignment(.center)
                        Text("Sign in with your Mac's username and password to see its screen.")
                            .font(.subheadline)
                            .foregroundStyle(.secondary)
                            .multilineTextAlignment(.center)
                    }
                    .frame(maxWidth: .infinity)
                    .listRowBackground(Color.clear)
                }
                if let errorMessage {
                    Section {
                        Banner(style: .error, message: errorMessage)
                            .listRowInsets(EdgeInsets())
                            .listRowBackground(Color.clear)
                    }
                }
                Section {
                    if needsUsername {
                        TextField("Mac username", text: $username)
                            .textContentType(.username)
                            .textInputAutocapitalization(.never)
                            .autocorrectionDisabled()
                    }
                    SecureField("Mac password", text: $password)
                        .textContentType(.password)
                    Toggle("Remember on This iPhone", isOn: $remember)
                } footer: {
                    Label("Sent end-to-end encrypted to your Mac's Screen Sharing. Remembered only in this iPhone's keychain.", systemImage: "lock.fill")
                }
            }
            .navigationTitle("Mac Login")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button("Cancel", systemImage: "xmark", action: onCancel)
                }
                ToolbarItem(placement: .confirmationAction) {
                    Button("Connect", systemImage: "checkmark") {
                        onSubmit(username.trimmingCharacters(in: .whitespacesAndNewlines), password, remember)
                        password = ""
                    }
                    .prominentStyle()
                    .disabled(password.isEmpty || (needsUsername && username.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty))
                }
            }
        }
        .inkTint()
    }
}

struct ScreenTextEntrySheet: View {
    let isPassword: Bool
    let onSend: (String, Bool) -> Void
    let onCancel: () -> Void

    @State private var text = ""
    @State private var pressReturn = true

    var body: some View {
        NavigationStack {
            Form {
                Section {
                    if isPassword {
                        SecureField("Password", text: $text)
                            .textContentType(.password)
                    } else {
                        TextField("Text to type on Mac", text: $text)
                            .textInputAutocapitalization(.never)
                            .autocorrectionDisabled()
                    }
                    Toggle("Press Return", isOn: $pressReturn)
                } footer: {
                    Text(
                        isPassword
                            ? "Fill it from Passwords with Face ID, then send it into the field your Mac has open. It is cleared once sent."
                            : "Types into the window your Mac has in front, all at once."
                    )
                }
            }
            .navigationTitle(isPassword ? "Type Password" : "Type Text")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button("Cancel", systemImage: "xmark", action: onCancel)
                }
                ToolbarItem(placement: .confirmationAction) {
                    Button("Send", systemImage: "arrow.up") {
                        let toSend = text
                        text = ""
                        onSend(toSend, pressReturn)
                    }
                    .prominentStyle()
                    .disabled(text.isEmpty)
                }
            }
        }
        .inkTint()
    }
}

struct ScreenDisabledView: View {
    let machineName: String
    let detail: String
    let onRetry: () -> Void

    var body: some View {
        ContentUnavailableView {
            Label("Screen Sharing Is Off", systemImage: "display.trianglebadge.exclamationmark")
        } description: {
            Text("On \(machineName), open System Settings → General → Sharing and turn on Screen Sharing once.\n\n\(detail)")
        } actions: {
            Button("Try Again", action: onRetry)
                .primaryActionStyle()
        }
        .padding()
    }
}
