import SwiftUI
import ThinkingOrbsKit

/// What rides above a terminal's prompt bar or key bar for a moment: the copy a program made on the
/// Mac, offered to this phone's pasteboard on a tap; a file on its way, with Cancel; what was sent;
/// and what the Mac refused. Quiet cards on the composer's glass, each gone once dealt with.
struct TerminalTray: View {
    let copied: String?
    let transfers: TerminalTransfers
    let takeCopy: () -> Void
    let dismissCopy: () -> Void

    var body: some View {
        VStack(spacing: Spacing.s) {
            if let problem = transfers.problem {
                Banner(style: .error, message: problem.message, detail: problem.detail) {
                    Button("OK") { transfers.dismissProblem() }
                }
            }
            if let sending = transfers.sending {
                SendingCard(sending: sending, cancel: transfers.cancel)
            } else if let note = transfers.note {
                Label(note, systemImage: "checkmark.circle")
                    .font(.footnote)
                    .foregroundStyle(.secondary)
                    .frame(maxWidth: .infinity)
                    .padding(Spacing.m)
                    .panelCard()
            }
            if let copied {
                CopyOffer(text: copied, take: takeCopy, dismiss: dismissCopy)
            }
        }
        .padding(.horizontal, Spacing.m)
        .animation(.snappy(duration: 0.22), value: copied)
        .animation(.snappy(duration: 0.22), value: transfers.sending)
        .animation(.snappy(duration: 0.22), value: transfers.note)
    }
}

/// "Copied on your Mac · Copy Here": the text's first line, and the one tap that puts it on this
/// phone's pasteboard.
private struct CopyOffer: View {
    let text: String
    let take: () -> Void
    let dismiss: () -> Void

    private var firstLine: String {
        text.split(whereSeparator: \.isNewline).first.map(String.init) ?? text
    }

    var body: some View {
        HStack(spacing: Spacing.m) {
            Image(systemName: "doc.on.clipboard")
                .foregroundStyle(.secondary)
                .accessibilityHidden(true)
            VStack(alignment: .leading, spacing: Spacing.xxs) {
                Text("Copied on your Mac").font(.footnote.weight(.medium))
                Text(verbatim: firstLine)
                    .font(.caption.monospaced())
                    .foregroundStyle(.secondary)
                    .lineLimit(1)
                    .truncationMode(.tail)
            }
            .accessibilityElement(children: .combine)
            .accessibilityIdentifier("terminal.copied")
            Spacer(minLength: Spacing.s)
            Button("Copy Here", action: take)
                .font(.footnote.weight(.semibold))
                .accessibilityIdentifier("terminal.copyHere")
            Button("Dismiss", systemImage: "xmark", action: dismiss)
                .labelStyle(.iconOnly)
                .font(.footnote.weight(.semibold))
                .foregroundStyle(.secondary)
        }
        .buttonStyle(.borderless)
        .padding(.horizontal, Spacing.l)
        .padding(.vertical, Spacing.m)
        .panelCard()
        .transition(.move(edge: .bottom).combined(with: .opacity))
    }
}

/// "Sending photo.jpg · 2.4 MB · 2 more" over how much of it went, with Cancel; "Cancelled" a
/// moment once cancelled.
private struct SendingCard: View {
    let sending: TerminalTransfers.Sending
    let cancel: () -> Void

    private var words: String {
        if sending.cancelled { return "Cancelled" }
        guard let name = sending.name else { return "Getting the file ready…" }
        var parts = ["Sending \(name)"]
        if sending.bytes > 0 { parts.append(sending.bytes.formatted(.byteCount(style: .file))) }
        if sending.waiting > 0 { parts.append("\(sending.waiting) more") }
        return parts.joined(separator: " · ")
    }

    var body: some View {
        VStack(spacing: Spacing.s) {
            HStack(spacing: Spacing.m) {
                if !sending.cancelled { Orb(.working, side: 18, relativeTo: .footnote) }
                Text(words)
                    .font(.footnote)
                    .lineLimit(1)
                    .truncationMode(.middle)
                    .accessibilityIdentifier("terminal.sending")
                Spacer(minLength: Spacing.s)
                if !sending.cancelled {
                    Button("Cancel", action: cancel)
                        .font(.footnote.weight(.semibold))
                        .buttonStyle(.borderless)
                }
            }
            if let sent = sending.sent, !sending.cancelled {
                ProgressView(value: min(1, max(0, sent)))
                    .tint(Palette.accent)
                    .animation(.easeOut(duration: 0.2), value: sent)
                    .accessibilityLabel("Sent")
            }
        }
        .padding(.horizontal, Spacing.l)
        .padding(.vertical, Spacing.m)
        .panelCard()
    }
}
