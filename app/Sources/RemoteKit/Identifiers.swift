import CryptoKit
import Foundation

/// A pairing's id at the relay: 16 random bytes the relay chose, as base64url (iphone.md 3.1).
public struct PairingID: Hashable, Sendable, CustomStringConvertible {
	public let text: String

	public init?(_ text: String) {
		guard Base64URL.decode(text, count: 16) != nil else { return nil }
		self.text = text
	}

	public static func random() -> PairingID { PairingID(Base64URL.encode(Bytes.random(16)))! }

	public var description: String { text }
}

/// A device's id: "dev_" and 16 random bytes as base64url; also its slot at the relay (iphone.md 3.2).
public struct DeviceID: Hashable, Sendable, CustomStringConvertible {
	public let text: String

	public init?(_ text: String) {
		guard text.hasPrefix("dev_"), text.utf8.count == 26, Base64URL.decode(String(text.dropFirst(4)), count: 16) != nil else { return nil }
		self.text = text
	}

	public static func random() -> DeviceID { DeviceID("dev_" + Base64URL.encode(Bytes.random(16)))! }

	public var description: String { text }
}

/// A sealed item's id, which is also the nonce of the request it carries: 16 random bytes as base64url (iphone.md 4.3).
public struct ItemID: Hashable, Sendable, CustomStringConvertible {
	public let text: String

	public init?(_ text: String) {
		guard Base64URL.decode(text, count: 16) != nil else { return nil }
		self.text = text
	}

	public static func random() -> ItemID { ItemID(Base64URL.encode(Bytes.random(16)))! }

	public var description: String { text }
}

/// A device session's id, as the engine gives it at `remote.attach` (iphone.md 4.1): 1 to 64 letters, digits, `_` and `-`.
public struct SessionID: Hashable, Sendable, CustomStringConvertible {
	public let text: String

	public init?(_ text: String) {
		guard (1...64).contains(text.utf8.count), text.utf8.allSatisfy(Self.allowed) else { return nil }
		self.text = text
	}

	static func allowed(_ byte: UInt8) -> Bool {
		switch byte {
		case UInt8(ascii: "a")...UInt8(ascii: "z"), UInt8(ascii: "A")...UInt8(ascii: "Z"), UInt8(ascii: "0")...UInt8(ascii: "9"),
			UInt8(ascii: "_"), UInt8(ascii: "-"):
			true
		default: false
		}
	}

	public var description: String { text }
}

/// The public keys of iphone.md 3.2, as they are written in the pairing payload, the `pair` line and the engine's record.
public enum PublicKeys {
	/// A P-256 public key written as SPKI DER in base64url (the identity, record, device and presence keys). Only the one
	/// encoding CryptoKit writes for it is taken, so that each key has one text.
	public static func signingKey(fromBase64URL text: String) -> P256.Signing.PublicKey? {
		guard text.utf8.count <= 200, let der = Base64URL.decode(text), let key = try? P256.Signing.PublicKey(derRepresentation: der) else { return nil }
		guard Bytes.constantTimeEqual(key.derRepresentation, der) else { return nil }
		return key
	}

	public static func agreementKey(fromBase64URL text: String) -> P256.KeyAgreement.PublicKey? {
		guard text.utf8.count <= 200, let der = Base64URL.decode(text), let key = try? P256.KeyAgreement.PublicKey(derRepresentation: der) else { return nil }
		guard Bytes.constantTimeEqual(key.derRepresentation, der) else { return nil }
		return key
	}

	/// A Curve25519 public key (a channel key) as its 32 raw bytes in base64url.
	public static func channelKey(fromBase64URL text: String) -> Curve25519.KeyAgreement.PublicKey? {
		guard let raw = Base64URL.decode(text, count: 32) else { return nil }
		return try? Curve25519.KeyAgreement.PublicKey(rawRepresentation: raw)
	}

	public static func text(_ key: P256.Signing.PublicKey) -> String { Base64URL.encode(key.derRepresentation) }
	public static func text(_ key: P256.KeyAgreement.PublicKey) -> String { Base64URL.encode(key.derRepresentation) }
	public static func text(_ key: Curve25519.KeyAgreement.PublicKey) -> String { Base64URL.encode(key.rawRepresentation) }
}

