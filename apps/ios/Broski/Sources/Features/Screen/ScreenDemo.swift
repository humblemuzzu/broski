#if DEBUG
    import UIKit

    /// A drawn stand-in for a Mac's desktop, so the screen's controls can be looked at in a simulator
    /// whose Mac offers no Screen Sharing: launch with `-screen-demo`. Debug builds only.
    enum ScreenDemo {
        static var isOn: Bool { ProcessInfo.processInfo.arguments.contains("-screen-demo") }

        static func desktop() -> CGImage? {
            let size = CGSize(width: 1512, height: 982)
            let format = UIGraphicsImageRendererFormat()
            format.scale = 1
            let image = UIGraphicsImageRenderer(size: size, format: format).image { context in
                let cg = context.cgContext
                let wallpaper = CGGradient(
                    colorsSpace: CGColorSpaceCreateDeviceRGB(),
                    colors: [UIColor(white: 0.22, alpha: 1).cgColor, UIColor(red: 0.10, green: 0.13, blue: 0.18, alpha: 1).cgColor] as CFArray,
                    locations: [0, 1])!
                cg.drawLinearGradient(wallpaper, start: .zero, end: CGPoint(x: size.width, y: size.height), options: [])
                UIColor(white: 0, alpha: 0.35).setFill()
                cg.fill(CGRect(x: 0, y: 0, width: size.width, height: 30))
                text("  Finder     File     Edit     View     Go     Window     Help", at: CGPoint(x: 12, y: 7), size: 15, weight: .medium)
                text("Fri 9:41", at: CGPoint(x: size.width - 90, y: 7), size: 15, weight: .medium)
                window(CGRect(x: 120, y: 110, width: 760, height: 470), title: "Terminal", dark: true)
                for (index, line) in ["sam@studio ~/broski % git status", "On branch main", "nothing to commit, working tree clean", "sam@studio ~/broski % "].enumerated() {
                    text(line, at: CGPoint(x: 145, y: 170 + CGFloat(index) * 26), size: 17, weight: .regular, mono: true)
                }
                window(CGRect(x: 640, y: 300, width: 700, height: 440), title: "Projects", dark: false)
                UIColor(white: 1, alpha: 0.18).setFill()
                UIBezierPath(roundedRect: CGRect(x: 456, y: 900, width: 600, height: 70), cornerRadius: 22).fill()
                for index in 0..<8 {
                    UIColor(white: 0.85 - CGFloat(index) * 0.06, alpha: 1).setFill()
                    UIBezierPath(roundedRect: CGRect(x: 474 + CGFloat(index) * 72, y: 911, width: 52, height: 52), cornerRadius: 12).fill()
                }
            }
            return image.cgImage
        }

        private static func window(_ frame: CGRect, title: String, dark: Bool) {
            (dark ? UIColor(white: 0.12, alpha: 1) : UIColor(white: 0.96, alpha: 1)).setFill()
            UIBezierPath(roundedRect: frame, cornerRadius: 14).fill()
            for (index, color) in [UIColor.systemRed, .systemYellow, .systemGreen].enumerated() {
                color.setFill()
                UIBezierPath(ovalIn: CGRect(x: frame.minX + 18 + CGFloat(index) * 22, y: frame.minY + 16, width: 13, height: 13)).fill()
            }
            text(title, at: CGPoint(x: frame.midX - 40, y: frame.minY + 13), size: 15, weight: .semibold, color: dark ? .white : .black)
        }

        private static func text(_ string: String, at point: CGPoint, size: CGFloat, weight: UIFont.Weight, mono: Bool = false, color: UIColor = .white) {
            let font = mono ? UIFont.monospacedSystemFont(ofSize: size, weight: weight) : UIFont.systemFont(ofSize: size, weight: weight)
            (string as NSString).draw(at: point, withAttributes: [.font: font, .foregroundColor: color])
        }
    }
#endif
