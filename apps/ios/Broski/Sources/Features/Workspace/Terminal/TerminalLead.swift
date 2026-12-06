import Foundation

/// Who sets a terminal's size (plan §6.3), which also says what the emulator's bytes are: typing
/// while the phone leads, the emulator's replies while it watches. The phone takes the size when
/// the person reaches for the terminal and loses it when the host says another screen leads, but
/// only once the host has said the phone led: sizes still on their way from before the take do
/// not count.
nonisolated struct TerminalLead: Equatable {
    private(set) var phoneLeads: Bool
    /// The grid the host last said the terminal is at.
    private(set) var hostGrid: TerminalHostGrid?
    private var sawLead = false

    init(phoneLeads: Bool) {
        self.phoneLeads = phoneLeads
    }

    /// True when this takes the size now.
    mutating func take() -> Bool {
        guard !phoneLeads else { return false }
        phoneLeads = true
        sawLead = false
        return true
    }

    /// True when this hands the size back now.
    mutating func giveBack() -> Bool {
        guard phoneLeads else { return false }
        phoneLeads = false
        return true
    }

    /// A size the host reports; true when it says the size went back to another screen.
    mutating func hostSized(_ grid: TerminalHostGrid, leads: Bool) -> Bool {
        hostGrid = grid
        if leads {
            sawLead = true
            return false
        }
        guard phoneLeads, sawLead else { return false }
        phoneLeads = false
        return true
    }

    /// The host's grid to draw at, fitted, while a terminal that opens passive is watched.
    func fittedGrid(opensPassive: Bool) -> TerminalHostGrid? {
        opensPassive && !phoneLeads ? hostGrid : nil
    }
}