/// Texts the person is shown: a Mac's name, a device's name, model and system. They may hold no control character and
/// none of the invisible, line-breaking or direction-changing formatting characters (U+061C, U+200B to U+200F, U+2028,
/// U+2029, U+202A to U+202E, U+2060 to U+2064, U+2066 to U+2069, U+FEFF), with which one name could pass for another,
/// as when the Mac offers to replace a device by its name. The engine strips the same from a name (`NOT_SHOWN`).
public enum ShownText {
	public static func isShowable(_ text: String) -> Bool {
		!text.unicodeScalars.contains { scalar in
			switch scalar.value {
			case 0x061C, 0x200B...0x200F, 0x2028, 0x2029, 0x202A...0x202E, 0x2060...0x2064, 0x2066...0x2069, 0xFEFF: true
			default: scalar.properties.generalCategory == .control
			}
		}
	}

	/// The other side's words as pi² shows them in a frame of its own, on one line (the Mac's after "Your Mac said:", #1254
	/// item 97), or nil when they may not be shown: when they hold anything `isShowable` refuses but U+200C and U+200D,
	/// every character that breaks a line or turns its direction among them. Otherwise nothing in them draws as a gap that
	/// could make their tail read as a paragraph of pi²'s own, nor carries a run of invisible formatting characters:
	/// - every code point with no character assigned (Cn, the noncharacters among them), every private-use one (Co, which
	///   no font of the other side's need draw as the sender meant, and Apple's own of which draw nothing) and U+FFFC
	///   OBJECT REPLACEMENT CHARACTER are taken out: which of them draws as a blank gap depends on the fonts a system has
	///   (U+0E00 drew 3.3 pt of nothing on iOS 27.2, #1297's read), so none is kept. Swift's Unicode tables may be older
	///   than the engine's (Node's): a character assigned since is taken out here and kept there, so the phone drops what
	///   it may not be able to draw, and of these never shows more than the engine would. The shared vectors use only
	///   code points unassigned in Unicode 18.0, and so in every version before it;
	/// - every blank (`isBlank`: a space separator of any kind, U+2800 BRAILLE PATTERN BLANK, U+303F, U+13441, U+13442,
	///   U+1D159) is an ordinary space, a run of them one space, and none is left at either end;
	/// - every other format character and default-ignorable code point is taken out (U+00AD, U+180E, the Hangul fillers,
	///   U+17B4 and U+17B5, U+034F, the tag characters …), but for what real writing needs, one at a time (#1254 item 52):
	///   a variation selector right after a character it applies to, by the engine's rule for an approval's card
	///   (`readsOtherwise` in engine/src/devices.ts, #1254 item 134; `selectorApplies`); the tag characters of England's,
	///   Scotland's and Wales's flags; and a zero-width non-joiner or joiner between two letters outside ASCII (the
	///   first's combining marks skipped, a virama among them: Persian, Sorani, the Brahmic scripts), or a joiner between
	///   two emoji (the first's selector or skin tone skipped), or right after a virama, whatever follows (Malayalam's
	///   older chillu, a word's last letter), at most `keptJoiners` in all, as the engine counts non-joiners in a card
	///   (`INVISIBLE_NON_JOINERS`). In ASCII none is kept: there it could split a key or a word with nothing to show;
	/// - at most `keptMarks` combining marks are kept on one character, so that a stack of them cannot draw over the lines
	///   around it (#1254 item 133); those after them are taken out, and an invisible character taken out or kept between
	///   them does not start the count again.
	/// The engine's one-line cleaner (`unhidden`, `blanksCollapsed` and `marksBounded` in engine/src/devices.ts) takes out
	/// the same code points, turns the same blanks into one space and keeps as many marks;
	/// app/Sources/pi2-remote-check/vectors/shown-words.json holds both to the same cases, and this side's selectors to
	/// the engine's rule.
	public static func words(_ text: String) -> String? {
		let scalars = Array(text.unicodeScalars)
		var shown = String.UnicodeScalarView()
		var gap = false
		var joiners = 0
		var approximated = 0
		var marks = 0
		var at = 0
		while at < scalars.count {
			let scalar = scalars[at]
			let previous = at > 0 ? scalars[at - 1] : nil
			let next = at + 1 < scalars.count ? scalars[at + 1] : nil
			at += 1
			let joiner = scalar.value == 0x200C || scalar.value == 0x200D
			if !joiner && !isShowable(String(scalar)) { return nil }
			if unassigned(scalar) { continue }
			if isBlank(scalar) {
				gap = !shown.isEmpty
				continue
			}
			if scalar.value == 0x1F3F4, let flag = flags.first(where: { scalars[at...].starts(with: $0) }) {
				if gap { shown.append(" ") }
				gap = false
				marks = 0
				shown.append(scalar)
				shown.append(contentsOf: flag)
				at += flag.count
				continue
			}
			if invisible(scalar) {
				// What is kept touches what is shown before it: never after a gap, which is a space in the end.
				let before = gap ? nil : shown.last
				let kept: Bool
				if joiner {
					let letters = letter(beforeMarks(shown, gap: gap)) && letter(next)
					let pictures = scalar.value == 0x200D && emoji(beforeEmojiParts(shown, gap: gap)) && emoji(next)
					let virama = before?.properties.canonicalCombiningClass == .virama
					kept = (letters || pictures || virama) && joiners < keptJoiners
					if kept { joiners += 1 }
				} else if selector(scalar), let before, before == previous {
					// Right after what it follows, as the engine judges it: nothing taken out between.
					let counted = !(0xFE0E...0xFE0F).contains(scalar.value)
					kept = selectorApplies(scalar, after: before, next: next) && (!counted || approximated < approximatedSelectors)
					if kept && counted { approximated += 1 }
				} else {
					kept = false
				}
				if kept { shown.append(scalar) }
				continue
			}
			if gap {
				shown.append(" ")
				marks = 0
			}
			gap = false
			if mark(scalar) {
				if marks >= keptMarks { continue }
				marks += 1
			} else {
				marks = 0
			}
			shown.append(scalar)
		}
		return String(shown)
	}

