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

    private func partsPlayback(_ player: Output, events: @escaping (String) -> Void, partWaitMs: Int = 7000,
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
}
