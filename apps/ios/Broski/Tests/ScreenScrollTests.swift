import CoreGraphics
import Testing

@testable import Broski

/// Two fingers' movement turned into the Mac's scroll steps.
struct ScreenScrollTests {
    @Test
    func movementShorterThanAStepWaitsForMore() {
        var steps = ScrollSteps()
        #expect(steps.steps(for: CGSize(width: 0, height: 7)) == (0, 0))
        #expect(steps.steps(for: CGSize(width: 0, height: 7)) == (0, 1))
    }

    @Test
    func eachWayKeepsItsOwnRemainderAndSign() {
        var steps = ScrollSteps()
        let first = steps.steps(for: CGSize(width: -30, height: 25))
        #expect(first.x == -2 && first.y == 2)
        let second = steps.steps(for: CGSize(width: -6, height: -1))
        #expect(second.x == -1 && second.y == 0)
    }

    @Test
    func aLongFlickIsClampedToWhatAStepCanCarry() {
        var steps = ScrollSteps()
        #expect(steps.steps(for: CGSize(width: 0, height: 10_000)).y == Int8.max)
    }
}
