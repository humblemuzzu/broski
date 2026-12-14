import BroskiCore
import Foundation

/// What a terminal row says in the terminals index: the space or session it belongs to as its title,
/// then what it is doing or where it runs. Program text stays exactly as the program wrote it.
nonisolated struct TerminalRowPresentation: Equatable {
    let title: String
    let detail: String?
    let urgent: Bool
}

nonisolated extension MuxTerminal {
    func presentation(inGroup path: [String], agentName: String?) -> TerminalRowPresentation {
        let names = path.map { $0.trimmingCharacters(in: .whitespacesAndNewlines) }.filter { !$0.isEmpty }
        let groupName = names.first(where: { !$0.isNumeric }) ?? names.first
        let folder = cwd.flatMap { $0.isEmpty ? nil : URL(fileURLWithPath: $0).lastPathComponent }
        let cleanTitle = readableTitle
        let title = groupName ?? cleanTitle ?? folder ?? foreground?.name ?? agentName ?? "Terminal"

        let detail: String?
        let urgent: Bool
        if let exited {
            detail = exited.signal.map { "Ended by signal \($0)" } ?? "Exited \(exited.code ?? 0)"
            urgent = false
        } else if let status, let message = status.msg, !message.isEmpty {
            detail = message
            urgent = status.state == .blocked
        } else {
            urgent = false
            if let agentName, !agentName.isEmpty { detail = agentName }
            else {
                let trail = names.dropFirst().first(where: { !$0.isNumeric && $0 != title })
                let foregroundName = foreground?.name.isEmpty == false ? foreground?.name : nil
                var parts: [String] = []
                if let trail { parts.append(trail) }
                if let foregroundName, foregroundName != title, !parts.contains(where: { $0.caseInsensitiveCompare(foregroundName) == .orderedSame }) {
                    parts.append(foregroundName)
                }
                if !parts.isEmpty {
                    detail = parts.joined(separator: " · ")
                } else if let folder, folder != title {
                    detail = folder
                } else if let cleanTitle, cleanTitle != title {
                    detail = cleanTitle
                } else {
                    detail = nil
                }
            }
        }
        return TerminalRowPresentation(title: title, detail: detail, urgent: urgent)
    }

    /// The terminal's own title unless it is only a shell prompt, which says nothing a list can use.
    private var readableTitle: String? {
        let text = title.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !text.isEmpty, !looksLikeShellPrompt(text) else { return nil }
        return text
    }

    private func looksLikeShellPrompt(_ text: String) -> Bool {
        if text.contains("@"), text.contains(":") { return true }
        guard let last = text.last, ["%", "$", "#"].contains(last), !text.contains(" ") else { return false }
        return true
    }
}

nonisolated extension String {
    var isNumeric: Bool {
        !isEmpty && allSatisfy(\.isNumber)
    }
}
