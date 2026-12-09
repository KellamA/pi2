
import CryptoKit
import EngineKit
import Foundation
import Observation
import Testing
import UIKit
@testable import pi2

/// What the phone says of a kept item once its time is over, and when (#1254, items 127 to 130): the Mac counts an item
/// in its mailbox from when it was put there, not from when it was written, so the phone does not offer to send it again
/// while the Mac may still take it; an item that went over the channel with no answer is not said to be unsent; "can't
/// tell" is a kind of its own, with the items kept before it read as before; and a screen left open is drawn again as
/// pi² comes back to the foreground.
@MainActor
@Suite(.serialized)
struct OutboxLateTests {
    private static let day: TimeInterval = 86_400
    private static let margin = OutboxItem.mailboxMargin

    /// A courier that puts in the Mac's mailbox, as `MailboxCourier` and `PushMailbox` do, answering each put as told.
    @MainActor
    final class Relay: OutboxCourier {
        var outcome: OutboxDelivery
        private(set) var put: [String] = []

        init(_ outcome: OutboxDelivery) {
            self.outcome = outcome
        }

        var putsInMailbox: Bool { true }

        func carries(_ item: OutboxItem) -> Bool { true }

        func deliver(_ item: OutboxItem) async -> OutboxDelivery {
            put.append(item.id)
            return outcome
        }
    }

    /// Whether an observation saw a change, from the observation's own closure.
    final class Seen: @unchecked Sendable {
        var changed = false
    }

    private func open(_ clock: StoreOutboxTests.Clock, center: NotificationCenter = NotificationCenter()) -> (PhoneStore, Outbox, StoreFolder) {
        let folder = StoreFolder(FileManager.default.temporaryDirectory.appending(path: "pi2-test-\(UUID().uuidString)", directoryHint: .isDirectory))
        let now: @MainActor @Sendable () -> Date = { clock.date }
        let store = PhoneStore(folder: folder, now: now)
        store.open(key: SymmetricKey(size: .bits256))
        return (store, Outbox(store: store, now: now, center: center), folder)
    }

    // MARK: - Item 128: counted from the put, as the relay and the Mac count it

