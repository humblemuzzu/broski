import SwiftUI

/// A horizontal scroll view whose edges fade out while there is more to scroll to that way, so a
/// cut row reads as scrolling and not as the end of the row.
struct FadingHorizontalScroll<Content: View>: View {
    @ViewBuilder let content: Content
    @State private var more = Edges()

    private struct Edges: Equatable {
        var leading = false
        var trailing = false
    }

    private static var fade: CGFloat { 20 }

    var body: some View {
        ScrollView(.horizontal) { content }
            .scrollIndicators(.hidden)
            .scrollBounceBehavior(.basedOnSize)
            .onScrollGeometryChange(for: Edges.self) { geometry in
                Edges(
                    leading: geometry.contentOffset.x > geometry.contentInsets.leading + 1,
                    trailing: geometry.contentOffset.x + geometry.containerSize.width < geometry.contentSize.width - 1)
            } action: { _, edges in
                withAnimation(.easeOut(duration: 0.15)) { more = edges }
            }
            .mask {
                HStack(spacing: 0) {
                    LinearGradient(colors: [.clear, .black], startPoint: .leading, endPoint: .trailing)
                        .frame(width: Self.fade)
                        .opacity(more.leading ? 1 : 0)
                        .background(Color.black.opacity(more.leading ? 0 : 1))
                    Rectangle()
                    LinearGradient(colors: [.black, .clear], startPoint: .leading, endPoint: .trailing)
                        .frame(width: Self.fade)
                        .opacity(more.trailing ? 1 : 0)
                        .background(Color.black.opacity(more.trailing ? 0 : 1))
                }
            }
    }
}