	/// The most zero-width joiners and non-joiners `words` keeps in one text: the engine's `INVISIBLE_NON_JOINERS`.
	public static let keptJoiners = 32

	/// The most combining marks `words` keeps on one character: the engine's `MARKS_ON_ONE`, four, as a letter carries
	/// (the most the engine skips to find the letter beside a non-joiner, and `beforeMarks` here).
	public static let keptMarks = 4

	/// The most selectors `words` keeps in one text where they are taken by approximation (VS1 to VS14, VS17 to VS256):
	/// the engine's `APPROXIMATED_SELECTORS` for a card.
	public static let approximatedSelectors = 4

	/// Whether `selector` applies right after `before`, by the engine's rule (`readsOtherwise`, #1116, #1254 item 134):
	/// - VS15 or VS16 after an emoji character, a digit, `#` or `*` only as a keycap's base, before U+20E3;
	/// - VS1 to VS14 after a character Unicode's StandardizedVariants.txt has sequences for, taken by kind as the engine
	///   takes it (`STANDARDIZED_BASE`): a CJK unified ideograph or stroke, a character of the Myanmar, Phags-pa,
	///   Egyptian hieroglyph or Manichaean scripts (their ranges in Unicode 18.0's Scripts.txt), or a mathematical symbol
	///   outside ASCII;
	/// - VS17 to VS256 after a CJK unified ideograph (the Ideographic Variation Database).
	/// vectors/shown-words.json lists every base of each kind, as the engine has them, and both sides check every code
	/// point against it.
	static func selectorApplies(_ selector: Unicode.Scalar, after before: Unicode.Scalar, next: Unicode.Scalar?) -> Bool {
		if invisible(before) { return false }
		switch selector.value {
		case 0xFE0E, 0xFE0F: return before.properties.isEmoji && (!before.isASCII || next?.value == 0x20E3)
		case 0xFE00...0xFE0D: return standardizedBase(before)
		default: return before.properties.isUnifiedIdeograph
		}
	}

	/// The engine's `STANDARDIZED_BASE`: a CJK unified ideograph or stroke, Myanmar, Phags-pa, Egyptian hieroglyphs,
	/// Manichaean, or a mathematical symbol outside ASCII. Swift has no scripts, so theirs are ranges, from Scripts.txt
	/// of Unicode 18.0 (a code point there that Swift's tables leave unassigned is taken out before it is a base).
	static func standardizedBase(_ scalar: Unicode.Scalar) -> Bool {
		if scalar.properties.isUnifiedIdeograph { return true }
		if !scalar.isASCII && scalar.properties.generalCategory == .mathSymbol { return true }
		switch scalar.value {
		case 0x1000...0x109F, 0xA9E0...0xA9FE, 0xAA60...0xAA7F, 0x116D0...0x116E3: return true // Myanmar
		case 0xA840...0xA877: return true // Phags-pa
		case 0x13000...0x13455, 0x13460...0x143FA: return true // Egyptian hieroglyphs
		case 0x10AC0...0x10AE6, 0x10AEB...0x10AF6: return true // Manichaean
		case 0x31C0...0x31EF: return true // CJK strokes
		default: return false
		}
	}

