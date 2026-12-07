import XCTest

/// Needs-you notifications (PAR-57, PAR-64; S24): dedupe, clear, redaction and truncation,
/// payload decoding and tap targets. Runs in Swarm-iOSTests and Swarm-macOSTests.
final class NotificationsTests: XCTestCase {
    // mac-2 / ios-6: first sign-in must not inherit the five-minute flag-off delay.
    func testUnknownSessionAndFailedFetchRetryWithinThirtySeconds() {
        XCTAssertEqual(NeedsYouPolling.delay(after: nil), 30)
        XCTAssertEqual(NeedsYouPolling.delay(after: .on), 30)
        // Returning from a disabled account to an unknown session retries promptly too.
        XCTAssertEqual(NeedsYouPolling.delay(after: .off), 300)
        XCTAssertEqual(NeedsYouPolling.delay(after: nil), 30)
    }

    func testConfirmedOffAndLogKeepTheirExistingPollingCadence() {
        XCTAssertEqual(NeedsYouPolling.delay(after: .off), 300)
        XCTAssertEqual(NeedsYouPolling.delay(after: .log), 300)
    }

    private func item(_ id: String, bot: String = "bot_a", title: String = "Pick a venue", seq: Int? = 7, type: String = "question") -> NeedsYouItem {
        NeedsYouItem(id: id, type: type, botId: bot, botName: "Research", title: title, seq: seq)
    }

    func testComputerApprovalsAndTakeoversUseTheSharedNotificationPath() throws {
        let json = #"{"nativeNotifications":"on","items":[{"id":"approval:apr_1","type":"approval","botId":"bot_mac","botName":"Mac helper","title":"Allow computer control?","seq":9},{"id":"takeover:bot_cloud:12","type":"takeover","botId":"bot_cloud","botName":"Cloud helper","title":"Finish this step","seq":12}]}"#
        let response = try JSONDecoder().decode(NeedsYouResponse.self, from: Data(json.utf8))
        XCTAssertEqual(response.mode, .on)
        let first = NeedsYouPlan.make(items: response.items, notified: NotifiedIDs(), delivered: [])
        XCTAssertEqual(first.post.count, 2)
        for item in first.post {
            let target = try XCTUnwrap(NeedsYouTarget(item: item))
            XCTAssertEqual(target.fragment, "bot/\(item.botId)")
            XCTAssertEqual(target.scrollSeq, item.seq)
            XCTAssertEqual(NeedsYouTarget(userInfo: target.userInfo), target)
        }
        let seen = NotifiedIDs(first.post.map(\.id))
        let delivered = first.post.map { NeedsYouNotice.identifier(for: $0.id) }
        XCTAssertTrue(NeedsYouPlan.make(items: response.items, notified: seen, delivered: delivered).post.isEmpty)
        XCTAssertEqual(Set(NeedsYouPlan.make(items: [], notified: seen, delivered: delivered).remove), Set(delivered))
    }

