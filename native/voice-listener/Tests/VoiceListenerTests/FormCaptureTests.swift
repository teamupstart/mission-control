import XCTest
@testable import VoiceListener

final class FormCaptureTests: XCTestCase {
    @MainActor func testHiddenPreviewsUseTheClassifiedPCMEndInHostMicroseconds() async throws {
        try await assertPrivatePreviews(overlayEnabled: false)
    }

    @MainActor func testPrivateWordsArriveWhileTheFirstDisplayPreviewWaitsForReadiness() async throws {
        try await assertPrivatePreviews(overlayEnabled: true)
    }

    @MainActor private func assertPrivatePreviews(overlayEnabled: Bool) async throws {
        let feed = FormAudioFeed(stream: UUID().uuidString, held: false)
        var gate = SpeechGate()
        let frame = Array(repeating: Float(0.25), count: 320)
        let frameNs = Int64(frame.count) * Segment.sampleNs
        let startNs: Int64 = 1_234_567_890
        let unixAtHostZero: Int64 = 1_750_000_000_000
        var onset: Int64?
        var previews: [Segment] = []
        for i: Int64 in 1...2 {
            let endNs = startNs + i * frameNs
            XCTAssertNil(gate.feed(frame, active: true, endNs: endNs,
                                   toUnixMs: { unixAtHostZero + $0 / 1_000_000 },
                                   onSpeechStart: { onset = $0 }))
            feed.frame(from: (endNs - frameNs) / 1000, through: endNs / 1000,
                       voiceUs: (endNs - frameNs) / 1000, newOnsetUs: i == 1 ? onset : nil)
            previews.append(try XCTUnwrap(gate.preview))
        }
        XCTAssertEqual(previews.map(\.capturedAt), Array(repeating: unixAtHostZero + startNs / 1_000_000, count: 2))
        XCTAssertEqual(previews.map(\.endedAt), [1255, 1275], "Release edges keep their existing millisecond rounding")
        var words: [FormAudioFeed.Sample] = []
        let collectWords = Task { @MainActor in
            for await sample in feed.samples where sample.phase == "words" { words.append(sample) }
        }
        var overlayWords: [String] = []
        var step = 0
        await runTranscriptPreview(isRunning: { step < previews.count },
                                   snapshot: { step < previews.count ? previews[step] : nil }, pendingOnset: { nil },
                                   decode: { _ in step == 0 ? "the draft" : "the correction" },
                                   report: { phase, _, text in
                                       if phase == "words", let text { overlayWords.append(text) }
                                       return overlayEnabled
                                   },
                                   firstPreviewReady: { _ in !overlayEnabled || step > 0 },
                                   formFeed: { feed },
                                   pause: {
                                       let timeout = ContinuousClock.now + .seconds(1)
                                       let expectOverlay = overlayEnabled && step == 1
                                       while (words.count <= step || (expectOverlay && overlayWords.last != "the correction")),
                                             ContinuousClock.now < timeout {
                                           await Task.yield()
                                       }
                                       if step == 0 {
                                           XCTAssertEqual(words.map(\.text), ["the draft"], "Private words arrive before display readiness")
                                           XCTAssertTrue(overlayWords.isEmpty, "The overlay has no words before display readiness")
                                       }
                                       step += 1
                                   })
        feed.finish()
        await collectWords.value
        XCTAssertEqual(words.map(\.text), ["the draft", "the correction"])
        XCTAssertEqual(words.map(\.atUs), [1_254_567, 1_274_567])
        XCTAssertEqual(Set(words.map(\.onsetUs)), [startNs / 1000])
        XCTAssertEqual(overlayWords, overlayEnabled ? ["the correction"] : [])
    }

    func testHeldPausesUseClassifiedQuietAndKeepTheFirstOnset() async {
        let feed = FormAudioFeed(stream: UUID().uuidString, held: true)
        let first: Int64 = 1_005_000
        var through: Int64 = 1_000_000
        func frame(voiced: Bool, onset: Int64? = nil) {
            let start = through
            through += 20_000
            feed.frame(from: start, through: through, voiceUs: voiced ? (onset ?? start) : nil, newOnsetUs: onset)
        }
        frame(voiced: true, onset: first)
        // A long stretch with unchanged recognition still has uninterrupted speech.
        for _ in 0..<600 { frame(voiced: true) }
        let firstEnd = through
        for _ in 0..<25 { frame(voiced: false) }
        feed.words("the draft", onset: first, atUs: through)
        for _ in 0..<30 { frame(voiced: false) }
        let resume = through + 3_000
        frame(voiced: true, onset: resume)
        let secondEnd = through
        for _ in 0..<50 { frame(voiced: false) }
        feed.finish()

        var events: [FormAudioFeed.Sample] = []
        for await sample in feed.samples { events.append(sample) }
        XCTAssertEqual(events.map(\.phase), ["start", "words", "pause", "start", "pause"])
        XCTAssertEqual(events.map(\.sequence), [1, 2, 3, 4, 5])
        XCTAssertEqual(events.map(\.onsetUs), Array(repeating: first, count: 5))
        XCTAssertEqual(events.map(\.atUs), [first, firstEnd + 500_000, firstEnd + 750_000, resume, secondEnd + 750_000])
    }

