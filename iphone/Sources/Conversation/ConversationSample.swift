#if DEBUG
import PiModels
import UIKit

/// A debug build's way to picture the states of the conversation's screen that the recorded session never reaches
/// (docs/iphone-app.md, "Drawing a screen and picturing it"), chosen with `PI2_CONVERSATION_SAMPLE` in the environment
/// (`SIMCTL_CHILD_PI2_CONVERSATION_SAMPLE` with `xcrun simctl launch`). None of it is compiled into a release build.
///
/// - `busy`, `failed`, `stopped`, `archived`, `waiting`: what is drawn around the transcript is a sample, and says so
///   in a line of its own, over the real page. Nothing is answered: the samples are only drawn.
/// - `photos`: opens the photo picker, as Attach › Photo Library does. `pictures`: puts two drawn pictures through
///   the same preparation a photo goes through, into the strip above the field.
/// - `send:<text>`: sends `<text>` through the session at launch, as Send does, so that a picture shows what the
///   engine (or the recording, which refuses it) answered.
/// - `presented`: a presentation of three sign-in screens in two versions, the second with a question waiting, after
///   the conversation's own entries (#1213): its records, its pictures, drawn here and checked as the Mac's answer is,
///   and its question in the list the answer card is opened from. Everything else (the page, the bridge's checks, the
///   queue, the answer card) is the screen's own; the card's answer goes to the engine, which the recording refuses.
enum ConversationSample {
    case busy
    case failed
    case stopped
    case archived
    case waiting
    case photos
    case pictures
    case presented
    case send(String)

    static let current: ConversationSample? = ProcessInfo.processInfo.environment["PI2_CONVERSATION_SAMPLE"].flatMap(named)

    static func named(_ text: String) -> ConversationSample? {
        if text.hasPrefix("send:") { return .send(String(text.dropFirst(5))) }
        return switch text {
        case "busy": .busy
        case "failed": .failed
        case "stopped": .stopped
        case "archived": .archived
        case "waiting": .waiting
        case "photos": .photos
        case "pictures": .pictures
        case "presented": .presented
        default: nil
        }
    }

    /// The status drawn: the engine's, with the sample's state over it.
    func status(over real: ConversationStatus) -> ConversationStatus {
        var status = real
        let note = ConversationStatus.Banner(id: "sample", text: "Debug sample: these lines are not from the engine.", symbol: "hammer", tone: .accent)
        switch self {
        case .busy:
            status.busy = true
            status.arrivalSteered = "\(status.agentName) reads this once the command `npm test` has finished: it cannot be left half done."
            status.arrivalQueued = "\(status.agentName) reads this once it has answered."
            status.chips = [
                .init(id: "a", kind: .sending(macAway: false), label: "Sending", summary: "And check the docs too"),
                .init(id: "b", kind: .sent, label: "Sent", summary: "Use the second branch"),
                .init(id: "c", kind: .queued(submission: 41), label: "After the command `npm test`", summary: "Then open a pull request"),
                .init(id: "d", kind: .queued(submission: 42), label: "Queued until the answer", summary: "What is left after that?"),
            ]
            status.banners = [note]
        case .failed:
            status.busy = false
            status.failure = .init(message: "The model returned an error: overloaded", stopped: false, canContinue: true)
            status.banners = [note]
        case .stopped:
            status.busy = false
            status.failure = .init(message: "Stopped", stopped: true, canContinue: true)
            status.banners = [note]
        case .archived:
            status.archived = .itself
            status.banners = [note]
        case .waiting:
            status.waiting = [
                .init(id: "a", text: "\(status.agentName) needs approval: Run npm --prefix engine test"),
                .init(id: "b", text: "Forge asks for more reach: write to the docs folder"),
            ]
            status.banners = [note]
        case .presented:
            status.banners = [.init(id: "sample", text: "Debug sample: the presentation and its question are drawn by this build, not sent by the Mac.", symbol: "hammer", tone: .accent)]
        case .send, .photos, .pictures:
            break
        }
        return status
    }

    // MARK: A presentation (`presented`)

    private static let presentedNeed = "sample-present"

