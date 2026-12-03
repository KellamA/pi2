import UIKit

/// Drawn locally for both the demo and the debug sample; no files or network to show a sign-in idea.
@MainActor
enum SignInMockup {
    static func draw(item: Int, version: Int, scale: CGFloat = 1) -> UIImage {
        let size = CGSize(width: item == 1 ? 1280 : 1440, height: 900)
        let format = UIGraphicsImageRendererFormat()
        format.scale = scale
        format.opaque = true
        let hue: CGFloat = [0.62, 0.08, 0.36][item]
        return UIGraphicsImageRenderer(size: size, format: format).image { context in
            UIColor(hue: hue, saturation: item == 2 ? 0.06 : 0.25, brightness: 0.96, alpha: 1).setFill()
            context.fill(CGRect(origin: .zero, size: size))
            let ink = UIColor(white: 0.18, alpha: 1)
            let accent = UIColor(hue: hue, saturation: 0.72, brightness: 0.58, alpha: 1)
            let width: CGFloat = item == 2 ? 680 : 520
            let card = CGRect(x: item == 1 ? 650 : (size.width - width) / 2, y: 140, width: width, height: 620)
            func text(_ words: String, at x: CGFloat, _ y: CGFloat, size: CGFloat, weight: UIFont.Weight, color: UIColor) {
                (words as NSString).draw(at: CGPoint(x: x, y: y), withAttributes: [
                    .font: UIFont.systemFont(ofSize: size, weight: weight), .foregroundColor: color,
                ])
            }
            if item == 1 {
                text("Make room", at: 100, 310, size: 72, weight: .bold, color: ink)
                text("for good work.", at: 100, 390, size: 72, weight: .bold, color: ink)
            }
            if item != 2 {
                UIColor.white.setFill()
                UIBezierPath(roundedRect: card, cornerRadius: 24).fill()
            }
            let x = card.minX + 48
            let fieldWidth = card.width - 96
            text("Sign in", at: x, card.minY + 46, size: item == 2 ? 76 : 56, weight: .bold, color: ink)
            for (row, name) in ["Email", "Password"].enumerated() {
                let y = card.minY + 180 + CGFloat(row) * 112
                UIColor(white: item == 2 ? 1 : 0.94, alpha: 1).setFill()
                UIBezierPath(roundedRect: CGRect(x: x, y: y, width: fieldWidth, height: 76), cornerRadius: 12).fill()
                text(name, at: x + 22, y + 19, size: 28, weight: .medium, color: ink)
            }
            let button: CGFloat = version >= 2 ? 112 : 68
            let y = card.maxY - 48 - button
            accent.setFill()
            UIBezierPath(roundedRect: CGRect(x: x, y: y, width: fieldWidth, height: button), cornerRadius: button / 2).fill()
            text("Continue", at: x + 28, y + (button - 39) / 2, size: 32, weight: .semibold, color: .white)
            text("\(["A", "B", "C"][item]) · version \(version)", at: 40, size.height - 80, size: 34, weight: .semibold, color: ink)
        }
    }
}