    func testCoverageRequiresProcessedFramesAndAnAcceptedPreDeadlineStart() async throws {
        let feed = FormAudioFeed(stream: UUID().uuidString, held: false)
        let check = FormCaptureCheck(id: UUID().uuidString, revision: "capture", openedUs: 100_000, deadlineUs: 120_000)
        feed.frame(from: 80_000, through: 100_000, voiceUs: nil, newOnsetUs: nil)
        XCTAssertNil(feed.coverage(for: check))
        feed.frame(from: 100_000, through: 120_000, voiceUs: 101_000, newOnsetUs: 101_000)
        XCTAssertNil(feed.coverage(for: check), "An unacknowledged start cannot prove quiet")
        var samples = feed.samples.makeAsyncIterator()
        let onset = await samples.next()
        await feed.report(try XCTUnwrap(onset)) { _ in true }
        XCTAssertEqual(feed.coverage(for: check), FormAudioCoverage(fromUs: 80_000, throughUs: 120_000))

        feed.interrupt()
        feed.frame(from: 180_000, through: 200_000, voiceUs: nil, newOnsetUs: nil)
        XCTAssertNil(feed.coverage(for: check), "An audio gap retires the previous watermark")
    }

    func testLostStartAndInvalidationKeepLaterCoverageUnavailableUntilCleanupIsAcknowledged() async throws {
        let feed = FormAudioFeed(stream: UUID().uuidString, held: false)
        let start = hostTimeUs() + 10_000_000
        let onset = start + 1_000
        func check(_ opened: Int64, _ deadline: Int64) -> FormCaptureCheck {
            FormCaptureCheck(id: UUID().uuidString, revision: "capture", openedUs: opened, deadlineUs: deadline)
        }
        feed.frame(from: start, through: start + 20_000, voiceUs: onset, newOnsetUs: onset)
        var samples = feed.samples.makeAsyncIterator()
        let sample = await samples.next()
        var reports: [FormAudioFeed.Sample] = []
        await feed.report(try XCTUnwrap(sample)) { reports.append($0); return false }
        feed.settled(onset: onset)

        feed.frame(from: start + 20_000, through: start + 40_000, voiceUs: nil, newOnsetUs: nil)
        let first = check(start + 30_000, start + 40_000)
        XCTAssertNil(feed.coverage(for: first), "Quiet audio cannot clear an unacknowledged invalidation")
        await feed.retryInvalidation(for: first) { reports.append($0); return false }

        feed.frame(from: start + 40_000, through: start + 60_000, voiceUs: nil, newOnsetUs: nil)
        let second = check(start + 50_000, start + 60_000)
        XCTAssertNil(feed.coverage(for: second), "A refused retry keeps the invalidation pending")
        await feed.retryInvalidation(for: second) { reports.append($0); return true }
        XCTAssertNil(feed.coverage(for: second), "The retry window began before cleanup was confirmed")

        feed.frame(from: start + 60_000, through: start + 80_000, voiceUs: nil, newOnsetUs: nil)
        let recovered = check(start + 70_000, start + 80_000)
        XCTAssertEqual(feed.coverage(for: recovered), FormAudioCoverage(fromUs: start + 60_000, throughUs: start + 80_000))
        XCTAssertEqual(reports.map(\.phase), ["start", "invalidated", "invalidated", "invalidated"])
        XCTAssertEqual(reports.map(\.sequence), [1, 2, 2, 2])
        XCTAssertEqual(Set(reports.map(\.onsetUs)), [onset])
    }

