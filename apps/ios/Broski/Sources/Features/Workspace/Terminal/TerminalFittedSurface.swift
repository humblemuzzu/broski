import GhosttyTerminal
import SwiftUI
import os

/// The emulator, laid out to the screen while this phone sets the size, or, while the Mac does, at
/// the Mac's grid and scaled down to fit (a layer scale: the program never reflows). The surface's
/// grid follows its frame and its font size is part of what it is, so the host's grid is reached by
/// sizing the frame in cells, then checked against what the surface measured and nudged.
struct TerminalFittedSurface: View {
    let state: TerminalViewState
    /// The Mac's grid while it sets the size.
    let hostGrid: TerminalHostGrid?
    @Environment(\.displayScale) private var displayScale
    @State private var metrics: TerminalGridMetrics?
    @State private var available: CGSize = .zero
    @State private var correction: CGSize = .zero
    @State private var nudges = 0

    var body: some View {
        let frame = hostFrame
        let fit = frame.map { min(1, available.width / $0.width, available.height / $0.height) } ?? 1
        TerminalSurfaceView(context: state)
            .frame(width: frame?.width, height: frame?.height)
            .scaleEffect(fit, anchor: .topLeading)
            .frame(width: frame.map { $0.width * fit }, height: frame.map { $0.height * fit }, alignment: .topLeading)
            .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .top)
            .onGeometryChange(for: CGSize.self) { $0.size } action: { available = $0 }
            .onReceive(state.$surfaceSize) { metrics = $0 }
            .onChange(of: metrics) { nudge() }
            .onChange(of: hostGrid) { nudges = 0 }
    }

    private var hostFrame: CGSize? {
        guard let hostGrid, let metrics, available != .zero else { return nil }
        return TerminalHostFrame(grid: hostGrid, metrics: metrics, scale: displayScale).size + correction
    }

    /// After a layout at the host's grid (metrics of this very frame, not one on its way out), a
    /// surface a cell short or over gets its frame moved by that many cells, a few times at most per
    /// grid: the frame is computed from Ghostty's padding rules, which a new release may change.
    private func nudge() {
        guard let hostGrid, let metrics, let frame = hostFrame, nudges < 3,
              abs(CGFloat(metrics.widthPixels) - frame.width * displayScale) <= 1,
              abs(CGFloat(metrics.heightPixels) - frame.height * displayScale) <= 1
        else { return }
        let cols = hostGrid.cols - Int(metrics.columns)
        let rows = hostGrid.rows - Int(metrics.rows)
        Logger.core.info(
            "terminal laid out at \(metrics.columns)x\(metrics.rows) for the host's \(hostGrid.cols)x\(hostGrid.rows) (\(metrics.widthPixels)x\(metrics.heightPixels) px, cells \(metrics.cellWidthPixels)x\(metrics.cellHeightPixels))")
        guard cols != 0 || rows != 0 else { return }
        nudges += 1
        correction.width += CGFloat(cols) * CGFloat(metrics.cellWidthPixels) / displayScale
        correction.height += CGFloat(rows) * CGFloat(metrics.cellHeightPixels) / displayScale
    }
}

/// The frame, in points, at which the surface lays out exactly a host's grid: the cells, the
/// emulator's padding on both sides, and half a cell the grid's floor never counts, which absorbs
/// the rounding of points to pixels.
nonisolated struct TerminalHostFrame: Equatable {
    let size: CGSize

    init(grid: TerminalHostGrid, metrics: TerminalGridMetrics, scale: CGFloat) {
        let cell = CGSize(width: CGFloat(metrics.cellWidthPixels), height: CGFloat(metrics.cellHeightPixels))
        let padding = Self.padding(scale: scale)
        size = CGSize(
            width: (CGFloat(grid.cols) * cell.width + cell.width / 2 + padding.width * 2) / scale,
            height: (CGFloat(grid.rows) * cell.height + cell.height / 2 + padding.height * 2) / scale)
    }

    /// `TerminalSettings.padding` in the surface's pixels. Ghostty reads padding in points at its
    /// default DPI, which is 96 everywhere but macOS (72), so on iOS a point of padding is 4/3 of
    /// a screen point.
    static func padding(scale: CGFloat) -> CGSize {
        let points = TerminalSettings.padding
        let pixels = scale * 96 / 72
        return CGSize(width: (points.width * pixels).rounded(.down), height: (points.height * pixels).rounded(.down))
    }
}

private func + (lhs: CGSize, rhs: CGSize) -> CGSize {
    CGSize(width: lhs.width + rhs.width, height: lhs.height + rhs.height)
}