    private static func presentedItem(_ label: String, _ name: String, _ caption: String, page: Bool = false) -> [String: Any] {
        var item: [String: Any] = ["label": label, "caption": caption, "kind": page ? "page" : "picture", "name": name,
                                   "mimeType": page ? "text/html" : "image/png", "sha256": String(repeating: "a", count: 64),
                                   "bytes": page ? 1_200_000 : 212_000, "files": page ? 7 : 1, "width": page ? 1280 : 1440, "height": 900]
        if page {
            item["snapshot"] = ["state": "drawn", "sha256": String(repeating: "b", count: 64)]
            item["drawn"] = ["loadMs": 412, "blank": false, "console": [], "errors": 0, "blocked": []]
        }
        return item
    }

    private static func presentedVersion(_ version: Int, question: Bool) -> [String: Any] {
        var value: [String: Any] = [
            "version": version, "callId": "sample-present-\(version)", "createdAt": 0, "title": "Sign-in screen, three layouts",
            "items": [
                presentedItem("A", "mockups/signin-a.png", "Today’s form in a card, on a soft wash"),
                presentedItem("B", "mockups/signin-b/index.html", "The product’s promise beside the form", page: true),
                presentedItem("C", "mockups/signin-c.png", "Nothing but the fields, large type"),
            ],
            "question": NSNull(),
            "network": ["allowed": false, "changes": []],
        ]
        if question {
            value["question"] = ["text": "Which one should I build?", "need": presentedNeed, "answer": NSNull(),
                                 "choices": [["id": "c1", "label": "Use A"], ["id": "c2", "label": "Use B"], ["id": "c3", "label": "Use C"]]]
        }
        return value
    }

    private static func decode<T: Decodable>(_ value: Any, as type: T.Type) -> T? {
        (try? JSONSerialization.data(withJSONObject: value)).flatMap { try? JSONDecoder().decode(T.self, from: $0) }
    }

    /// The presentation's record, as the Mac would list it.
    static let presentedRecords: [String: PresentationRecord] = {
        let record = decode(["id": "p2", "versions": [presentedVersion(1, question: false), presentedVersion(2, question: true)]], as: PresentationRecord.self)
        return record.map { [$0.id: $0] } ?? [:]
    }()

    /// The entries that presented it, after the conversation's own (`after`, its last entry's id).
    static func presentedItems(after last: Int) -> [Item] {
        let paths: [[String: Any]] = [["path": "mockups/signin-a.png"], ["path": "mockups/signin-b/index.html"], ["path": "mockups/signin-c.png"]]
        func details(_ version: Int, question: Bool) -> [String: Any] {
            presentedVersion(version, question: question).merging(["presentation": "p2"]) { $1 }
        }
        let id = last + 1
        let entries: [[String: Any]] = [
            ["id": id, "kind": "user", "text": "Show me three ideas for the sign-in screen."],
            ["id": id + 1, "kind": "assistant", "text": "Three ideas: A keeps today’s form, B puts the product’s promise beside it, C is the plainest.",
             "toolCalls": [["callId": "sample-present-1", "name": "present", "arguments": ["title": "Sign-in screen, three layouts", "items": paths]]]],
            ["id": id + 2, "kind": "tool", "callId": "sample-present-1", "name": "present", "isError": false,
             "text": "Presented \"Sign-in screen, three layouts\" as p2, version 1.", "details": details(1, question: false)],
            ["id": id + 3, "kind": "user", "text": "Make the buttons bigger in all three, then I’ll pick."],
            ["id": id + 4, "kind": "assistant", "text": "",
             "toolCalls": [["callId": "sample-present-2", "name": "present", "arguments": ["title": "Sign-in screen, three layouts", "update": "p2", "question": "Which one should I build?", "items": paths, "wait": false]]]],
            ["id": id + 5, "kind": "tool", "callId": "sample-present-2", "name": "present", "isError": false,
             "text": "Presented \"Sign-in screen, three layouts\" as p2, version 2. The question waits under Needs you.", "details": details(2, question: true)],
        ]
        return entries.compactMap { decode($0, as: Item.self) }
    }