    func testOverflowRetiresThePartialCaptureAndReportingResumesOnTheSameFeed() async throws {
        let feed = FormAudioFeed(stream: UUID().uuidString, held: false)
        let affected = FormCaptureCheck(id: UUID().uuidString, revision: "capture", openedUs: 0, deadlineUs: 80_000)
        feed.frame(from: 0, through: 20_000, voiceUs: 1_000, newOnsetUs: 1_000)
        var samples = feed.samples.makeAsyncIterator()
        var posted: [FormAudioFeed.Sample] = []
        func reportNext() async throws {
            let next = await samples.next()
            await feed.report(try XCTUnwrap(next)) { posted.append($0); return true }
        }
        try await reportNext()
        for i in 1...65 { feed.words("draft \(i)", onset: 1_000, atUs: 1_000 + Int64(i)) }
        XCTAssertTrue(feed.reportingFailed(for: affected))
        XCTAssertNil(feed.coverage(for: affected))
        // A second capture opens during backpressure. Losing its start must
        // suppress its later words even after the queue has room.
        feed.frame(from: 20_000, through: 40_000, voiceUs: 21_000, newOnsetUs: 21_000)
        for _ in 0..<64 { try await reportNext() }
        XCTAssertEqual(posted.map(\.sequence), Array(1...66))
        XCTAssertEqual(posted.first?.phase, "start")
        XCTAssertEqual(posted.last?.phase, "invalidated")
        XCTAssertEqual(Set(posted.map(\.onsetUs)), [1_000])
        feed.words("must not arrive without a start", onset: 21_000, atUs: 40_000)

        feed.frame(from: 40_000, through: 60_000, voiceUs: 41_000, newOnsetUs: 41_000)
        feed.frame(from: 60_000, through: 80_000, voiceUs: 60_000, newOnsetUs: nil)
        feed.words("the draft", onset: 41_000, atUs: 60_000)
        feed.words("the correction", onset: 41_000, atUs: 80_000)
        feed.frame(from: 80_000, through: 830_000, voiceUs: nil, newOnsetUs: nil)
        feed.finish()
        while let sample = await samples.next() {
            await feed.report(sample) { posted.append($0); return true }
        }
        let recovered = posted.dropFirst(66)
        XCTAssertEqual(recovered.map(\.phase), ["start", "words", "words", "pause"])
        XCTAssertEqual(recovered.map(\.sequence), [1, 2, 3, 4])
        XCTAssertEqual(recovered.compactMap(\.text), ["the draft", "the correction"])
        XCTAssertEqual(Set(recovered.map(\.onsetUs)), [41_000])
        XCTAssertEqual(Set(posted.map(\.stream)), [feed.stream])
        XCTAssertTrue(feed.reportingFailed(for: affected))
        let fresh = FormCaptureCheck(id: UUID().uuidString, revision: "capture", openedUs: 61_000, deadlineUs: 830_000)
        XCTAssertEqual(feed.coverage(for: fresh), FormAudioCoverage(fromUs: 60_000, throughUs: 830_000))
    }

    func testOverflowDroppingAStartSkipsItsCaptureAndKeepsLaterCoverageAvailable() async throws {
        let feed = FormAudioFeed(stream: UUID().uuidString, held: false)
        feed.frame(from: 0, through: 20_000, voiceUs: 1_000, newOnsetUs: 1_000)
        for i in 1...63 { feed.words("draft \(i)", onset: 1_000, atUs: 1_000 + Int64(i)) }
        let unseen: Int64 = 21_000
        let affected = FormCaptureCheck(id: UUID().uuidString, revision: "capture", openedUs: 20_000, deadlineUs: 40_000)
        // The queue is exactly full. The new capture's sequence-1 start is the first drop.
        feed.frame(from: 20_000, through: 40_000, voiceUs: unseen, newOnsetUs: unseen)
        XCTAssertTrue(feed.reportingFailed(for: affected))
        XCTAssertNil(feed.coverage(for: affected))

        var samples = feed.samples.makeAsyncIterator()
        var posted: [FormAudioFeed.Sample] = []
        for _ in 0..<64 {
            let next = await samples.next()
            await feed.report(try XCTUnwrap(next)) { posted.append($0); return true }
        }
        XCTAssertEqual(posted.map(\.sequence), Array(1...64))
        XCTAssertEqual(Set(posted.map(\.onsetUs)), [1_000])
        XCTAssertFalse(posted.contains { $0.phase == "invalidated" })
        feed.words("words for the unseen capture", onset: unseen, atUs: 40_000)
        feed.frame(from: 40_000, through: 790_000, voiceUs: nil, newOnsetUs: nil)
        XCTAssertTrue(feed.reportingFailed(for: affected))

        let next: Int64 = 791_000
        feed.frame(from: 790_000, through: 810_000, voiceUs: next, newOnsetUs: next)
        feed.frame(from: 810_000, through: 830_000, voiceUs: 810_000, newOnsetUs: nil)
        feed.words("a new draft", onset: next, atUs: 830_000)
        feed.finish()
        while let sample = await samples.next() {
            await feed.report(sample) { posted.append($0); return true }
        }
        let recovered = posted.dropFirst(64)
        XCTAssertEqual(recovered.map(\.phase), ["start", "words"])
        XCTAssertEqual(recovered.map(\.sequence), [1, 2])
        XCTAssertEqual(Set(recovered.map(\.onsetUs)), [next])
        XCTAssertEqual(Set(posted.map(\.stream)), [feed.stream])
        XCTAssertNil(feed.coverage(for: affected))
        let fresh = FormCaptureCheck(id: UUID().uuidString, revision: "capture", openedUs: 810_000, deadlineUs: 830_000)
        XCTAssertEqual(feed.coverage(for: fresh), FormAudioCoverage(fromUs: 810_000, throughUs: 830_000))
    }