    func testRemoteRegistrationRespectsExplicitPreferenceAndKeepsMissingSenderHonest() throws {
        let optedOut = try JSONDecoder().decode(RemotePushConfig.self, from: Data(#"{"remotePush":"on","notificationsEnabled":false,"senderReady":true}"#.utf8))
        XCTAssertFalse(optedOut.shouldRegister)
        let pending = try JSONDecoder().decode(RemotePushConfig.self, from: Data(#"{"remotePush":"on","notificationsEnabled":true,"senderReady":false}"#.utf8))
        XCTAssertTrue(pending.shouldRegister, "A missing sender must retain eligible work for the device")
        XCTAssertEqual(pending.senderReady, false)
    }

    // MARK: Dedupe

    func testEachNewItemIsPostedOnce() {
        let items = [item("question:bot_a:7"), item("approval:apr_1")]
        var notified = NotifiedIDs()
        let first = NeedsYouPlan.make(items: items, notified: notified, delivered: [])
        XCTAssertEqual(first.post.map(\.id), ["question:bot_a:7", "approval:apr_1"])
        for posted in first.post { notified.insert(posted.id) }
        let second = NeedsYouPlan.make(items: items, notified: notified, delivered: first.post.map { NeedsYouNotice.identifier(for: $0.id) })
        XCTAssertEqual(second, NeedsYouPlan(), "nothing is posted twice and nothing is cleared while the items wait")
    }

    func testRepeatedIdsInOneResponseArePostedOnce() {
        let plan = NeedsYouPlan.make(items: [item("approval:apr_1"), item("approval:apr_1")], notified: NotifiedIDs(), delivered: [])
        XCTAssertEqual(plan.post.map(\.id), ["approval:apr_1"])
    }

    func testAtMostFivePerPassAndTheRestAreMarkedSeen() {
        let items = (1...8).map { item("approval:apr_\($0)") }
        let plan = NeedsYouPlan.make(items: items, notified: NotifiedIDs(), delivered: [])
        XCTAssertEqual(plan.post.map(\.id), (1...5).map { "approval:apr_\($0)" }, "newest first, as the server sorts them")
        XCTAssertEqual(plan.skip, (6...8).map { "approval:apr_\($0)" })
    }

    func testAnItemThatComesBackIsNotPostedAgain() {
        var notified = NotifiedIDs()
        notified.insert("question:bot_a:7")
        XCTAssertTrue(NeedsYouPlan.make(items: [item("question:bot_a:7")], notified: notified, delivered: []).post.isEmpty)
    }

    func testSeenIdsAreCappedAndPersisted() throws {
        var notified = NotifiedIDs()
        for n in 0..<(NotifiedIDs.cap + 20) { notified.insert("approval:apr_\(n)") }
        XCTAssertEqual(notified.ids.count, NotifiedIDs.cap)
        XCTAssertFalse(notified.contains("approval:apr_0"), "the oldest ids go first")
        XCTAssertTrue(notified.contains("approval:apr_\(NotifiedIDs.cap + 19)"))
        XCTAssertFalse(notified.insert("approval:apr_\(NotifiedIDs.cap + 19)"))

        let suite = "NotificationsTests.\(UUID().uuidString)"
        let defaults = try XCTUnwrap(UserDefaults(suiteName: suite))
        defer { defaults.removePersistentDomain(forName: suite) }
        notified.save(to: defaults)
        XCTAssertEqual(NotifiedIDs.load(from: defaults), notified)
        XCTAssertEqual(NotifiedIDs.load(from: UserDefaults(suiteName: "\(suite).empty")!).ids, [])
    }

    // MARK: Clear

    func testResolvedItemsLoseTheirDeliveredNotification() {
        var notified = NotifiedIDs()
        notified.insert("question:bot_a:7")
        notified.insert("approval:apr_1")
        let delivered = [NeedsYouNotice.identifier(for: "question:bot_a:7"), NeedsYouNotice.identifier(for: "approval:apr_1"), "some-other-notification"]
        let plan = NeedsYouPlan.make(items: [item("approval:apr_1")], notified: notified, delivered: delivered)
        XCTAssertEqual(plan.remove, [NeedsYouNotice.identifier(for: "question:bot_a:7")])
        XCTAssertTrue(plan.post.isEmpty)
        XCTAssertEqual(NeedsYouPlan.make(items: [], notified: notified, delivered: delivered).remove.count, 2, "other notifications are never touched")
    }

    func testIdentifiersRoundTrip() {
        XCTAssertEqual(NeedsYouNotice.itemID(fromIdentifier: NeedsYouNotice.identifier(for: "setup:bot_a")), "setup:bot_a")
        XCTAssertNil(NeedsYouNotice.itemID(fromIdentifier: "needs-you."))
        XCTAssertNil(NeedsYouNotice.itemID(fromIdentifier: "other.setup:bot_a"))
    }

    // MARK: Redaction and truncation

    func testTitleNamesTheBot() {
        XCTAssertEqual(NeedsYouNotice.title(botName: "Research"), "Research needs you")
        XCTAssertEqual(NeedsYouNotice.title(botName: "  "), "Your bot needs you")
    }

    func testBodyRedactsEmailsTokensAndLongDigitRuns() {
        let body = NeedsYouNotice.body("Email ops@example.test with key sk-live1234567890abcdef and card 4242 4242 4242 4242 by 2026-12-06")
        XCTAssertEqual(body, "Email [email] with key [token] and card [number] by 2026-12-06")
        XCTAssertEqual(NeedsYouText.redact("Use Bearer abc.def-ghi now"), "Use Bearer [token] now")
        XCTAssertEqual(NeedsYouText.redact("Open https://x.test/cb?token=s3cr3t&page=2"), "Open https://x.test/cb?token=[redacted]&page=2")
        XCTAssertEqual(NeedsYouText.redact("Call +1 415 555 0100 today"), "Call [number] today")
        XCTAssertEqual(NeedsYouText.redact("Id 9f86d081884c7d659a2feaa0c55ad015a3bf4f1b2b0b822cd15d6c15b0f00a08"), "Id [token]")
        XCTAssertEqual(NeedsYouText.redact("Allow   Research\nto send 3 emails?"), "Allow Research to send 3 emails?")
        XCTAssertEqual(NeedsYouText.redact("Ship order 12345678"), "Ship order 12345678", "eight digits stay")
    }

    func testBodyIsAtMost140Characters() {
        let short = String(repeating: "a", count: 140)
        XCTAssertEqual(NeedsYouNotice.body(short), short)
        let long = NeedsYouNotice.body(String(repeating: "word ", count: 60))
        XCTAssertLessThanOrEqual(long.count, 140)
        XCTAssertTrue(long.hasSuffix("..."))
        let emoji = NeedsYouNotice.body(String(repeating: "\u{1F44B}\u{1F3FD}", count: 200))
        XCTAssertEqual(emoji.count, 140, "cut at a character boundary")
        XCTAssertEqual(NeedsYouText.truncate("abcdef", max: 5), "ab...")
    }

    // MARK: Payload and tap target

    func testResponseDecodesItemsAndTheServerMode() throws {
        let json = """
        {"items":[{"id":"question:bot_a:7","type":"question","botId":"bot_a","botName":"Research","title":"Pick a venue","createdAt":1,"seq":7},
                  {"id":"setup:bot_b","type":"setup_review","botId":"bot_b","botName":"Ops","title":"Review and activate Ops","createdAt":2,"seq":null},
                  {"id":42}],
         "count":2,"nativeNotifications":"on"}
        """
        let response = try JSONDecoder().decode(NeedsYouResponse.self, from: Data(json.utf8))
        XCTAssertEqual(response.items.map(\.id), ["question:bot_a:7", "setup:bot_b"], "an item that does not decode is skipped")
        XCTAssertEqual(response.items[1].seq, nil)
        XCTAssertEqual(response.mode, .on)
        let off = try JSONDecoder().decode(NeedsYouResponse.self, from: Data(#"{"items":[],"count":0}"#.utf8))
        XCTAssertEqual(off.mode, .off, "with the flag off the server sends no nativeNotifications field")
        let optedOut = try JSONDecoder().decode(NeedsYouResponse.self, from: Data(#"{"items":[],"nativeNotifications":"off"}"#.utf8))
        XCTAssertEqual(optedOut.mode, .off, "the account preference disables app alerts")
        XCTAssertEqual(try JSONDecoder().decode(NeedsYouResponse.self, from: Data(#"{"items":[],"nativeNotifications":"log"}"#.utf8)).mode, .log)
    }

    func testTapOpensTheBotConversationAtTheCard() throws {
        let target = try XCTUnwrap(NeedsYouTarget(item: item("question:bot_a:7")))
        XCTAssertEqual(target.fragment, "bot/bot_a")
        XCTAssertEqual(target.scrollSeq, 7)
        let info: [AnyHashable: Any] = target.userInfo.reduce(into: [:]) { $0[$1.key] = $1.value }
        XCTAssertEqual(NeedsYouTarget(userInfo: info), target, "the notification's user info leads back to the same card")
        XCTAssertEqual(NeedsYouTarget(userInfo: ["needsYouItem": "x", "botId": "bot_a", "seq": NSNumber(value: 3)])?.seq, 3)

        let setup = try XCTUnwrap(NeedsYouTarget(item: item("setup:bot_b", bot: "bot_b", seq: nil, type: "setup_review")))
        XCTAssertEqual(setup.fragment, "bot/bot_b/details/setup")
        XCTAssertNil(setup.scrollSeq)
        XCTAssertEqual(NeedsYouTarget(item: item("setup:bot_b", bot: "bot_b", seq: 4, type: "setup_review"))?.fragment, "bot/bot_b", "an interview question opens the chat")

        XCTAssertNil(NeedsYouTarget(item: item("x", bot: "../settings")), "only plain bot ids are routed")
        XCTAssertNil(NeedsYouTarget(userInfo: ["botId": "bot_a"]))
        XCTAssertTrue(NeedsYouTarget.scrollScript.contains("data-row-seq"))
    }

    // MARK: Remote push (S28)

    func testAnItemAlreadyShownByARemotePushIsNotPostedAgain() {
        let remote = RemotePush.noticeIdentifier(requestIdentifier: "6F1C2E8A-1D2B-4C3D-9E8F-0A1B2C3D4E5F", userInfo: ["needsYouItem": "approval:apr_1", "botId": "bot_a"])
        XCTAssertEqual(remote, NeedsYouNotice.identifier(for: "approval:apr_1"))
        let plan = NeedsYouPlan.make(items: [item("approval:apr_1"), item("question:bot_a:7")], notified: NotifiedIDs(), delivered: [remote])
        XCTAssertEqual(plan.post.map(\.id), ["question:bot_a:7"])
        XCTAssertEqual(plan.skip, ["approval:apr_1"])
        XCTAssertEqual(NeedsYouPlan.make(items: [], notified: NotifiedIDs(), delivered: [remote]).remove, [remote], "a resolved item's remote push is cleared too")
    }

    func testRemoteNoticeIdentifierLeavesOtherNotificationsAlone() {
        XCTAssertEqual(RemotePush.noticeIdentifier(requestIdentifier: "needs-you.question:bot_a:7", userInfo: [:]), "needs-you.question:bot_a:7")
        XCTAssertEqual(RemotePush.noticeIdentifier(requestIdentifier: "other", userInfo: ["botId": "bot_a"]), "other")
        XCTAssertEqual(RemotePush.noticeIdentifier(requestIdentifier: "other", userInfo: ["needsYouItem": ""]), "other")
    }

    func testRemotePushRegistrationBodyAndConfig() throws {
        let token = Data([0x00, 0x0f, 0xa0, 0xff])
        XCTAssertEqual(RemotePush.hex(token), "000fa0ff")
        XCTAssertEqual(RemotePush.registrationBody(token: token, sandbox: true), ["token": "000fa0ff", "platform": "ios", "environment": "sandbox"])
        XCTAssertEqual(RemotePush.registrationBody(token: token, sandbox: false)["environment"], "production")
        let on = try JSONDecoder().decode(RemotePushConfig.self, from: Data(#"{"remotePush":"on","environments":["sandbox","production"]}"#.utf8))
        XCTAssertTrue(on.shouldRegister)
        let log = try JSONDecoder().decode(RemotePushConfig.self, from: Data(#"{"remotePush":"log"}"#.utf8))
        XCTAssertFalse(log.shouldRegister, "log never registers")
    }

    func testSettingsCopy() {
        XCTAssertEqual(NeedsYouPermission.allowed.label, "On")
        XCTAssertEqual(NeedsYouPermission.denied.label, "Off")
        XCTAssertEqual(NeedsYouPermission.denied.detail, "Notifications are off. Turn them on in Settings.")
        XCTAssertNil(NeedsYouPermission.allowed.detail)
        for text in [NeedsYouCopy.systemOff, NeedsYouCopy.asksFirst, NeedsYouCopy.macRunning] {
            XCTAssertFalse(text.contains("\u{2014}") || text.contains("\u{2013}"), text)
        }
    }
}
