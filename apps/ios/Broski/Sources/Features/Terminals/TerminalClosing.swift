import BroskiCore
import SwiftUI

extension View {
    /// Swipe or long-press to close a terminal: at once with Undo where its provider keeps a
    /// closed terminal a while, after a confirm where closing ends its program for good.
    func terminalCloseActions(_ terminal: MuxTerminal, in terminals: MachineTerminals, confirming: Binding<MuxTerminal?>) -> some View {
        let close = {
            if terminals.caps(ofTerminal: terminal.id)?.undoClose == true {
                Task { await terminals.close(terminal) }
            } else {
                confirming.wrappedValue = terminal
            }
        }
        return swipeActions {
            Button("Close", systemImage: "xmark", role: .destructive, action: close)
                .tint(Palette.failed)
        }
        .contextMenu {
            Button("Close Terminal", systemImage: "xmark", role: .destructive, action: close)
        }
    }

    /// The confirm and the Undo of a screen whose rows close terminals.
    func terminalClosing(_ terminals: MachineTerminals, confirming: Binding<MuxTerminal?>) -> some View {
        modifier(TerminalClosing(terminals: terminals, confirming: confirming))
    }
}

private struct TerminalClosing: ViewModifier {
    let terminals: MachineTerminals
    @Binding var confirming: MuxTerminal?
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    func body(content: Content) -> some View {
        content
            .confirmationDialog(
                "Close this terminal?", isPresented: Binding { confirming != nil } set: { if !$0 { confirming = nil } },
                titleVisibility: .visible, presenting: confirming
            ) { terminal in
                Button("Close Terminal", role: .destructive) { Task { await terminals.close(terminal) } }
            } message: { _ in
                Text("Its program ends on your Mac.")
            }
            .overlay(alignment: .bottom) {
                if let closed = terminals.closed {
                    UndoToast { Task { await terminals.undoClose() } }
                        .padding(.bottom, Spacing.l)
                        .transition(.move(edge: .bottom).combined(with: .opacity))
                        .task(id: closed) {
                            try? await Task.sleep(for: .seconds(max(0, closed.until.timeIntervalSinceNow)))
                            if !Task.isCancelled, terminals.closed == closed { terminals.forgetClosed() }
                        }
                }
            }
            .animation(Motion.snappy(reduceMotion: reduceMotion), value: terminals.closed)
            .haptic(.destructive, trigger: terminals.closed) { $0 == nil && $1 != nil }
    }
}

/// "Terminal closed" with Undo, floating over the list while its provider still keeps it.
private struct UndoToast: View {
    let undo: () -> Void

    var body: some View {
        HStack(spacing: Spacing.l) {
            Text("Terminal closed")
                .font(.subheadline.weight(.medium))
            Button("Undo", action: undo)
                .font(.subheadline.weight(.semibold))
                .accessibilityIdentifier("terminals.undo")
        }
        .padding(.horizontal, Spacing.l)
        .padding(.vertical, Spacing.m)
        .glassEffect(.regular.interactive(), in: .capsule)
        .accessibilityElement(children: .contain)
    }
}