    func testQuietOutlastsTheOrdinaryBoundaryWhileFinalRecognitionIsPending() async {
        let feed = FormAudioFeed(stream: UUID().uuidString, held: false)
        let check = FormCaptureCheck(id: UUID().uuidString, revision: "capture", openedUs: 0, deadlineUs: 20_000)
        feed.frame(from: 0, through: 20_000, voiceUs: nil, newOnsetUs: nil)
        XCTAssertEqual(feed.coverage(for: check), FormAudioCoverage(fromUs: 0, throughUs: 20_000))
        feed.frame(from: 20_000, through: 40_000, voiceUs: 24_000, newOnsetUs: 24_000)
        for i: Int64 in 2..<60 {
            feed.frame(from: i * 20_000, through: (i + 1) * 20_000, voiceUs: nil, newOnsetUs: nil)
            if (i + 1) * 20_000 == 540_000 { feed.endPhrase() }
        }
        feed.finish()
        var samples: [FormAudioFeed.Sample] = []
        for await sample in feed.samples { samples.append(sample) }
        XCTAssertEqual(samples.map(\.phase), ["start", "pause"])
        XCTAssertEqual(samples.last?.atUs, 790_000)
        XCTAssertEqual(Set(samples.map(\.onsetUs)), [24_000])
    }

    func testPauseEmitsOnTheFrameThatReachesExactly750MillisecondsOfQuiet() async {
        for reachesThreshold in [false, true] {
            let feed = FormAudioFeed(stream: UUID().uuidString, held: false)
            let voiceEnd: Int64 = 20_000
            let boundary = voiceEnd + 750_000
            feed.frame(from: 0, through: voiceEnd, voiceUs: 1_000, newOnsetUs: 1_000)
            feed.frame(from: voiceEnd, through: boundary - 1, voiceUs: nil, newOnsetUs: nil)
            if reachesThreshold {
                feed.frame(from: boundary - 1, through: boundary, voiceUs: nil, newOnsetUs: nil)
            }
            feed.finish()
            var pauses: [Int64] = []
            for await sample in feed.samples where sample.phase == "pause" { pauses.append(sample.atUs) }
            XCTAssertEqual(pauses, reachesThreshold ? [boundary] : [])
        }
    }

    func testFinalThatSettlesBeforeTheFormPauseDoesNotReopen() async {
        let feed = FormAudioFeed(stream: UUID().uuidString, held: false)
        feed.frame(from: 0, through: 20_000, voiceUs: 4_000, newOnsetUs: 4_000)
        feed.endPhrase()
        feed.settled(onset: 4_000)
        for i: Int64 in 1..<60 {
            feed.frame(from: i * 20_000, through: (i + 1) * 20_000, voiceUs: nil, newOnsetUs: nil)
        }
        feed.finish()
        var phases: [String] = []
        for await sample in feed.samples { phases.append(sample.phase) }
        XCTAssertEqual(phases, ["start"])
    }

    func testEnrollmentDuringAnOpenPhraseCannotProveQuiet() {
        let feed = FormAudioFeed(stream: UUID().uuidString, held: false)
        feed.attachedDuringSpeech()
        feed.frame(from: 0, through: 20_000, voiceUs: 0, newOnsetUs: nil)
        let check = FormCaptureCheck(id: UUID().uuidString, revision: "capture", openedUs: 0, deadlineUs: 20_000)
        XCTAssertNil(feed.coverage(for: check))
    }
}