    /// Its question, waiting in `conversation`, as the Mac's list of what waits would hold it.
    static func presentedNeeds(_ conversation: Int) -> [NeedItem] {
        let need: [String: Any] = [
            "id": presentedNeed, "projectId": NSNull(), "kind": "decision", "conversationId": conversation, "rootConversationId": conversation,
            "title": "Sign-in screen", "rootTitle": "Sign-in screen", "agentId": NSNull(), "agentName": "Forge", "blocking": false,
            "createdAt": (Date().timeIntervalSince1970 * 1000 - 120_000).rounded(), "question": "Which one should I build?",
            "choices": [["id": "c1", "label": "Use A"], ["id": "c2", "label": "Use B"], ["id": "c3", "label": "Use C"]], "words": true,
            "presentation": ["conversationId": conversation, "presentation": "p2", "version": 2],
        ]
        return decode(need, as: NeedItem.self).map { [$0] } ?? []
    }

    /// A picture of the item, drawn here as a mockup of a sign-in screen and checked as the Mac's answer is; a moment
    /// later, as the Mac's copy would come.
    @MainActor
    static func presentedPicture(_ ref: PresentedPictureRef) async -> PresentedPicture? {
        try? await Task.sleep(for: .milliseconds(400))
        let size = CGSize(width: ref.item == 1 ? 1280 : 1440, height: 900)
        let format = UIGraphicsImageRendererFormat()
        format.scale = 1
        let hues: [CGFloat] = [0.62, 0.08, 0.36]
        let hue = hues[ref.item % hues.count]
        let image = UIGraphicsImageRenderer(size: size, format: format).image { context in
            UIColor(hue: hue, saturation: 0.25, brightness: 0.96, alpha: 1).setFill()
            context.fill(CGRect(origin: .zero, size: size))
            let card = CGRect(x: size.width / 2 - 260, y: 170, width: 520, height: 560)
            UIColor.white.setFill()
            UIBezierPath(roundedRect: card, cornerRadius: 24).fill()
            let title: [NSAttributedString.Key: Any] = [.font: UIFont.systemFont(ofSize: 44, weight: .bold), .foregroundColor: UIColor.darkGray]
            ("Sign in" as NSString).draw(at: CGPoint(x: card.minX + 48, y: card.minY + 44), withAttributes: title)
            UIColor(white: 0.9, alpha: 1).setFill()
            for row in 0..<2 {
                UIBezierPath(roundedRect: CGRect(x: card.minX + 48, y: card.minY + 150 + CGFloat(row) * 100, width: card.width - 96, height: 64), cornerRadius: 12).fill()
            }
            // The buttons grow in version 2, as asked.
            let button = CGFloat(ref.version >= 2 ? 84 : 60)
            UIColor(hue: hue, saturation: 0.7, brightness: 0.75, alpha: 1).setFill()
            UIBezierPath(roundedRect: CGRect(x: card.minX + 48, y: card.maxY - 48 - button, width: card.width - 96, height: button), cornerRadius: button / 2).fill()
            let label: [NSAttributedString.Key: Any] = [.font: UIFont.systemFont(ofSize: 34, weight: .semibold), .foregroundColor: UIColor(white: 0.35, alpha: 1)]
            ("\(["A", "B", "C"][ref.item % 3]) · version \(ref.version)" as NSString).draw(at: CGPoint(x: 40, y: size.height - 80), withAttributes: label)
        }
        return PresentedForPhone.picture(mimeType: "image/png", data: image.pngData()?.base64EncodedString())
    }

    /// For `send:`, sends the text once, as Send does; for `pictures`, adds two drawn pictures.
    @MainActor
    func act(sending: (String) -> Void, pictures: ConversationPictures) async {
        // Once the conversation has come, so that the field and its draft are there.
        try? await Task.sleep(for: .seconds(1.5))
        switch self {
        case .send(let text):
            sending(text)
        case .pictures where pictures.entries.isEmpty:
            for (index, hue) in [0.62, 0.08].enumerated() {
                let image = UIGraphicsImageRenderer(size: CGSize(width: 1200, height: 900)).image { context in
                    UIColor(hue: hue, saturation: 0.5, brightness: 0.9, alpha: 1).setFill()
                    context.fill(CGRect(x: 0, y: 0, width: 1200, height: 900))
                    UIColor.white.setFill()
                    context.fill(CGRect(x: 200, y: 200, width: 800, height: 500))
                }
                pictures.add(image, name: "Photo \(index + 1)")
            }
        default:
            break
        }
    }

    /// Whether the photo picker opens at launch.
    static var opensPhotos: Bool {
        if case .photos = current { true } else { false }
    }
}
#endif
