import Foundation

/// Who sets a terminal's size. A phone opens every terminal leading at its own grid; when the host
/// reports that another screen took the size, the phone claims it back once. If the host refuses
/// that too, the screen draws the host's grid fitted so a provider that cannot give this phone the
/// size still reads correctly.
nonisolated struct TerminalLead: Equatable {
    enum Outcome: Equatable {
        case unchanged
        /// The host had confirmed this phone before, and another screen has just taken the size.
        case reclaim
        /// Another screen leads and the host did not give this phone a claim to make.
        case lost
    }

    private(set) var hostGrid: TerminalHostGrid?
    /// The host confirms this phone sets the size.
    private(set) var phoneLeads = false
    /// The phone was leading once and is claiming the size back now.
    private(set) var reclaiming = false
    private var everLed = false

    init() {}

    /// A fresh attach: the phone asks for the size from its first frame.
    mutating func reset() {
        hostGrid = nil
        phoneLeads = false
        reclaiming = false
        everLed = false
    }

    /// A size the host reports, and whether it says this phone sets it.
    mutating func hostSized(_ grid: TerminalHostGrid, leads: Bool) -> Outcome {
        hostGrid = grid
        if leads {
            phoneLeads = true
            everLed = true
            reclaiming = false
            return .unchanged
        }
        phoneLeads = false
        if everLed, !reclaiming {
            reclaiming = true
            return .reclaim
        }
        everLed = false
        reclaiming = false
        return .lost
    }

    /// The host refused the phone's claim, or the claim could not be sent: watch at its grid.
    mutating func reclaimRefused() {
        everLed = false
        reclaiming = false
    }

    /// The host's grid to draw at, fitted, while another screen leads and this phone cannot.
    var fittedGrid: TerminalHostGrid? {
        !phoneLeads && !reclaiming ? hostGrid : nil
    }
}
