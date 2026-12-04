import Foundation
import Testing

@testable import Broski

/// The terminal's stored settings: what a fresh phone gets, what survives a round trip, and what
/// an older or damaged store turns into.
struct TerminalSettingsTests {
    @Test
    func aFreshBarCarriesThePrimaryKeysTheFirstCharactersAndPaste() {
        let items = KeyBarLayout.decode("").items
        #expect(items.prefix(4) == [.key(.escape), .key(.control), .key(.option), .key(.tab)])
        #expect(items.contains(.character("~")) && items.contains(.character("|")))
        #expect(items.contains(.key(.paste)))
        #expect(!items.contains(.key(.up)))
    }

    @Test
    func aLayoutComesBackAsItWasSaved() {
        var layout = KeyBarLayout.standard
        layout.order = [.arrows, .primary, .groups, .navigation, .editing]
        layout.set(.up, shown: true)
        layout.set(.escape, shown: false)
        layout.expandsCharacters = false
        layout.set(character: "{", shown: true)

        let decoded = KeyBarLayout.decode(layout.encoded)

        #expect(decoded == layout)
        #expect(decoded.items.first == .key(.up))
        #expect(!decoded.items.contains(.key(.escape)))
        #expect(decoded.items.contains(.key(.characters)))
    }

    @Test
    func aStoredLayoutMissingASectionGetsItAtTheEnd() {
        let older = #"{"order":["editing","primary"],"hidden":[],"expandsCharacters":true,"characters":["/","~"]}"#
        let decoded = KeyBarLayout.decode(older)
        #expect(decoded.order.prefix(2) == [.editing, .primary])
        #expect(Set(decoded.order) == Set(KeyBarSection.allCases))
        #expect(decoded.characters == ["~", "/"])
    }

    @Test
    func aDamagedLayoutFallsBackToTheStandardOne() {
        #expect(KeyBarLayout.decode("{not json") == .standard)
    }

    @Test
    func charactersKeepTheirOwnOrderWhicheverWayTheyAreTicked() {
        var layout = KeyBarLayout.standard
        layout.set(character: "$", shown: true)
        layout.set(character: "|", shown: false)
        #expect(layout.characters == ["~", "/", "-", "$"])
    }

    @Test
    func storedTimesAreClampedAndUnsetOnesTakeTheStandard() {
        let feel = KeyBarFeel(storedDelay: 9, storedVertical: 0, storedHorizontal: 0.001)
        #expect(feel.repeatDelay == KeyBarFeel.delayRange.upperBound)
        #expect(feel.verticalInterval == KeyBarFeel.standardVertical)
        #expect(feel.horizontalInterval == KeyBarFeel.intervalRange.lowerBound)
    }

    @Test
    func settingsReadFromAnEmptyStoreAreTheStandardOnes() throws {
        let defaults = try #require(UserDefaults(suiteName: "terminal-settings-\(UUID().uuidString)"))
        let settings = TerminalSettings.current(defaults)
        #expect(settings == TerminalSettings())
        defaults.set(40.0, forKey: TerminalPreference.fontSize)
        defaults.set("bogus", forKey: TerminalPreference.theme)
        let read = TerminalSettings.current(defaults)
        #expect(read.fontSize == TerminalSettings.fontSizeRange.upperBound)
        #expect(read.theme == .broski)
    }
}