    /// **An item put in the relay late in its day is not "can't tell" while the Mac may still take it** (#1254, item 128).
    /// The relay keeps an item a day from its put and the Mac takes it within a day of the `at` signed into it as it was
    /// sealed, before the put; the phone counted the day from when it was written. Put late in its day, it said "Can't
    /// tell if your Mac got it" with Send again while the Mac could still take it, and sending it again could deliver it
    /// twice. Sent again once that is over, a message keeps its request id, so the engine takes it once either way.
    @Test func anItemPutLateInItsDayIsNotOfferedAgainWhileTheMacMayTakeIt() async throws {
        let clock = StoreOutboxTests.Clock()
        let (_, outbox, folder) = open(clock)
        defer { try? folder.remove() }
        let message = try outbox.add("submit", ["id": 9, "text": "Written as the relay went", "requestId": "r-late"])

        // The relay out of reach for most of the day; then the message goes into the Mac's mailbox.
        clock.advance(23 * 3_600)
        #expect(await outbox.send(through: Relay(.inMailbox)).inMailbox == [message.id])
        let put = clock.date
        #expect(outbox.items.first?.macTakesUntil == put.addingTimeInterval(Self.day + Self.margin))

        // A day and more after it was written, the Mac can still take it from the relay: shown there, nothing to send
        // again, and a round leaves it so.
        clock.advance(3_600 + 1)
        #expect(outbox.shown.map(\.state) == [.inMailbox(put)])
        #expect(outbox.shown.first?.state.isSettled == false, "no Send again")
        #expect(outbox.inRelayCount == 1 && outbox.notKnownCount == 0)
        outbox.expire()
        #expect(outbox.items.map(\.state) == [.inMailbox(put)])

        // A day from its put, and the margin: the Mac can no longer take it, and nothing said whether it did.
        clock.date = put.addingTimeInterval(Self.day + Self.margin + 1)
        #expect(outbox.shown.map(\.state) == [.notKnown])
        outbox.expire()
        #expect(outbox.items.map(\.takenNotKnown) == [true])
        #expect(outbox.notKnownCount == 1 && outbox.notSentCount == 0)

        // Sent again: a new item, the same message, the same request id.
        let again = try outbox.sendAgain(#require(outbox.shown.first))
        #expect(again.id != message.id)
        #expect(again.parameters["requestId"] as? String == "r-late")
        #expect(outbox.items.map(\.id) == [again.id])
    }

    /// An item whose put went with no answer late in its own lifetime goes no more once that is over, and may lie in the
    /// relay from that put: it is shown there until the Mac could no longer take it, then as not known (#1254, item 128).
    @Test func anItemWhosePutWentUnansweredLateInItsDayIsShownInTheRelayUntilThePutsDayEnds() async throws {
        let clock = StoreOutboxTests.Clock()
        let (_, outbox, folder) = open(clock)
        defer { try? folder.remove() }
        let stop = try outbox.add("abort", ["id": 3])
        clock.advance(Self.day - 60)
        let relay = Relay(.unreachable(MailboxCourier.relayDidNotTake))
        #expect(await outbox.send(through: relay).stopped != nil)
        let put = clock.date
        #expect(outbox.items.first?.isPending == true && outbox.items.first?.mailbox == true)

        // Its own lifetime over: not put again, and in the relay since that put as far as the phone can know.
        clock.advance(61)
        relay.outcome = .inMailbox
        let report = await outbox.send(through: relay)
        #expect(relay.put == [stop.id], "not put again past its own lifetime")
        #expect(report.notSent.isEmpty && report.inMailbox.isEmpty)
        #expect(outbox.items.map(\.state) == [.inMailbox(put)])

        clock.date = put.addingTimeInterval(Self.day + Self.margin + 1)
        #expect(outbox.shown.map(\.state) == [.notKnown])
        #expect(await outbox.send(through: relay).notSent == [stop.id])
        #expect(outbox.items.map(\.state) == [.notKnown])
    }

    /// The card can offer Send again from `shown` without `expire()` ever having written `.notKnown` to disk.
    /// A correction to the phone's clock before the tap must not turn what was shown as uncertain into a new message.
    @Test(arguments: [false, true])
    func sendAgainKeepsTheRequestIDWhenOnlyTheCardShowsNotKnown(_ mailbox: Bool) async throws {
        let clock = StoreOutboxTests.Clock()
        let (_, outbox, folder) = open(clock)
        defer { try? folder.remove() }
        let message = try outbox.add("submit", ["id": 9, "text": "No receipt", "requestId": "r-drawn"])
        if mailbox {
            #expect(await outbox.send(through: Relay(.inMailbox)).inMailbox == [message.id])
        } else {
            let channel = StoreOutboxTests.StandInMac()
            channel.otherwise = .unreachable
            #expect(await outbox.send(through: channel).stopped != nil)
        }
        let beforeCutoff = clock.date
        clock.advance(Self.day + Self.margin + 1)
        let drawn = try #require(outbox.shown.first)
        #expect(drawn.state == .notKnown)
        clock.date = beforeCutoff
        #expect(outbox.shown.first?.state == (mailbox ? .inMailbox(message.writtenAt) : .waiting))
        let again = try outbox.sendAgain(drawn)
        #expect(again.id != message.id && outbox.items.map(\.id) == [again.id])
        #expect(again.parameters["requestId"] as? String == "r-drawn")
    }

    /// A refused message, or one that never left the phone, sent again is a new message to the engine: a new request id.
    @Test func aMessageThatNeverWentIsSentAgainAsANewOne() async throws {
        let clock = StoreOutboxTests.Clock()
        let (_, outbox, folder) = open(clock)
        defer { try? folder.remove() }
        let message = try outbox.add("submit", ["id": 9, "text": "Never left", "requestId": "r-never"])
        clock.advance(Self.day + 1)
        outbox.expire()
        #expect(outbox.items.map(\.state) == [.notSent(message.tooLate)])
        #expect(try outbox.sendAgain(#require(outbox.shown.first)).parameters["requestId"] as? String != "r-never")
    }

    // MARK: - Item 129: over the channel with no answer

    /// **An item that went over the channel with no answer is not said to be unsent** (#1254, item 129): the call came
    /// back unanswered (the channel dropped after it went), or pi² stopped while it was on its way, and its day ended
    /// before it could go again. The Mac may have taken it: it says the phone cannot tell, as one left in the relay does.
    /// One that never left the phone says it was not sent.
    @Test func anItemThatWentOverTheChannelWithNoAnswerIsNotSaidToBeUnsent() async throws {
        let clock = StoreOutboxTests.Clock()
        let (store, outbox, folder) = open(clock)
        defer { try? folder.remove() }
        let lost = try outbox.add("submit", ["id": 9, "text": "On its way as the channel dropped", "requestId": "r-lost"])
        let mac = StoreOutboxTests.StandInMac()
        mac.otherwise = .unreachable
        #expect(await outbox.send(through: mac).stopped != nil)
        #expect(outbox.items.first?.tries == 1 && outbox.items.first?.mailbox == nil)

        // pi² stopped while another was on its way.
        let stopped = try outbox.add("abort", ["id": 9])
        var all = store.outbox
        all[1].state = .sending
        try store.setOutbox(all)
        let never = try outbox.add("abort", ["id": 10])

        clock.advance(Self.day + 1)
        #expect(outbox.shown.map(\.state) == [.notKnown, .notKnown, .notSent(never.tooLate)])
        #expect(outbox.notKnownCount == 2 && outbox.notSentCount == 1)
        let report = await outbox.send(through: mac)
        #expect(report.notSent == [lost.id, stopped.id, never.id])
        #expect(outbox.items.map(\.state) == [.notKnown, .notKnown, .notSent(never.tooLate)])
        #expect(mac.handed == [lost.id], "nothing handed over past its day")

        // Sent again, the message keeps its request id: the engine takes it once if the first did arrive.
        #expect(try outbox.sendAgain(#require(outbox.shown.first { $0.id == lost.id })).parameters["requestId"] as? String == "r-lost")
    }

    @Test(arguments: [false, true])
    func sendAgainKeepsAnUncertainStopsIDAndMailboxMark(_ mailbox: Bool) async throws {
        let clock = StoreOutboxTests.Clock()
        let (_, outbox, folder) = open(clock)
        defer { try? folder.remove() }
        let stop = try outbox.add("abort", ["id": 9])
        let courier = MailboxTests.Courier(mailbox ? .inMailbox : .unreachable("No reply."), mailbox: mailbox)
        await outbox.send(through: courier)
        clock.advance(Self.day + Self.margin + 1)
        let drawn = try #require(outbox.shown.first)
        #expect(drawn.state == .notKnown)
        let retry = try outbox.sendAgain(drawn)
        #expect(retry.id == stop.id && (retry.mailbox == true) == mailbox)
        #expect(MailboxTests.ChannelCourier().carries(retry) == !mailbox)
    }

    @Test func aStaleNotSentCardCannotMintAStopIDAfterTheClockMovesBack() async throws {
        let clock = StoreOutboxTests.Clock()
        let (_, outbox, folder) = open(clock)
        defer { try? folder.remove() }
        let stop = try outbox.add("abort", ["id": 9])
        clock.advance(Self.day + 1)
        let drawn = try #require(outbox.shown.first)
        #expect(drawn.state == .notSent(stop.tooLate))
        clock.date = stop.writtenAt
        await outbox.send(through: MailboxTests.Courier(.unreachable("No reply."), mailbox: false))
        #expect(outbox.items.first?.handedOnTheChannel == true)
        #expect(throws: StoreError.self) { try outbox.sendAgain(drawn) }
        #expect(outbox.items.map(\.id) == [stop.id])
    }

    @Test func expiryKeepsALegacyMailboxStopOffTheChannel() async throws {
        let clock = StoreOutboxTests.Clock()
        let (store, outbox, folder) = open(clock)
        defer { try? folder.remove() }
        var stop = try outbox.add("abort", ["id": 9])
        stop.state = .inMailbox(clock.date)
        try store.setOutbox([stop])
        #expect(store.outbox.first?.mailbox == nil)
        clock.advance(Self.day + Self.margin + 1)
        outbox.expire()
        let expired = try #require(store.outbox.first)
        #expect(expired.state == .notKnown && expired.mailbox == true)
        let retry = try outbox.sendAgain(expired)
        #expect(retry.id == stop.id && retry.mailbox == true)
        let channel = MailboxTests.ChannelCourier()
        await outbox.send(through: channel)
        #expect(channel.handed.isEmpty)
    }

    @Test func aLaterLiveRefusalDoesNotSettleAnUnansweredStop() async throws {
        let (_, outbox, folder) = open(StoreOutboxTests.Clock())
        defer { try? folder.remove() }
        let first = try outbox.add("abort", ["id": 9])
        let channel = MailboxTests.Courier(.unreachable("No reply."), mailbox: false)
        await outbox.send(through: channel)
        let other = try outbox.add("abort", ["id": 10])
        let why = "The conversation is archived."
        channel.outcome = .refused(why)
        #expect(await outbox.send(through: channel).notSent == [other.id])
        #expect(outbox.shown.map(\.state) == [.notKnown, .notSent(why)])
        #expect(try outbox.sendAgain(#require(outbox.shown.first)).id == first.id)
        #expect(try outbox.sendAgain(#require(outbox.shown.first)).id != other.id)
    }

    @Test func aRefusalDoesNotSettleAnEarlierUnansweredSubmit() async throws {
        let (_, outbox, folder) = open(StoreOutboxTests.Clock())
        defer { try? folder.remove() }
        let uncertain = try outbox.add("submit", ["id": 9, "text": "First", "requestId": "r-unanswered"])
        let refused = try outbox.add("submit", ["id": 9, "text": "Second", "requestId": "r-refused"])
        let channel = MailboxTests.Courier(.unreachable("No reply."), mailbox: false)
        #expect(await outbox.send(through: channel).stopped != nil)

        // A refusal can come before the Mac looks up the request ID. It knows only about this attempt.
        let why = "The conversation is archived."
        channel.outcome = .refused(why)
        let report = await outbox.send(through: channel)
        #expect(channel.handed == [uncertain.id, uncertain.id, refused.id])
        #expect(report.notSent == [refused.id])
        #expect(outbox.shown.map(\.state) == [.notKnown, .notSent(why)])
        #expect(outbox.notKnownCount == 1 && outbox.notSentCount == 1)
        #expect(try outbox.sendAgain(#require(outbox.shown.first)).parameters["requestId"] as? String == "r-unanswered")
    }

    @Test func aRefusalDoesNotSettleASubmitLeftSendingByARestart() async throws {
        let (store, outbox, folder) = open(StoreOutboxTests.Clock())
        defer { try? folder.remove() }
        var item = try outbox.add("submit", ["id": 9, "text": "Interrupted", "requestId": "r-interrupted"])
        item.state = .sending
        try store.setOutbox([item])
        #expect(item.tries == 0, "pi² stopped before the attempt could come back unanswered")

        let channel = MailboxTests.Courier(.refused("The conversation is archived."), mailbox: false)
        let report = await outbox.send(through: channel)
        #expect(channel.handed == [item.id])
        #expect(report.notSent.isEmpty)
        let drawn = try #require(outbox.shown.first)
        #expect(drawn.state == .notKnown)
        // A build before item 130 ignores the marker and uses only these exact words to recognize uncertainty.
        let legacy = try JSONDecoder().decode(StateBefore.self, from: JSONEncoder().encode(drawn.state))
        #expect(legacy == .notSent("Your Mac did not say whether it took this before it was too late. Check on your Mac before sending it again."))
        #expect(try outbox.sendAgain(drawn).parameters["requestId"] as? String == "r-interrupted")
    }

    /// The channel's courier with the client on no connection: `call` would refuse before it sends, so nothing left the
    /// phone, and the item is not counted as handed over with no answer (#1254, item 129): not sent once its day ends.
    @Test func theChannelsCourierCountsNothingWhenTheClientIsNotConnected() async throws {
        let clock = StoreOutboxTests.Clock()
        let (_, outbox, folder) = open(clock)
        defer { try? folder.remove() }
        let item = try outbox.add("abort", ["id": 1])
        let session = AppSession()
        let report = await outbox.send(through: EngineOutboxCourier(session.engine))
        #expect(report.stopped == EngineOutboxCourier<MessageField>.notConnected)
        #expect(outbox.items.first?.tries == 0 && outbox.items.first?.state == .waiting)
        clock.advance(Self.day + 1)
        #expect(outbox.shown.map(\.state) == [.notSent(item.tooLate)])
    }

    // MARK: - Item 130: a kind of its own

    /// The state as a build before #1254's item 130 kept it: Swift's own coding of it.
    enum StateBefore: Codable, Equatable {
        case waiting
        case sending
        case inMailbox(Date)
        case notSent(String)
    }

    /// **"Can't tell" is kept as a kind of its own** (#1254, item 130), not told apart by its words: an item marked so is
    /// read so whatever words it was kept with, and one not marked is not, whatever its words. Items kept before the mark
    /// are read as before, "can't tell" by its words. A build put back to an older one still reads every state.
    @Test func notKnownIsKeptAsAKindOfItsOwnAndOldItemsReadAsBefore() throws {
        let encoder = JSONEncoder()
        let decoder = JSONDecoder()
        func read(_ json: String) throws -> OutboxItem.State {
            try decoder.decode(OutboxItem.State.self, from: Data(json.utf8))
        }
        func readBefore(_ state: OutboxItem.State) throws -> StateBefore {
            try decoder.decode(StateBefore.self, from: encoder.encode(state))
        }
        let date = Date(timeIntervalSinceReferenceDate: 800_000_000)

        // Kept before: read as they were.
        for (before, now) in [
            (StateBefore.waiting, OutboxItem.State.waiting), (.sending, .sending), (.inMailbox(date), .inMailbox(date)),
            (.notSent("No longer waiting."), .notSent("No longer waiting.")), (.notSent(OutboxItem.unsaid), .notKnown),
        ] {
            #expect(try decoder.decode(OutboxItem.State.self, from: encoder.encode(before)) == now)
        }

        // The mark says it, whatever the words.
        #expect(try read(#"{"notSent":{"_0":"Other words","notKnown":true}}"#) == .notKnown)
        #expect(try read(#"{"notSent":{"_0":"\#(OutboxItem.unsaid)","notKnown":false}}"#) == .notSent(OutboxItem.unsaid))
        #expect(throws: DecodingError.self) { try read(#"{"waiting":{},"sending":{}}"#) }

        // Kept and read back as each was.
        let all: [OutboxItem.State] = [.waiting, .sending, .inMailbox(date), .notSent("Your Mac did not take this."), .notKnown]
        for state in all {
            #expect(try decoder.decode(OutboxItem.State.self, from: encoder.encode(state)) == state)
        }

        // A build put back to an older one reads each, "can't tell" by its words, as it told it apart.
        #expect(try all.map(readBefore) == [.waiting, .sending, .inMailbox(date), .notSent("Your Mac did not take this."), .notSent(OutboxItem.unsaid)])
    }

    /// An item kept before the put's time was (`mailboxUntil`, #1254, item 128) is reckoned from what it has: in the
    /// mailbox, a day from its `inMailbox` date; still waiting for it, a day from the end of its own lifetime, past which
    /// no round put it.
    @Test func anItemKeptBeforeThePutsTimeIsReckonedFromWhatItHas() throws {
        let written = Date(timeIntervalSinceReferenceDate: 800_000_000)
        guard case .success(var item) = OutboxItem.make("abort", ["id": 1], at: written) else {
            Issue.record("not made")
            return
        }
        #expect(item.macTakesUntil == written.addingTimeInterval(Self.day))
        item.state = .inMailbox(written.addingTimeInterval(3_600))
        #expect(item.macTakesUntil == written.addingTimeInterval(3_600 + Self.day + Self.margin))
        item.state = .waiting
        item.mailbox = true
        #expect(item.macTakesUntil == written.addingTimeInterval(2 * Self.day + Self.margin))
        let json = try JSONEncoder().encode(item)
        #expect(!String(decoding: json, as: UTF8.self).contains("mailboxUntil"), "nothing kept for it")
        #expect(try JSONDecoder().decode(OutboxItem.self, from: json) == item)
    }

    // MARK: - Item 127: drawn again at the foreground

    /// **A screen left open past an item's time is drawn again as pi² comes back** (#1254, item 127): `shown` is read on
    /// the Outbox's clock as a screen is drawn, and nothing draws a screen again when the time passes. Coming back to the
    /// foreground has what reads it read it again.
    @Test func whatIsShownIsReadAgainAsPiComesBackToTheForeground() async throws {
        let clock = StoreOutboxTests.Clock()
        let center = NotificationCenter()
        let (_, outbox, folder) = open(clock, center: center)
        defer { try? folder.remove() }
        _ = try outbox.add("abort", ["id": 1])
        #expect(await outbox.send(through: Relay(.inMailbox)).inMailbox.count == 1)

        let seen = Seen()
        let drawn = withObservationTracking { outbox.shown.map(\.state) } onChange: { seen.changed = true }
        #expect(drawn.count == 1 && drawn.first?.isSettled == false)
        clock.advance(Self.day + Self.margin + 1)
        try await Task.sleep(for: .milliseconds(100))
        #expect(!seen.changed, "nothing tells a screen that the time passed")

        center.post(name: UIApplication.willEnterForegroundNotification, object: nil)
        #expect(await Wait.until(5) { seen.changed }, "drawn again")
        #expect(outbox.shown.map(\.state) == [.notKnown])
    }
}
