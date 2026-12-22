import AVFoundation
import XCTest
@testable import VoiceListener

@MainActor private final class Output: SpeechPlayer {
    var played: [SpeechContent] = []
    var stopping = false
    var onStop: (() -> Void)?
    var ended: ((String) -> Void)?
    func play(_ content: SpeechContent, started: @escaping () -> Void, ended: @escaping (String) -> Void) throws {
        played.append(content)
        self.ended = ended
        started()
    }
    func stop() {
        stopping = true
        onStop?()
    }
}

@MainActor final class PlaybackTests: XCTestCase {
    private let systemJob = Speak.system(id: "held", voiceId: "test-voice", text: "Steve or Will?")

    private func decodeSpeak(_ json: String) throws -> Speak? {
        let directive = #"{"revision":"1","capture":false,"inputDevice":"default","roster":[],"speak":\#(json)}"#
        return try JSONDecoder().decode(Directive.self, from: Data(directive.utf8)).speak
    }

    func testDecodesContractLStopAudioSystemAndNull() throws {
        XCTAssertEqual(try decodeSpeak(#"{"id":"held","stop":true}"#), .stop(id: "held"))
        XCTAssertEqual(try decodeSpeak(#"{"id":"held","stop":true,"kind":"future"}"#), .stop(id: "held"))
        XCTAssertEqual(try decodeSpeak(#"{"id":"audio","kind":"audio","durationMs":25.5}"#),
                       .audio(id: "audio", durationMs: 25.5))
        XCTAssertEqual(try decodeSpeak(#"{"id":"held","kind":"system","voiceId":"test-voice","text":"Steve or Will?"}"#), systemJob)
        XCTAssertNil(try decodeSpeak("null"))
    }

    func testRejectsUnknownKindsAndIncompleteSpeechDirectives() {
        for json in [
            #"{"id":"x","kind":"future","voiceId":"v","text":"Hello"}"#,
            #"{"id":"x","stop":false}"#,
            #"{"id":"x","kind":"audio"}"#,
            #"{"id":"x","kind":"audio","durationMs":-1}"#,
            #"{"id":"x","kind":"system","text":"Hello"}"#,
            #"{"id":"x","kind":"system","voiceId":"v"}"#,
        ] {
            XCTAssertThrowsError(try decodeSpeak(json), json) { XCTAssertTrue($0 is DecodingError) }
        }
    }

    private struct Voice: InstalledSpeechVoice {
        let identifier, name, language: String
        let quality: AVSpeechSynthesisVoiceQuality
    }

    func testSupervisedHelloAdvertisesAudioPlayback() {
        XCTAssertTrue(SpeechHello().audio)
    }

    func testHelloListsEnglishVoicesWithDefaultEnhancedAndPremiumQuality() throws {
        let hello = SpeechHello {
            [Voice(identifier: "basic", name: "Alex", language: "en", quality: .default),
             Voice(identifier: "french", name: "Thomas", language: "fr-CA", quality: .premium),
             Voice(identifier: "enhanced", name: "Ava", language: "EN-US", quality: .enhanced),
             Voice(identifier: "premium", name: "Ava", language: "en-GB", quality: .premium)]
        }
        let payload = try JSONSerialization.jsonObject(with: JSONEncoder().encode(hello)) as? [String: Any]
        XCTAssertEqual(payload?["audio"] as? Bool, true)
        XCTAssertEqual(payload?["systemVoices"] as? [[String: String]], [
            ["id": "basic", "name": "Alex", "language": "en", "quality": "default"],
            ["id": "enhanced", "name": "Ava", "language": "EN-US", "quality": "enhanced"],
            ["id": "premium", "name": "Ava", "language": "en-GB", "quality": "premium"],
        ])
    }

    func testHelloPreservesEnglishVoiceOrderAt256And257Voices() {
        let english = (1...257).map { index in
            Voice(identifier: "voice-\(index)", name: "Voice \(index)", language: "en-US", quality: .default)
        }
        let french = Voice(identifier: "french", name: "Thomas", language: "fr-CA", quality: .premium)
        let expectedIDs = (1...256).map { "voice-\($0)" }
        for count in [256, 257] {
            let hello = SpeechHello { [french] + english.prefix(count) }
            XCTAssertEqual(hello.systemVoices.map(\.id), expectedIDs, "\(count) installed English voices")
        }
    }

    func testHelloEnumeratesTheMacsInstalledEnglishVoices() {
        let installed = AVSpeechSynthesisVoice.speechVoices().filter {
            let language = $0.language.lowercased()
            return language == "en" || language.hasPrefix("en-")
        }.prefix(256)
        let advertised = SpeechHello().systemVoices
        XCTAssertEqual(advertised.map(\.id).sorted(), installed.map(\.identifier).sorted())
    }

    func testForeignStopWaitsForRealSilenceAndAcknowledgesBothJobs() async throws {
        let player = Output()
        var events: [String] = []
        let playback = Playback(player: player, fetch: { _ in Data() }, report: { id, event in
            events.append([id, event.type, event.outcome].compactMap { $0 }.joined(separator: " "))
        })
        try await playback.apply(systemJob)
        while events.isEmpty { await Task.yield() }
        let stop = Task { try await playback.apply(.stop(id: "foreign")) }
        while !player.stopping { await Task.yield() }
        XCTAssertTrue(playback.busy)
        XCTAssertEqual(events, ["held started"])
        player.ended?("stopped")
        try await stop.value
        XCTAssertEqual(events, ["held started", "held ended stopped", "foreign ended stopped"])
        XCTAssertFalse(playback.busy)
    }

    func testStopDuringOutputTailConfirmsTheRequestedJobOnce() async throws {
        let player = Output()
        var events: [String] = []
        let playback = Playback(player: player, fetch: { _ in Data() }, report: { _, event in
            events.append(event.outcome ?? event.type)
        })
        try await playback.apply(systemJob)
        while events.isEmpty { await Task.yield() }
        player.ended?("finished")
        XCTAssertTrue(playback.busy)
        try await playback.apply(.stop(id: "held"))
        XCTAssertEqual(events, ["started", "stopped"])
        XCTAssertFalse(playback.busy)
    }

    func testStopWhileFetchingNeverStartsAudioAndUnknownStopStillEnds() async throws {
        let player = Output()
        var fetching = false
        var events: [String] = []
        let playback = Playback(player: player, fetch: { _ in
            fetching = true
            try await Task.sleep(for: .seconds(30))
            return Data()
        }, report: { id, event in events.append("\(id) \(event.type) \(event.outcome ?? "")") })
        try await playback.apply(.audio(id: "audio", durationMs: 500))
        while !fetching { await Task.yield() }
        try await playback.apply(.stop(id: "audio"))
        try await playback.apply(.stop(id: "unknown"))
        XCTAssertEqual(events, ["audio ended stopped", "unknown ended stopped"])
        XCTAssertTrue(player.played.isEmpty)
        XCTAssertFalse(playback.busy)
    }

    func testRejectedStartStopsActivePlayerAndReportsItsEndAfterSilence() async throws {
        let player = Output()
        let stop = expectation(description: "player receives stop after the daemon rejects started")
        player.onStop = { stop.fulfill() }
        var reports: [String] = []
        let playback = Playback(player: player, fetch: { _ in
            XCTFail("System speech must use live text without fetching audio")
            return Data()
        }, report: { id, event in
            reports.append([id, event.type, event.outcome].compactMap { $0 }.joined(separator: " "))
            if event.type == "started" { throw Daemon.ServiceError.http(409) }
        })
        try await playback.apply(systemJob)
        await fulfillment(of: [stop], timeout: 3)
        XCTAssertEqual(player.played, [.system(voiceId: "test-voice", text: "Steve or Will?")])
        XCTAssertEqual(reports, ["held started"])
        XCTAssertTrue(playback.busy)

        let ended = expectation(description: "job released after the player's terminal callback")
        playback.changed = { ended.fulfill() }
        try XCTUnwrap(player.ended)("stopped")
        await fulfillment(of: [ended], timeout: 3)
        XCTAssertEqual(reports, ["held started", "held ended stopped"])
        XCTAssertFalse(playback.busy)
    }

    func testStalledStartReportSettlesBeforeStopConfirmationDeadline() async throws {
        let player = Output()
        let started = expectation(description: "started POST is in flight")
        let stopRequested = expectation(description: "player receives stop")
        let ended = expectation(description: "ended arrives before the daemon's five-second stop deadline")
        player.onStop = { stopRequested.fulfill() }
        var events: [String] = []
        var endReportedAt: ContinuousClock.Instant?
        let playback = Playback(player: player, fetch: { _ in Data() }, report: { id, event in
            events.append([id, event.type, event.outcome].compactMap { $0 }.joined(separator: " "))
            if event.type == "started" {
                started.fulfill()
                defer { events.append("start request settled") }
                try await Task.sleep(for: .seconds(6))
            } else {
                endReportedAt = .now
                ended.fulfill()
            }
        })
        try await playback.apply(systemJob)
        await fulfillment(of: [started], timeout: 3)
        let stop = Task { try await playback.apply(.stop(id: "held")) }
        await fulfillment(of: [stopRequested], timeout: 3)
        XCTAssertTrue(playback.busy)
        XCTAssertNil(endReportedAt)

        let silentAt = ContinuousClock.now
        try XCTUnwrap(player.ended)("stopped")
        await fulfillment(of: [ended], timeout: 3)
        try await stop.value
        XCTAssertGreaterThanOrEqual(silentAt.duration(to: try XCTUnwrap(endReportedAt)), .milliseconds(250))
        XCTAssertEqual(events, ["held started", "start request settled", "held ended stopped"])
        XCTAssertFalse(playback.busy)
    }

    func testFailedStopReportRetriesBeforeFreshCapture() async throws {
        let player = Output()
        var attempts: [String] = []
        var acknowledge: CheckedContinuation<Void, Never>?
        let playback = Playback(player: player, fetch: { _ in Data() }, report: { id, event in
            guard event.type == "ended" else { return }
            attempts.append("\(id) \(event.outcome ?? "")")
            if attempts.count == 1 { throw URLError(.networkConnectionLost) }
            await withCheckedContinuation { acknowledge = $0 }
        })
        try await playback.apply(systemJob)
        while player.ended == nil { await Task.yield() }
        let stop = Task { try await playback.apply(.stop(id: "held")) }
        while !player.stopping { await Task.yield() }
        player.ended?("stopped")
        let deadline = ContinuousClock.now + .seconds(3)
        while acknowledge == nil && ContinuousClock.now < deadline { try await Task.sleep(for: .milliseconds(10)) }
        XCTAssertEqual(attempts, ["held stopped", "held stopped"])
        XCTAssertTrue(playback.busy, "capture must remain closed until confirmation succeeds")
        try XCTUnwrap(acknowledge).resume()
        try await stop.value
        try await playback.apply(nil)
        XCTAssertFalse(playback.busy)
        XCTAssertEqual(player.played, [.system(voiceId: "test-voice", text: "Steve or Will?")])
    }

    func testNativePlayerReportsOneFailureWithoutStartingForUnknownVoice() async throws {
        try await assertFailedWithoutStarting(.system(voiceId: "org.example.missing-\(UUID())", text: "Test"))
    }

    func testNativePlayerReportsOneFailureWithoutStartingForMalformedWav() async throws {
        try await assertFailedWithoutStarting(.audio(Data("RIFF".utf8)))
    }

    private func assertFailedWithoutStarting(_ content: SpeechContent) async throws {
        let player = MacSpeechPlayer()
        var callbacks: [String] = []
        let completion = expectation(description: "invalid content reaches a terminal callback")
        try player.play(content, started: { callbacks.append("started") }, ended: { outcome in
            callbacks.append(outcome)
            completion.fulfill()
        })
        await fulfillment(of: [completion], timeout: 3)
        player.stop()
        XCTAssertEqual(callbacks, ["failed"])
    }

    func testQueuedSystemSpeechStopsBeforeStartCallback() async throws {
        let player = MacSpeechPlayer()
        let voice = try XCTUnwrap(AVSpeechSynthesisVoice(language: "en-US"))
        var starts = 0
        var ends: [String] = []
        try player.play(.system(voiceId: voice.identifier, text: "Queued speech."),
                        started: { starts += 1 }, ended: { ends.append($0) })
        XCTAssertEqual(starts, 0)
        player.stop() // Same main-actor turn as speak(), before any queued delegate delivery.
        let deadline = ContinuousClock.now + .seconds(5)
        while ends.isEmpty && ContinuousClock.now < deadline { try await Task.sleep(for: .milliseconds(10)) }
        // Allow late completion or cancellation delegates to run as well.
        try await Task.sleep(for: .milliseconds(250))
        XCTAssertEqual(starts, 0)
        XCTAssertEqual(ends, ["stopped"])
    }

    func testCompletionWaitsForReportAndStaleDirectiveCannotReplay() async throws {
        let player = Output()
        var reporting: CheckedContinuation<Void, Never>?
        let wav = Data("sample WAV".utf8)
        var fetched: [String] = []
        let playback = Playback(player: player, fetch: { id in
            fetched.append(id)
            return wav
        }, report: { _, event in
            if event.type == "ended" { await withCheckedContinuation { reporting = $0 } }
        })
        let job = Speak.audio(id: "audio", durationMs: 500)
        try await playback.apply(job)
        while player.ended == nil { await Task.yield() }
        player.ended?("finished")
        while reporting == nil { await Task.yield() }
        XCTAssertTrue(playback.busy)
        reporting?.resume()
        try await playback.apply(job)
        XCTAssertFalse(playback.busy)
        XCTAssertEqual(fetched, ["audio"])
        XCTAssertEqual(player.played, [.audio(wav)])
    }

    // ---- multi-part jobs (`audioParts`, Spoken answer length) ----

    func testDecodesAudioPartsAndRejectsIncompleteOnes() throws {
        XCTAssertEqual(try decodeSpeak(#"{"id":"long","kind":"audio","durationMs":900,"part":2,"last":false}"#),
                       .audioPart(id: "long", durationMs: 900, part: 2, last: false))
        XCTAssertEqual(try decodeSpeak(#"{"id":"long","kind":"audio","durationMs":900,"part":3,"last":true}"#),
                       .audioPart(id: "long", durationMs: 900, part: 3, last: true))
        // A directive with no part fields is a single-part job, exactly as before.
        XCTAssertEqual(try decodeSpeak(#"{"id":"short","kind":"audio","durationMs":900}"#), .audio(id: "short", durationMs: 900))
        for json in [
            #"{"id":"x","kind":"audio","durationMs":1,"part":0,"last":true}"#,
            #"{"id":"x","kind":"audio","durationMs":1,"part":1}"#,
        ] {
            XCTAssertThrowsError(try decodeSpeak(json), json) { XCTAssertTrue($0 is DecodingError) }
        }
    }

    func testSupervisedHelloAdvertisesAudioParts() throws {
        XCTAssertTrue(SpeechHello().audioParts)
        let payload = try JSONSerialization.jsonObject(with: JSONEncoder().encode(SpeechHello { [Voice]() })) as? [String: Any]
        XCTAssertEqual(payload?["audioParts"] as? Bool, true)
        let ended = try JSONSerialization.jsonObject(with: JSONEncoder().encode(PartEnded(part: 2))) as? [String: AnyHashable]
        XCTAssertEqual(ended, ["type": "part-ended", "part": 2])
    }

    private func partsPlayback(_ player: Output, events: @escaping (String) -> Void, partWaitMs: Int = Playback.defaultPartWaitMs,
                               fetched: @escaping (String) -> Void = { _ in }) -> Playback {
        Playback(player: player, fetchPart: { id, part in
            fetched("\(id) \(part.map(String.init) ?? "-")")
            return Data("part \(part ?? 0)".utf8)
        }, report: { id, event in
            events([id, event.type, event.outcome].compactMap { $0 }.joined(separator: " "))
        }, reportPart: { id, receipt in
            events("\(id) part-ended \(receipt.part)")
        }, partWaitMs: partWaitMs)
    }

    private func waitFor(_ condition: @MainActor () -> Bool) async throws {
        let deadline = ContinuousClock.now + .seconds(3)
        while !condition() && ContinuousClock.now < deadline { try await Task.sleep(for: .milliseconds(5)) }
        XCTAssertTrue(condition())
    }

    func testPartsPlayInOrderUnderOneHeldJobAndReportEachPart() async throws {
        let player = Output()
        var events: [String] = []
        var fetched: [String] = []
        let playback = partsPlayback(player, events: { events.append($0) }, fetched: { fetched.append($0) })
        try await playback.apply(.audioPart(id: "long", durationMs: 500, part: 1, last: false))
        try await waitFor { events == ["long started"] }
        player.ended?("finished")
        try await waitFor { events.count == 2 }
        XCTAssertEqual(events, ["long started", "long part-ended 1"])
        // Capture stays paused between parts: the job is still held.
        XCTAssertTrue(playback.busy)
        // The directive for the part that just played, repeated by a long poll, never replays it.
        try await playback.apply(.audioPart(id: "long", durationMs: 500, part: 1, last: false))
        XCTAssertEqual(player.played.count, 1)
        try await playback.apply(.audioPart(id: "long", durationMs: 400, part: 2, last: false))
        try await waitFor { events.count == 3 }
        player.ended?("finished")
        try await waitFor { events.count == 4 }
        try await playback.apply(.audioPart(id: "long", durationMs: 300, part: 3, last: true))
        try await waitFor { events.count == 5 }
        XCTAssertTrue(playback.busy)
        player.ended?("finished")
        try await waitFor { !playback.busy }
        XCTAssertEqual(events, ["long started", "long part-ended 1", "long started", "long part-ended 2", "long started", "long ended finished"])
        XCTAssertEqual(fetched, ["long 1", "long 2", "long 3"])
        XCTAssertEqual(player.played, [1, 2, 3].map { .audio(Data("part \($0)".utf8)) })
    }

    func testAPartThatNeverArrivesEndsTheJobAsFailed() async throws {
        let player = Output()
        var events: [String] = []
        let playback = partsPlayback(player, events: { events.append($0) }, partWaitMs: 50)
        try await playback.apply(.audioPart(id: "long", durationMs: 500, part: 1, last: false))
        try await waitFor { player.ended != nil && events == ["long started"] }
        player.ended?("finished")
        try await waitFor { !playback.busy }
        XCTAssertEqual(events, ["long started", "long part-ended 1", "long ended failed"])
        // A late directive for the next part cannot reopen the job.
        try await playback.apply(.audioPart(id: "long", durationMs: 500, part: 2, last: true))
        XCTAssertFalse(playback.busy)
        XCTAssertEqual(player.played.count, 1)
    }

    func testStopMidPartEndsTheJobAsStoppedWithoutReportingThePart() async throws {
        let player = Output()
        var events: [String] = []
        let playback = partsPlayback(player, events: { events.append($0) })
        try await playback.apply(.audioPart(id: "long", durationMs: 500, part: 1, last: false))
        try await waitFor { events == ["long started"] }
        player.onStop = { player.ended?("stopped") }
        try await playback.apply(.stop(id: "long"))
        XCTAssertTrue(player.stopping)
        XCTAssertEqual(events, ["long started", "long ended stopped"])
        XCTAssertFalse(playback.busy)
    }

    func testStopBetweenPartsEndsTheJobOnceAsStopped() async throws {
        let player = Output()
        var events: [String] = []
        let playback = partsPlayback(player, events: { events.append($0) })
        try await playback.apply(.audioPart(id: "long", durationMs: 500, part: 1, last: false))
        try await waitFor { events == ["long started"] }
        player.ended?("finished")
        try await waitFor { events.count == 2 }
        try await playback.apply(.stop(id: "long"))
        XCTAssertEqual(events, ["long started", "long part-ended 1", "long ended stopped"])
        XCTAssertFalse(playback.busy)
        XCTAssertFalse(player.stopping, "nothing was playing between parts")
    }

    func testAFailedPartEndsTheJobAsFailed() async throws {
        let player = Output()
        var events: [String] = []
        let playback = partsPlayback(player, events: { events.append($0) })
        try await playback.apply(.audioPart(id: "long", durationMs: 500, part: 1, last: false))
        try await waitFor { events == ["long started"] }
        player.ended?("failed")
        try await waitFor { !playback.busy }
        XCTAssertEqual(events, ["long started", "long ended failed"])
    }

    func testTransientStartReportErrorRetriesWithoutStoppingActivePlayer() async throws {
        let player = Output()
        var startAttempts = 0
        var events: [String] = []
        let playback = Playback(player: player, fetch: { _ in Data() }, report: { id, event in
            if event.type == "started" {
                startAttempts += 1
                if startAttempts == 1 { throw URLError(.timedOut) }
                if startAttempts == 2 { throw Daemon.ServiceError.http(503) }
            }
            events.append([id, event.type, event.outcome].compactMap { $0 }.joined(separator: " "))
        })
        try await playback.apply(systemJob)
        try await waitFor { events == ["held started"] }
        XCTAssertEqual(startAttempts, 3)
        XCTAssertFalse(player.stopping, "transient started POST errors must not stop active audio")
        XCTAssertTrue(playback.busy)
        player.ended?("finished")
        try await waitFor { !playback.busy }
        XCTAssertEqual(events, ["held started", "held ended finished"])
    }

    func testTransientPartEndedErrorRetriesAndAdvancesToNextPart() async throws {
        let player = Output()
        var partAttempts = 0
        var events: [String] = []
        let playback = Playback(player: player, fetchPart: { _, part in
            Data("part \(part ?? 0)".utf8)
        }, report: { id, event in
            events.append([id, event.type, event.outcome].compactMap { $0 }.joined(separator: " "))
        }, reportPart: { id, receipt in
            partAttempts += 1
            if partAttempts == 1 { throw URLError(.timedOut) }
            if partAttempts == 2 { throw Daemon.ServiceError.http(503) }
            events.append("\(id) part-ended \(receipt.part)")
        }, partWaitMs: 5_000)
        try await playback.apply(.audioPart(id: "long", durationMs: 500, part: 1, last: false))
        try await waitFor { events == ["long started"] }
        player.ended?("finished")
        try await waitFor { events == ["long started", "long part-ended 1"] }
        XCTAssertEqual(partAttempts, 3)
        XCTAssertTrue(playback.busy)
        try await playback.apply(.audioPart(id: "long", durationMs: 400, part: 2, last: true))
        try await waitFor { events.count == 3 }
        player.ended?("finished")
        try await waitFor { !playback.busy }
        XCTAssertEqual(events, ["long started", "long part-ended 1", "long started", "long ended finished"])
    }

    func testDefaultPartWaitCoversFullSynthesisRetryWindow() {
        let playback = Playback(player: Output(), fetch: { _ in Data() }, report: { _, _ in })
        XCTAssertEqual(Playback.defaultPartWaitMs, 48_000)
        XCTAssertEqual(playback.partWaitMs, 48_000)
    }

    func testStartedRetriesBoundDuringInterPartWaitAndStopOnAdvancement() async throws {
        let player = Output()
        var startedAttemptsBeforeAwaiting = 0
        var startedAttemptsDuringAwaiting = 0
        var part2StartedCount = 0
        var inAwaitingPart = false
        var partEndedAttempts = 0
        var events: [String] = []
        var failStarted = true
        var firstStartHold: CheckedContinuation<Void, Never>?
        let playback = Playback(player: player, fetchPart: { _, part in
            Data("part \(part ?? 0)".utf8)
        }, report: { id, event in
            if event.type == "started" && failStarted {
                if !inAwaitingPart {
                    startedAttemptsBeforeAwaiting += 1
                    await withCheckedContinuation { continuation in
                        firstStartHold = continuation
                    }
                } else {
                    startedAttemptsDuringAwaiting += 1
                }
                throw Daemon.ServiceError.http(503)
            }
            if event.type == "started" && !failStarted {
                part2StartedCount += 1
            }
            events.append([id, event.type, event.outcome].compactMap { $0 }.joined(separator: " "))
        }, reportPart: { id, receipt in
            partEndedAttempts += 1
            events.append("\(id) part-ended \(receipt.part)")
        }, partWaitMs: 5_000)
        try await playback.apply(.audioPart(id: "long", durationMs: 500, part: 1, last: false))
        try await waitFor { firstStartHold != nil }
        XCTAssertEqual(startedAttemptsBeforeAwaiting, 1)
        // Enter awaitingPart while Part 1's first started request is still in flight, then fail it.
        inAwaitingPart = true
        player.ended?("finished")
        firstStartHold?.resume()
        firstStartHold = nil
        // Under persistent transient failure, reporting must perform exactly 3 started attempts in awaitingPart before part-ended proceeds.
        try await waitFor { partEndedAttempts == 1 }
        XCTAssertEqual(startedAttemptsDuringAwaiting, 3,
            "started retries during awaitingPart must execute exactly the 3 configured attempts under persistent failure")
        // Advancing to Part 2 must not trigger any further Part 1 started retries.
        failStarted = false
        try await playback.apply(.audioPart(id: "long", durationMs: 400, part: 2, last: true))
        try await waitFor { part2StartedCount == 1 }
        try await Task.sleep(for: .milliseconds(250))
        XCTAssertEqual(startedAttemptsBeforeAwaiting, 1)
        XCTAssertEqual(startedAttemptsDuringAwaiting, 3, "no stale Part 1 started retries may occur after advancing to Part 2")
        XCTAssertEqual(part2StartedCount, 1)
        player.ended?("finished")
        try await waitFor { !playback.busy }
        XCTAssertEqual(events, ["long part-ended 1", "long started", "long ended finished"])
    }

    func testAdvancingToNextPartCancelsPendingStartedRetriesWithoutStaleReport() async throws {
        // Case A: Part 2 arrives while Part 1's started retry is sleeping in backoff (with retries still pending).
        let player = Output()
        var part1AttemptsBeforeAdvance = 0
        var startedCallsAfterAdvance = 0
        var partEndedAttempts = 0
        var advancingToPart2 = false
        var events: [String] = []
        let playback = Playback(player: player, fetchPart: { _, part in
            Data("part \(part ?? 0)".utf8)
        }, report: { id, event in
            if event.type == "started" {
                if !advancingToPart2 {
                    part1AttemptsBeforeAdvance += 1
                    throw Daemon.ServiceError.http(503)
                }
                startedCallsAfterAdvance += 1
            }
            events.append([id, event.type, event.outcome].compactMap { $0 }.joined(separator: " "))
        }, reportPart: { id, receipt in
            partEndedAttempts += 1
            events.append("\(id) part-ended \(receipt.part)")
        }, partWaitMs: 5_000)
        try await playback.apply(.audioPart(id: "adv-backoff", durationMs: 500, part: 1, last: false))
        try await waitFor { part1AttemptsBeforeAdvance == 1 }
        player.ended?("finished")
        // Wait for awaiting-part retry #1 (attempt 2 overall); retries #2 and #3 remain pending in backoff.
        try await waitFor { part1AttemptsBeforeAdvance == 2 }
        XCTAssertEqual(partEndedAttempts, 0, "part-ended must not have run while started retries are still pending")
        advancingToPart2 = true
        try await playback.apply(.audioPart(id: "adv-backoff", durationMs: 400, part: 2, last: true))
        try await waitFor { startedCallsAfterAdvance == 1 }
        // Sleep past Part 1's 200 ms + 400 ms retry backoff windows to confirm Part 1's task was cancelled.
        try await Task.sleep(for: .milliseconds(500))
        XCTAssertEqual(part1AttemptsBeforeAdvance, 2)
        XCTAssertEqual(startedCallsAfterAdvance, 1, "only Part 2's single started report may run after advancement")
        XCTAssertEqual(partEndedAttempts, 0, "advancing cancels pending partWait before part-ended runs")
        player.ended?("finished")
        try await waitFor { !playback.busy }
        XCTAssertEqual(events, ["adv-backoff started", "adv-backoff ended finished"])

        // Case B: Part 2 arrives while Part 1's started retry is actively in flight.
        let playerB = Output()
        var inFlightStarted = false
        var inFlightCancelled = false
        var startedAfterAdvanceB = 0
        var advancingB = false
        var eventsB: [String] = []
        let playbackB = Playback(player: playerB, fetchPart: { _, part in
            Data("part \(part ?? 0)".utf8)
        }, report: { id, event in
            if event.type == "started" && !advancingB {
                if !inFlightStarted {
                    inFlightStarted = true
                    do {
                        try await Task.sleep(for: .seconds(5))
                    } catch {
                        inFlightCancelled = true
                        throw error
                    }
                    throw Daemon.ServiceError.http(503)
                }
                throw Daemon.ServiceError.http(503)
            }
            if event.type == "started" && advancingB {
                startedAfterAdvanceB += 1
            }
            eventsB.append([id, event.type, event.outcome].compactMap { $0 }.joined(separator: " "))
        }, reportPart: { id, receipt in
            eventsB.append("\(id) part-ended \(receipt.part)")
        }, partWaitMs: 5_000)
        try await playbackB.apply(.audioPart(id: "adv-inflight", durationMs: 500, part: 1, last: false))
        try await waitFor { inFlightStarted }
        playerB.ended?("finished")
        advancingB = true
        try await playbackB.apply(.audioPart(id: "adv-inflight", durationMs: 400, part: 2, last: true))
        try await waitFor { inFlightCancelled && startedAfterAdvanceB == 1 }
        try await Task.sleep(for: .milliseconds(250))
        XCTAssertTrue(inFlightCancelled, "advancing to Part 2 must cancel an in-flight Part 1 started retry")
        XCTAssertEqual(startedAfterAdvanceB, 1, "no stale Part 1 started report may follow Part 2 advancement")
        playerB.ended?("finished")
        try await waitFor { !playbackB.busy }
        XCTAssertEqual(eventsB, ["adv-inflight started", "adv-inflight ended finished"])
    }

    func testNonRetryablePartEndedRejectionStopsRetryingAndSettlesOnStopDirective() async throws {
        let player = Output()
        var partEndedAttempts = 0
        var events: [String] = []
        let playback = Playback(player: player, fetchPart: { _, part in
            Data("part \(part ?? 0)".utf8)
        }, report: { id, event in
            events.append([id, event.type, event.outcome].compactMap { $0 }.joined(separator: " "))
        }, reportPart: { _, _ in
            partEndedAttempts += 1
            throw Daemon.ServiceError.http(409)
        }, partWaitMs: 5_000)
        try await playback.apply(.audioPart(id: "refused", durationMs: 500, part: 1, last: false))
        try await waitFor { events == ["refused started"] }
        player.ended?("finished")
        try await waitFor { partEndedAttempts == 1 }
        try await Task.sleep(for: .milliseconds(250))
        XCTAssertEqual(partEndedAttempts, 1, "HTTP 409 part-ended rejection must not retry")
        XCTAssertTrue(playback.busy, "job stays held until the daemon stop directive arrives")
        XCTAssertEqual(events, ["refused started"])
        try await playback.apply(.stop(id: "refused"))
        try await waitFor { !playback.busy }
        XCTAssertEqual(partEndedAttempts, 1)
        XCTAssertEqual(events, ["refused started", "refused ended stopped"])
    }

    func testPartEndedRetriesExhaustAtPartWaitDeadlineAndFailJob() async throws {
        let player = Output()
        var partEndedAttempts = 0
        var events: [String] = []
        var awaitingStartedAt: ContinuousClock.Instant?
        var attempt3ElapsedAtStart: Duration?
        var busyAtAttempt3Start = false
        var failedAt: ContinuousClock.Instant?
        let partWaitMs = 500
        let playback = Playback(player: player, fetchPart: { _, part in
            Data("part \(part ?? 0)".utf8)
        }, report: { id, event in
            if event.type == "ended" {
                failedAt = ContinuousClock.now
            }
            events.append([id, event.type, event.outcome].compactMap { $0 }.joined(separator: " "))
        }, reportPart: { _, _ in
            partEndedAttempts += 1
            if partEndedAttempts == 3 {
                attempt3ElapsedAtStart = awaitingStartedAt?.duration(to: .now)
                // Delay this in-flight attempt past the 500 ms partWaitMs deadline (~300 ms + 260 ms > 500 ms).
                try await Task.sleep(for: .milliseconds(260))
            }
            throw Daemon.ServiceError.http(503)
        }, partWaitMs: partWaitMs)
        try await playback.apply(.audioPart(id: "exhaust", durationMs: 500, part: 1, last: false))
        try await waitFor { events == ["exhaust started"] }
        awaitingStartedAt = ContinuousClock.now
        player.ended?("finished")
        // Verify job stays held after attempt 2 and enters attempt 3 before the 500 ms deadline expires.
        try await waitFor { partEndedAttempts == 3 }
        busyAtAttempt3Start = playback.busy
        XCTAssertTrue(busyAtAttempt3Start, "job must remain held while retrying before partWaitMs expires")
        XCTAssertEqual(events, ["exhaust started"], "job must not fail before the partWaitMs deadline")
        let startedAttempt3At = try XCTUnwrap(attempt3ElapsedAtStart)
        XCTAssertGreaterThanOrEqual(startedAttempt3At, .milliseconds(250),
            "attempt 3 must run after the 100 ms + 200 ms exponential backoffs, elapsed=\(startedAttempt3At)")
        XCTAssertLessThan(startedAttempt3At, .milliseconds(partWaitMs),
            "attempt 3 must start before the 500 ms deadline, elapsed=\(startedAttempt3At)")

        try await waitFor { !playback.busy }
        let start = try XCTUnwrap(awaitingStartedAt)
        let end = try XCTUnwrap(failedAt)
        let totalElapsed = start.duration(to: end)
        XCTAssertEqual(partEndedAttempts, 3,
            "once the delayed attempt finishes past partWaitMs, the retry loop must stop without a 4th attempt")
        XCTAssertGreaterThanOrEqual(totalElapsed, .milliseconds(partWaitMs),
            "job must not fail before the configured partWaitMs deadline, elapsed=\(totalElapsed)")
        XCTAssertLessThan(totalElapsed, .milliseconds(1_200),
            "job must fail promptly after the delayed attempt crosses partWaitMs, elapsed=\(totalElapsed)")
        XCTAssertEqual(events, ["exhaust started", "exhaust ended failed"])
        try await Task.sleep(for: .milliseconds(250))
        XCTAssertEqual(partEndedAttempts, 3, "no subsequent retry attempts may run after partWaitMs expires")
    }

    func testPartEndedRetriesStopWhenNextPartOrStopArrives() async throws {
        let player = Output()
        var partEndedAttempts = 0
        var events: [String] = []
        let playback = Playback(player: player, fetchPart: { _, part in
            Data("part \(part ?? 0)".utf8)
        }, report: { id, event in
            events.append([id, event.type, event.outcome].compactMap { $0 }.joined(separator: " "))
        }, reportPart: { _, _ in
            partEndedAttempts += 1
            throw Daemon.ServiceError.http(503)
        }, partWaitMs: 5_000)
        try await playback.apply(.audioPart(id: "advance", durationMs: 500, part: 1, last: false))
        try await waitFor { events == ["advance started"] }
        player.ended?("finished")
        try await waitFor { partEndedAttempts >= 1 }
        // Advancing to Part 2 cancels partWait and stops part-ended retries immediately.
        try await playback.apply(.audioPart(id: "advance", durationMs: 400, part: 2, last: false))
        let afterAdvance = partEndedAttempts
        try await waitFor { events.count == 2 }
        try await Task.sleep(for: .milliseconds(250))
        XCTAssertEqual(partEndedAttempts, afterAdvance, "advancing to Part 2 must stop Part 1 part-ended retries")

        // Entering awaitingPart after Part 2 and receiving stop cancels part-ended retries immediately.
        player.ended?("finished")
        try await waitFor { partEndedAttempts > afterAdvance }
        try await playback.apply(.stop(id: "advance"))
        let afterStop = partEndedAttempts
        try await waitFor { !playback.busy }
        try await Task.sleep(for: .milliseconds(250))
        XCTAssertEqual(partEndedAttempts, afterStop, "stopping must stop pending part-ended retries")
        XCTAssertEqual(events, ["advance started", "advance started", "advance ended stopped"])
    }
}