	static func mark(_ scalar: Unicode.Scalar) -> Bool {
		switch scalar.properties.generalCategory {
		case .nonspacingMark, .spacingMark, .enclosingMark: true
		default: false
		}
	}

	/// What draws as a blank: a space separator (Zs: U+0020, U+00A0, U+1680, U+2000 to U+200A, U+202F, U+205F, U+3000),
	/// and the characters Unicode's data names as blanks that are not (UnicodeData.txt of Unicode 18.0): U+2800 BRAILLE
	/// PATTERN BLANK, U+303F IDEOGRAPHIC HALF FILL SPACE, U+13441 and U+13442 EGYPTIAN HIEROGLYPH FULL and HALF BLANK, and
	/// U+1D159 MUSICAL SYMBOL NULL NOTEHEAD. The Hangul fillers, U+180E, U+17B4 and U+17B5 are default-ignorable, and
	/// taken out with the other invisible characters.
	public static func isBlank(_ scalar: Unicode.Scalar) -> Bool {
		switch scalar.value {
		case 0x2800, 0x303F, 0x13441, 0x13442, 0x1D159: true
		default: scalar.properties.generalCategory == .spaceSeparator
		}
	}

	/// England's, Scotland's and Wales's flags after their black flag: the tag letters of their names, and the cancel tag.
	static let flags: [[Unicode.Scalar]] = ["gbeng", "gbsct", "gbwls"].map { name in
		name.unicodeScalars.map { Unicode.Scalar($0.value + 0xE0000)! } + [Unicode.Scalar(0xE007F)!]
	}

	/// A code point `words` takes out whatever is beside it: unassigned (Cn), private use (Co), or U+FFFC.
	static func unassigned(_ scalar: Unicode.Scalar) -> Bool {
		switch scalar.properties.generalCategory {
		case .unassigned, .privateUse: true
		default: scalar.value == 0xFFFC
		}
	}

	static func invisible(_ scalar: Unicode.Scalar) -> Bool {
		scalar.properties.generalCategory == .format || scalar.properties.isDefaultIgnorableCodePoint
	}

	static func selector(_ scalar: Unicode.Scalar) -> Bool {
		(0xFE00...0xFE0F).contains(scalar.value) || (0xE0100...0xE01EF).contains(scalar.value)
	}

	/// A letter outside ASCII: in ASCII, a joiner could split a key or a word with nothing to show for it.
	static func letter(_ scalar: Unicode.Scalar?) -> Bool {
		guard let scalar, !scalar.isASCII, !invisible(scalar) else { return false }
		switch scalar.properties.generalCategory {
		case .uppercaseLetter, .lowercaseLetter, .titlecaseLetter, .modifierLetter, .otherLetter: return true
		default: return false
		}
	}

	static func emoji(_ scalar: Unicode.Scalar?) -> Bool {
		guard let scalar else { return false }
		return !scalar.isASCII && scalar.properties.isEmoji && !invisible(scalar)
	}

	/// The last of `shown` before the combining marks at its end (`keptMarks` at most, as a letter carries; a virama among
	/// them).
	static func beforeMarks(_ shown: String.UnicodeScalarView, gap: Bool) -> Unicode.Scalar? {
		guard !gap else { return nil }
		var index = shown.endIndex
		for _ in 0..<5 {
			guard index > shown.startIndex else { return nil }
			index = shown.index(before: index)
			switch shown[index].properties.generalCategory {
			case .nonspacingMark, .spacingMark, .enclosingMark: continue
			default: return shown[index]
			}
		}
		return nil
	}

	/// The last of `shown` before an emoji's presentation selector (U+FE0F) or skin tone at its end.
	static func beforeEmojiParts(_ shown: String.UnicodeScalarView, gap: Bool) -> Unicode.Scalar? {
		guard !gap else { return nil }
		var index = shown.endIndex
		for _ in 0..<3 {
			guard index > shown.startIndex else { return nil }
			index = shown.index(before: index)
			let scalar = shown[index]
			if scalar.value == 0xFE0F || scalar.properties.isEmojiModifier { continue }
			return scalar
		}
		return nil
	}
}
