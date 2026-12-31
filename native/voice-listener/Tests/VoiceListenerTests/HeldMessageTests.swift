import AVFoundation
import XCTest
@testable import VoiceListener

/// One push-to-talk hold is one message. A pause inside the hold ends a recognition phrase only.
final class HeldMessageTests: XCTestCase {
    private let format = AVAudioFormat(standardFormatWithSampleRate: 16_000, channels: 1)!

    private func speech() throws -> [Float] {
        let root = URL(fileURLWithPath: #filePath).deletingLastPathComponent().appending(path: "../../../..")
        let file = try AVAudioFile(forReading: root.appending(path: "test/fixtures/voice/steve-check-the-build.wav"))
        let buffer = try XCTUnwrap(AVAudioPCMBuffer(pcmFormat: file.processingFormat, frameCapacity: AVAudioFrameCount(file.length)))
        try file.read(into: buffer)
        return Array(UnsafeBufferPointer(start: buffer.floatChannelData![0], count: Int(buffer.frameLength)))
    }

    private func microphone(held: Bool, limit: CaptureLimit = .oneMinute, onSpeechStart: @escaping (Int64) -> Void,
                            onSegmentDropped: @escaping SegmentDropped = { _, _ in }) throws -> Microphone {
        let engine = TapFixtureEngine()
        try engine.enableManualRenderingMode(.offline, format: format, maximumFrameCount: 1024)
        XCTAssertTrue(engine.inputNode.setManualRenderingInputPCMFormat(format) { _ in nil })
        engine.connect(engine.inputNode, to: engine.mainMixerNode, format: format)
        return try Microphone(selection: "system-default", held: held, endOfSpeechMs: 800, limit: limit, devices: [], engine: engine,
                              onSpeechStart: onSpeechStart, onSegmentDropped: onSegmentDropped, onQueueFull: {})
    }

    /// Feeds PCM in tap-sized callbacks whose sample positions start at `sample`.
    private func feed(_ mic: Microphone, _ pcm: [Float], at sample: Int) throws {
        for offset in stride(from: 0, to: pcm.count, by: 1024) {
            let count = min(1024, pcm.count - offset)
            let frame = try XCTUnwrap(AVAudioPCMBuffer(pcmFormat: format, frameCapacity: AVAudioFrameCount(count)))
            frame.frameLength = frame.frameCapacity
            pcm.withUnsafeBufferPointer { frame.floatChannelData![0].update(from: $0.baseAddress! + offset, count: count) }
            let position = sample + offset
            mic.consume(frame, at: AVAudioTime(hostTime: AVAudioTime.hostTime(forSeconds: Double(position) / 16_000),
                                               sampleTime: Int64(position), atRate: 16_000))
        }
    }

    func testFormCaptureSharesHeldTapWithOneReleasedMessage() async throws {
        let form = FormAudioFeed(stream: UUID().uuidString, held: true)
        var ordinaryOnsets: [Int64] = []
        let mic = try microphone(held: true, onSpeechStart: { ordinaryOnsets.append($0) })
        mic.installFormFeed(form)
        let phrase = try speech()
        let quiet = Array(repeating: Float.zero, count: 16_000)
        let pcm = phrase + quiet + phrase + quiet + phrase
        try feed(mic, pcm, at: 0)
        let final = mic.stop(releasedAt: Int64(pcm.count / 16))
        form.finish()
        var activity: [FormAudioFeed.Sample] = []
        for await boundary in form.samples { activity.append(boundary) }
        XCTAssertEqual(final.count, 3)
        XCTAssertEqual(ordinaryOnsets.count, 1)
        XCTAssertEqual(Set(activity.map(\.onsetUs)), Set(ordinaryOnsets))
        // The recording itself contains enough trailing quiet for the last pause.
        XCTAssertEqual(activity.map(\.phase), ["start", "pause", "start", "pause", "start", "pause"])
    }

    func testTapGapBetweenHeldPhrasesRetiresPrivateCaptureWithoutChangingOrdinaryRelease() async throws {
        let form = FormAudioFeed(stream: UUID().uuidString, held: true)
        var onsets: [Int64] = []
        let mic = try microphone(held: true, onSpeechStart: { onsets.append($0) })
        mic.installFormFeed(form)
        let phrase = try speech() + Array(repeating: Float.zero, count: 16_000)
        let secondStart = phrase.count + 1600
        try feed(mic, phrase, at: 0)
        try feed(mic, phrase, at: secondStart)
        let final = mic.stop(releasedAt: Int64((secondStart + phrase.count) / 16))
        form.finish()
        var activity: [FormAudioFeed.Sample] = []
        for await sample in form.samples { activity.append(sample) }
        XCTAssertEqual(final.count, 2)
        XCTAssertEqual(onsets.count, 1)
        XCTAssertEqual(final.first?.speechStartHostUs, onsets.first)
        XCTAssertEqual(Set(activity.map(\.onsetUs)), Set(onsets))
        XCTAssertEqual(activity.map(\.phase), ["start", "pause", "invalidated"])
        XCTAssertEqual(activity.map(\.sequence), [1, 2, 3])
    }

    func testFormStreamAttachedBetweenHeldPhrasesWaitsForNextHold() async throws {
        let form = FormAudioFeed(stream: UUID().uuidString, held: true)
        var onsets: [Int64] = []
        let mic = try microphone(held: true, onSpeechStart: { onsets.append($0) })
        let phrase = try speech() + Array(repeating: Float.zero, count: 16_000)
        try feed(mic, phrase, at: 0)
        mic.installFormFeed(form)
        try feed(mic, phrase, at: phrase.count)
        let final = mic.stop(releasedAt: Int64(2 * phrase.count / 16))
        form.finish()
        for await sample in form.samples { XCTFail("A stream attached mid-hold reported \(sample.phase)") }
        XCTAssertEqual(final.count, 2)
        XCTAssertEqual(onsets.count, 1)
        XCTAssertEqual(final.first?.speechStartHostUs, onsets.first)
    }

    func testTapKeepsExactFiveMinuteSpanWhenFinalActiveFrameEndsInQuiet() async throws {
        // Offset onset within the VAD frame so the frame crossing the limit contains both
        // strong speech and quiet. The last audible sample is exactly 300 seconds from onset.
        let lead = 161
        let count = 300 * 16_000
        let clip = try speech()
        let first = try XCTUnwrap(clip.firstIndex { abs($0) > 0.05 })
        let last = try XCTUnwrap(clip.lastIndex { abs($0) > 0.05 })
        let loop = Array(clip[first...last])
        for excess in [0, 1] {
            var drops: [SpeechDrop] = []
            var onsets: [Int64] = []
            let mic = try microphone(held: false, limit: .fiveMinutes, onSpeechStart: { onsets.append($0) },
                                     onSegmentDropped: { _, reason in drops.append(reason) })
            var pcm = Array(repeating: Float.zero, count: lead)
            while pcm.count < lead + count { pcm += loop }
            pcm.removeLast(pcm.count - lead - count)
            pcm.replaceSubrange((pcm.count - 320)..<pcm.count, with: repeatElement(Float(0.4), count: 320 + excess))
            pcm += Array(repeating: 0, count: 16_000)
            try feed(mic, pcm, at: 0)
            mic.stop()
            var received: [Segment] = []
            for await segment in mic.segments { received.append(segment) }
            XCTAssertEqual(onsets, [Int64(lead) * Segment.sampleNs / 1000])
            if excess == 0 {
                XCTAssertEqual(received.count, 1)
                let segment = try XCTUnwrap(received.first)
                let lastVoiced = try XCTUnwrap(segment.samples.lastIndex { abs($0) > SpeechGate.activityFloor })
                XCTAssertEqual(lastVoiced - segment.firstVoicedSample + 1, count)
                XCTAssertEqual(drops, [])
            } else {
                XCTAssertEqual(received.count, 0)
                XCTAssertEqual(drops, [.captureLimit])
            }
        }
    }

    func testNegotiatedMinuteReleasesBothPhrasesAtTheLimitAndDiscardsOnFirstExcessSample() throws {
        let json = #"{"revision":"hold","capture":true,"inputDevice":"system-default","roster":[],"captureSeconds":60}"#
        let directive = try JSONDecoder().decode(Directive.self, from: Data(json.utf8))
        let lead = 161
        let clip = try speech()
        let first = try XCTUnwrap(clip.firstIndex { abs($0) > 0.05 })
        let last = try XCTUnwrap(clip.lastIndex { abs($0) > 0.05 })
        let voiced = Array(clip[first...last])
        let pause = Array(repeating: Float.zero, count: 16_000)
        // A missing interval between phrases still counts from the first onset.
        for missingSamples in [0, 25 * 16_000] {
            let gapStart = lead + voiced.count + pause.count
            let secondStart = gapStart + missingSamples
            for span in [960_000, 960_001] {
                var drops: [SpeechDrop] = []
                var onsets: [Int64] = []
                let mic = try microphone(held: true, limit: directive.limit(fallback: .oneMinute),
                                         onSpeechStart: { onsets.append($0) }, onSegmentDropped: { _, reason in drops.append(reason) })
                let end = lead + span
                var pcm = Array(repeating: Float.zero, count: lead) + voiced + pause + Array(repeating: 0, count: missingSamples)
                while pcm.count < end { pcm += voiced }
                pcm.removeLast(pcm.count - end)
                pcm.replaceSubrange((end - 320)..<end, with: repeatElement(Float(0.4), count: 320))
                pcm += Array(repeating: 0, count: 320)
                try feed(mic, Array(pcm[..<gapStart]), at: 0)
                try feed(mic, Array(pcm[secondStart...]), at: secondStart)
                XCTAssertEqual(onsets, [Int64(lead) * Segment.sampleNs / 1000])
                let phrases = mic.stop(releasedAt: Int64(pcm.count / 16))
                if span == 960_000 {
                    XCTAssertEqual(drops, [])
                    XCTAssertEqual(phrases.count, 2)
                    for (phrase, expected) in zip(phrases, [pcm[lead..<(lead + voiced.count)], pcm[secondStart..<end]]) {
                        let first = try XCTUnwrap(phrase.samples.firstIndex { abs($0) > SpeechGate.activityFloor })
                        let last = try XCTUnwrap(phrase.samples.lastIndex { abs($0) > SpeechGate.activityFloor })
                        XCTAssertTrue(phrase.samples[first...last].elementsEqual(expected), "Release preserves each phrase's PCM in spoken order")
                    }
                } else {
                    XCTAssertTrue(phrases.isEmpty)
                    XCTAssertEqual(drops, [.captureLimit])
                }
            }
        }
    }

    func testHeldSpeechNamesTheHoldByItsFirstOnsetAndDiscardsAHoldThatLostSpeech() {
        let pcm = Array(repeating: Float(0.5), count: 32)
        var hold = HeldSpeech()
        XCTAssertTrue(hold.begin(10))
        XCTAssertFalse(hold.begin(20), "A later phrase of the same hold is not a new message")
        XCTAssertEqual(hold.onset, 10)
        for i in 0..<2 { hold.append(Segment(samples: pcm, startNs: Int64(i) * 4_000_000, capturedAt: 1000, firstVoicedSample: 0)) }
        XCTAssertEqual(hold.finish(at: 100)?.count, 2)
        XCTAssertEqual(hold.drop(), 10, "The first loss settles the hold's one reservation")
        XCTAssertNil(hold.drop(), "Later losses report nothing more")
        XCTAssertNil(hold.finish(at: 100), "A hold missing speech is never delivered in part")
    }

    @MainActor func testCancelledPhraseDecodePropagatesWithoutLoggingOrContinuing() async throws {
        let phrases = (0..<3).map {
            Segment(samples: Array(repeating: 0, count: 8000), startNs: Int64($0) * 1_000_000_000,
                    capturedAt: Int64($0) * 1000, firstVoicedSample: 0)
        }
        let suspended = expectation(description: "second phrase is decoding")
        var resume: CheckedContinuation<Void, Never>?
        var calls: [Int] = []
        var logs: [String] = []
        let hold = Task { @MainActor in
            var cache = PhraseDecodes<Utterance>()
            return try await cache.message(phrases, revision: "hold", log: { logs.append($0) }) { i, phrase in
                calls.append(i)
                if i == 1 {
                    await withCheckedContinuation {
                        resume = $0
                        suspended.fulfill()
                    }
                    throw CaptureError.format
                }
                return Utterance(text: "first", words: [], capturedAt: phrase.capturedAt)
            }
        }
        await fulfillment(of: [suspended], timeout: 2)
        hold.cancel()
        resume?.resume()
        do {
            _ = try await hold.value
            XCTFail("Cancelled hold returned a transcript")
        } catch is CancellationError {}
        XCTAssertEqual(calls, [0, 1])
        // Only the phrase that finished logs its timing. The cancelled one logs neither timing nor failure.
        XCTAssertEqual(logs.count, 1)
        XCTAssertTrue(logs[0].hasPrefix("Voice listener dictation event=phrase-decoded reason=decoded revision=hold phraseIndex=1 phrases=3 priority=33 audioMs=500 decodeMs="))
    }

    /// Native inference can ignore cancellation and return words anyway; that phrase still logs nothing.
    @MainActor func testCancelledPhraseDecodeThatReturnsNormallyLogsNothing() async throws {
        let phrases = (0..<3).map {
            Segment(samples: Array(repeating: 0, count: 8000), startNs: Int64($0) * 1_000_000_000,
                    capturedAt: Int64($0) * 1000, firstVoicedSample: 0)
        }
        let suspended = expectation(description: "second phrase is decoding")
        var resume: CheckedContinuation<Void, Never>?
        var calls: [Int] = []
        var logs: [String] = []
        let hold = Task { @MainActor in
            var cache = PhraseDecodes<Utterance>()
            return try await cache.message(phrases, revision: "hold", log: { logs.append($0) }) { i, phrase in
                calls.append(i)
                if i == 1 {
                    await withCheckedContinuation {
                        resume = $0
                        suspended.fulfill()
                    }
                }
                return Utterance(text: "private\(i)", words: [], capturedAt: phrase.capturedAt)
            }
        }
        await fulfillment(of: [suspended], timeout: 2)
        hold.cancel()
        resume?.resume()
        do {
            _ = try await hold.value
            XCTFail("Cancelled hold returned a transcript")
        } catch is CancellationError {}
        XCTAssertEqual(calls, [0, 1])
        XCTAssertEqual(logs.count, 1)
        XCTAssertTrue(logs[0].contains(" phraseIndex=1 "))
        XCTAssertFalse(logs.joined().contains("private"))
    }

    /// The decode runs in a detached task, which does not inherit cancellation, so the helper must forward it.
    func testCancellingTheCallerCancelsTheDetachedSpeechDecode() async throws {
        let started = expectation(description: "decode started")
        let stopped = expectation(description: "decode saw cancellation")
        let caller = Task {
            try await atSpeechDecodePriority { () async throws -> Int in
                started.fulfill()
                do {
                    try await Task.sleep(for: .seconds(30))
                } catch {
                    stopped.fulfill()
                    throw error
                }
                return 1
            }
        }
        await fulfillment(of: [started], timeout: 2)
        caller.cancel()
        await fulfillment(of: [stopped], timeout: 2)
        do {
            _ = try await caller.value
            XCTFail("Cancelled decode returned a result")
        } catch is CancellationError {}
    }

    @MainActor func testPhraseFailuresPreserveOrderOffsetsAndRedactUnsafeDomains() async throws {
        let phrases = (0..<4).map {
            Segment(samples: Array(repeating: 0, count: $0 == 3 ? 80 : 8000), startNs: Int64($0) * 1_000_000_000,
                    capturedAt: 1234 + Int64($0) * 1000, firstVoicedSample: 0)
        }
        for failed in [[1, 3], [0], [0, 1, 2, 3]] {
            var cache = PhraseDecodes<Utterance>()
            var logs: [String] = []
            let message = try await cache.message(phrases, revision: "hold", log: { logs.append($0) }) { i, phrase in
                if failed.contains(i) {
                    let domain = i == 3 ? "private-marker words" : "Decoder.Test"
                    throw NSError(domain: domain, code: -3, userInfo: [NSLocalizedDescriptionKey: "private words"])
                }
                let word = TimedWord(text: "private\(i)", startMs: 1, endMs: 4)
                return Utterance(text: word.text, words: [word], capturedAt: phrase.capturedAt)
            }
            XCTAssertTrue(cache.hadFailure)
            let kept = phrases.indices.filter { !failed.contains($0) }
            // Each surviving phrase logs its timing, never its words.
            let decoded = logs.filter { $0.contains("event=phrase-decoded") }
            XCTAssertEqual(decoded.map { $0.replacing(#/ decodeMs=\d+$/#, with: "") }, kept.map { i in
                "Voice listener dictation event=phrase-decoded reason=decoded revision=hold" +
                " phraseIndex=\(i + 1) phrases=4 priority=33 audioMs=\(i == 3 ? 5 : 500)"
            })
            XCTAssertEqual(logs.filter { !$0.contains("event=phrase-decoded") }, failed.map { i in
                "Voice listener dictation event=phrase-failed reason=decode-failed revision=hold" +
                " phraseIndex=\(i + 1) phrases=4 audioMs=\(i == 3 ? 5 : 500)" +
                " errorDomain=\(i == 3 ? "unknown" : "Decoder.Test") errorCode=-3 errorType=NSError"
            })
            XCTAssertFalse(logs.joined().contains("private"))
            if kept.isEmpty { XCTAssertNil(message); continue }
            XCTAssertEqual(message?.capturedAt, phrases[0].capturedAt)
            XCTAssertEqual(message?.text, kept.map { "private\($0)" }.joined(separator: " "))
            XCTAssertEqual(message?.words.map(\.startMs), kept.map { Double($0 * 1000 + 1) })
        }
    }

    @MainActor func testClippingKeepsAnUnchangedFailedPhraseCached() async throws {
        let phrases = (0..<3).map {
            Segment(samples: Array(repeating: 0, count: 8000), startNs: Int64($0) * 1_000_000_000,
                    capturedAt: Int64($0) * 1000, firstVoicedSample: 0)
        }
        var cache = PhraseDecodes<Utterance>()
        var logs: [String] = []
        var calls: [Int] = []
        let first = try await cache.message(phrases, revision: "hold", log: { logs.append($0) }) { i, phrase in
            calls.append(i)
            if i == 1 { throw CaptureError.format }
            return Utterance(text: i == 0 ? "first" : "full tail", words: [], capturedAt: phrase.capturedAt)
        }
        XCTAssertEqual(first?.text, "first full tail")
        XCTAssertEqual(logs.filter { $0.contains("event=phrase-failed") }.count, 1)
        XCTAssertTrue(cache.hadFailure)
        let clipped = try await cache.message(phrases.compactMap { $0.through(2200) }, revision: "hold",
                                              log: { logs.append($0) }) { i, phrase in
            calls.append(i)
            XCTAssertEqual(phrase.endedAt, 2200)
            return Utterance(text: "short tail", words: [], capturedAt: phrase.capturedAt)
        }
        XCTAssertEqual(calls, [0, 1, 2, 2])
        XCTAssertEqual(logs.filter { $0.contains("event=phrase-failed") }.count, 1)
        XCTAssertTrue(cache.hadFailure)
        XCTAssertEqual(clipped?.text, "first short tail")
    }

    @MainActor func testClippingRemovesFailedTailAndReusesEmptyPrefix() async throws {
        let phrases = [0, 1].map { Segment(samples: Array(repeating: 0, count: 8000),
                                          startNs: Int64($0) * 1_000_000_000, capturedAt: 0, firstVoicedSample: 0) }
        var cache = PhraseDecodes<Utterance>()
        var logs: [String] = []
        let first = try await cache.message(phrases, revision: "hold", log: { logs.append($0) }) { i, _ in
            if i == 1 { throw CaptureError.format }
            return nil
        }
        XCTAssertNil(first)
        XCTAssertTrue(cache.hadFailure)
        XCTAssertEqual(logs.filter { $0.contains("event=phrase-failed") }.count, 1)

        let prefix = phrases.compactMap { $0.through(1000) }
        XCTAssertEqual(prefix.count, 1)
        let clipped = try await cache.message(prefix, revision: "hold", log: { logs.append($0) }) { _, _ in
            XCTFail("The unchanged empty prefix was already decoded")
            return nil
        }
        XCTAssertNil(clipped)
        XCTAssertFalse(cache.hadFailure)
        XCTAssertEqual(logs.filter { $0.contains("event=phrase-failed") }.count, 1)
    }

    @MainActor func testClippingReplacesOnlyTheFailedTailAndClearsItsFailure() async throws {
        let phrases = [0, 1].map { Segment(samples: Array(repeating: 0, count: 8000),
                                          startNs: Int64($0) * 1_000_000_000, capturedAt: 0, firstVoicedSample: 0) }
        var cache = PhraseDecodes<Utterance>()
        let first = try await cache.message(phrases, revision: "hold", log: { _ in }) { i, _ in
            if i == 1 { throw CaptureError.format }
            return Utterance(text: "kept", words: [], capturedAt: 0)
        }
        XCTAssertEqual(first?.text, "kept")
        let clipped = try await cache.message(phrases.compactMap { $0.through(1200) }, revision: "hold") { i, phrase in
            XCTAssertEqual(i, 1)
            XCTAssertEqual(phrase.endedAt, 1200)
            return Utterance(text: "tail", words: [], capturedAt: 0)
        }
        XCTAssertEqual(clipped?.text, "kept tail")
        XCTAssertFalse(cache.hadFailure)
    }

    func testHeldMessageJoinsPhrasesInSpokenOrderWithTimingsFromTheFirstPhrase() throws {
        func phrase(at seconds: Int64, samples: Int) -> Segment {
            Segment(samples: Array(repeating: 0, count: samples), startNs: seconds * 1_000_000_000, capturedAt: 50_000 + seconds * 1000,
                    firstVoicedSample: 2400)
        }
        let first = phrase(at: 1, samples: 32_000), cough = phrase(at: 3, samples: 8000), second = phrase(at: 5, samples: 24_000)
        let before = Utterance(text: "Steve, check the build.", words: [
            TimedWord(text: "Steve,", startMs: 150, endMs: 400), TimedWord(text: "build.", startMs: 1100, endMs: 1400),
        ], capturedAt: first.capturedAt)
        let after = Utterance(text: "Then, bagel, run the tests.", words: [
            TimedWord(text: "Then,", startMs: 150, endMs: 350), TimedWord(text: "tests.", startMs: 1200, endMs: 1500),
        ], capturedAt: second.capturedAt)
        let message = try XCTUnwrap(Utterance.message([(first, before), (cough, nil), (second, after)]))
        XCTAssertEqual(message.text, "Steve, check the build. Then, bagel, run the tests.")
        XCTAssertEqual(message.capturedAt, first.capturedAt)
        XCTAssertEqual(message.words.map(\.text), ["Steve,", "build.", "Then,", "tests."])
        XCTAssertEqual(message.words.map(\.startMs), [150, 1100, 4150, 5200])
        XCTAssertEqual(message.words.map(\.endMs), [400, 1400, 4350, 5500])
        XCTAssertNil(Utterance.message([(first, nil), (cough, nil)]), "A hold that decoded to nothing sends nothing")
        XCTAssertNil(Utterance.message([]))
    }

    func testHeldInboxMessageEncodesOriginalTranscriptAndTimingsAcrossPhrases() throws {
        let first = Segment(samples: [], startNs: 0, capturedAt: 1_000, firstVoicedSample: 0)
        let second = Segment(samples: [], startNs: 500_000_000, capturedAt: 1_500, firstVoicedSample: 0)
        let original = Utterance.Transcript(text: "Buzz", words: [.init(text: "Buzz", startMs: 0, endMs: 150)])
        let address = Utterance(text: "Bzz", words: [.init(text: "Bzz", startMs: 0, endMs: 150)],
                                capturedAt: first.capturedAt, beforeInboxRewrite: original, deferInboxRewrite: true)
        let inbox = Utterance(text: "inbox", words: [.init(text: "inbox", startMs: 20, endMs: 150)], capturedAt: second.capturedAt)
        let message = try XCTUnwrap(Utterance.message([(first, address), (second, inbox)]))
        XCTAssertEqual(message.text, "Bzz inbox")
        let json = try XCTUnwrap(JSONSerialization.jsonObject(with: JSONEncoder().encode(message)) as? [String: Any])
        let before = try XCTUnwrap(json["beforeInboxRewrite"] as? [String: Any])
        XCTAssertEqual(before["text"] as? String, "Buzz inbox")
        let originalWords = try XCTUnwrap(before["words"] as? [[String: Any]])
        XCTAssertEqual(originalWords.compactMap { $0["text"] as? String }, ["Buzz", "inbox"])
        XCTAssertEqual(originalWords.compactMap { $0["startMs"] as? Double }, [0, 520])
        XCTAssertEqual(originalWords.compactMap { $0["endMs"] as? Double }, [150, 650])

        let ordinary = Utterance(text: "check the inbox", words: [], capturedAt: second.capturedAt)
        XCTAssertNil(Utterance.message([(first, address), (second, ordinary)])?.beforeInboxRewrite)
    }

    @MainActor func testHeldInboxAddressCorrectionSurvivesPauseAfterTheRecipient() async throws {
        struct AddressTranscriber: SegmentTranscriber {
            func transcribe(_ segment: Segment, boosting: Never?, separator: String?, wakeWord: String?, deferInboxRewrite: Bool) async throws -> Utterance? {
                if segment.startNs > 0 {
                    return Utterance(text: "check the inbox", words: [
                        .init(text: "check", startMs: 20, endMs: 100),
                        .init(text: "the", startMs: 120, endMs: 160),
                        .init(text: "inbox", startMs: 180, endMs: 330),
                    ], capturedAt: segment.capturedAt)
                }
                let original = Utterance.Transcript(text: "Inbox", words: [.init(text: "Inbox", startMs: 0, endMs: 150)])
                var text = original.text
                var words = original.words
                await Recognizer.applyAddressCorrection("Index", in: 0..<1, roster: ["Index"],
                    deferInboxRewrite: deferInboxRewrite, checkInboxRewrite: { _, _ in false }, text: &text, words: &words)
                return Utterance(text: text, words: words, capturedAt: segment.capturedAt,
                                 beforeInboxRewrite: original, deferInboxRewrite: deferInboxRewrite)
            }
        }

        let token = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        try Data("test".utf8).write(to: token)
        defer { try? FileManager.default.removeItem(at: token) }
        let daemon = Daemon(environment: ["MISSION_VOICE_DAEMON_URL": "http://127.0.0.1",
                                          "MISSION_VOICE_TOKEN_FILE": token.path, "MISSION_VOICE_MODEL_DIR": token.deletingLastPathComponent().path])
        let first = Segment(samples: [], startNs: 0, capturedAt: 1_000, firstVoicedSample: 0)
        let second = Segment(samples: [], startNs: 500_000_000, capturedAt: 1_500, firstVoicedSample: 0)
        let recognizer = AddressTranscriber()
        let hold = Capture("hold", daemon: daemon, held: true)
        let opening = try await hold.transcribe(first, using: recognizer, boosting: nil)
        let body = try await hold.transcribe(second, using: recognizer, boosting: nil)
        let joined = try XCTUnwrap(Utterance.message([(first, opening), (second, body)]))
        XCTAssertEqual(joined.text, "Index check the inbox")
        XCTAssertEqual(joined.words.map(\.text), ["Index", "check", "the", "inbox"])
        XCTAssertEqual(joined.words.map(\.startMs), [0, 520, 620, 680])
        XCTAssertNil(joined.beforeInboxRewrite)

        let standalone = try XCTUnwrap(Utterance.message([(first, opening)]))
        XCTAssertEqual(standalone.beforeInboxRewrite?.text, "Inbox")
        XCTAssertEqual(standalone.beforeInboxRewrite?.words.first?.endMs, 150)
        let automatic = try await Capture("automatic", daemon: daemon).transcribe(first, using: recognizer, boosting: nil)
        XCTAssertEqual(automatic?.text, "Inbox")
    }

    func testAutomaticCorrectionOmitsOriginalUnlessEitherTranscriptCouldOpenInbox() throws {
        let original = Utterance.Transcript(text: "Steave check the inbox", words: [.init(text: "Steave", startMs: 0, endMs: 150)])
        let corrected = Utterance(text: "Steve check the inbox", words: [.init(text: "Steve", startMs: 0, endMs: 150)],
                                  capturedAt: 1_000, beforeInboxRewrite: original)
        XCTAssertNil(corrected.beforeInboxRewrite)
        let json = try XCTUnwrap(JSONSerialization.jsonObject(with: JSONEncoder().encode(corrected)) as? [String: Any])
        XCTAssertEqual(json["text"] as? String, "Steve check the inbox")
        XCTAssertNil(json["beforeInboxRewrite"])

        let prefix = Utterance.Transcript(text: "Buzz inbox", words: [])
        let command = Utterance(text: "Bzz inbox", words: [], capturedAt: 1_000, beforeInboxRewrite: prefix)
        XCTAssertEqual(command.beforeInboxRewrite?.text, "Buzz inbox")
    }

    @MainActor func testHeldPreviewDecodesEachCompletedPhraseOnceAndKeepsItsWords() async throws {
        // Phrases start at 0, 1 and 2 seconds; the open phrase grows from one sample to two.
        let words: [String: String] = ["0:1": "Steve, check the build.", "1:1": "Then", "1:2": "Then, bagel, run the tests.", "2:1": ""]
        func phrase(_ second: Int64, _ count: Int = 1) -> Segment {
            Segment(samples: Array(repeating: 0.1, count: count), startNs: second * 1_000_000_000, capturedAt: 0, firstVoicedSample: 0)
        }
        var decoded: [String] = []
        let decode: (Segment) async throws -> String? = { segment in
            let key = "\(segment.startNs / 1_000_000_000):\(segment.samples.count)"
            decoded.append(key)
            return words[key]
        }
        let preview = HeldPreviewText()
        // Speaking again after a pause: the earlier phrase stays in front of the open one.
        var text = try await preview.text(HeldPreview(onset: 5, completed: [phrase(0)], open: phrase(1)), decode: decode)
        XCTAssertEqual(text, "Steve, check the build. Then")
        text = try await preview.text(HeldPreview(onset: 5, completed: [phrase(0)], open: phrase(1, 2)), decode: decode)
        XCTAssertEqual(text, "Steve, check the build. Then, bagel, run the tests.")
        // Quiet: every phrase is complete, and the first is still not decoded again.
        text = try await preview.text(HeldPreview(onset: 5, completed: [phrase(0), phrase(1, 2), phrase(2)], open: nil), decode: decode)
        XCTAssertEqual(text, "Steve, check the build. Then, bagel, run the tests.")
        XCTAssertEqual(decoded, ["0:1", "1:1", "1:2", "1:2", "2:1"])
    }

    func testHeldMicrophoneReportsOneOnsetAndReleasesEveryPhraseOfTheHold() throws {
        let speech = try speech()
        let quiet = Array(repeating: Float(0), count: 16_000) // Longer than the 800 ms phrase boundary.
        var onsets: [Int64] = []
        let mic = try microphone(held: true, onSpeechStart: { onsets.append($0) })
        try feed(mic, speech + quiet + speech + quiet, at: 0)
        let paused = try XCTUnwrap(mic.heldPreview)
        XCTAssertEqual(paused.completed.count, 2)
        XCTAssertNil(paused.open)
        // Speaking again, with the key still down mid-phrase.
        let open = Array(speech.prefix(speech.count / 2))
        try feed(mic, open, at: 2 * (speech.count + quiet.count))
        let speaking = try XCTUnwrap(mic.heldPreview)
        XCTAssertEqual(speaking.completed.count, 2)
        XCTAssertNotNil(speaking.open, "The phrase after the pause previews with the ones before it")
        XCTAssertEqual(onsets.count, 1, "Pauses inside a hold start no new message")
        XCTAssertEqual(speaking.onset, onsets.first)

        let release = Int64((2 * (speech.count + quiet.count) + open.count) / 16)
        let phrases = mic.stop(releasedAt: release)
        XCTAssertEqual(phrases.count, 3)
        XCTAssertEqual(phrases.first?.speechStartHostUs, onsets.first, "The message is named by the hold's first onset")
        XCTAssertEqual(phrases.map(\.startNs), phrases.map(\.startNs).sorted())
        XCTAssertLessThanOrEqual(try XCTUnwrap(phrases.last).endedAt, release)
    }

    @MainActor func testHandoffReleasesTapAndKeepsBufferedSpeechBeforeTheFinalCallback() throws {
        let mic = try microphone(held: true, onSpeechStart: { _ in })
        let pcm = try speech()
        let prefix = Array(pcm.prefix(pcm.count / 2))
        try feed(mic, prefix, at: 0)
        let onset = try XCTUnwrap(mic.heldPreview?.open?.speechStartHostUs)
        let lastFrameMs = Int64((prefix.count + 15) / 16)
        let release = lastFrameMs + 100
        mic.whenCaptured(through: release) { XCTFail("Handoff already finished this input") }
        let phrases = mic.stop(releasedAt: release, handoff: true)
        XCTAssertFalse(mic.isRunning)
        XCTAssertEqual(phrases.count, 1)
        XCTAssertEqual(phrases.first?.speechStartHostUs, onset)
        XCTAssertLessThanOrEqual(try XCTUnwrap(phrases.first).endedAt, lastFrameMs)
    }

    func testAlwaysOnMicrophoneStillReportsEveryPhrase() throws {
        let speech = try speech()
        let quiet = Array(repeating: Float(0), count: 16_000)
        var onsets: [Int64] = []
        let mic = try microphone(held: false, onSpeechStart: { onsets.append($0) })
        defer { mic.stop() }
        try feed(mic, speech + quiet + speech + quiet, at: 0)
        XCTAssertEqual(onsets.count, 2, "Each automatic utterance keeps its own onset")
        XCTAssertNil(mic.heldPreview)
    }

    /// A valid first phrase, then a second phrase of continuous speech past the one-minute phrase limit.
    private func holdPastThePhraseLimit(seconds: Int, onSpeechStart: @escaping (Int64) -> Void,
                                        onSegmentDropped: @escaping SegmentDropped) throws -> (Microphone, end: Int) {
        let speech = try speech()
        let quiet = Array(repeating: Float(0), count: 16_000)
        // The clip's own voiced span, repeated back to back, never pauses long enough to end the phrase.
        let first = try XCTUnwrap(speech.firstIndex { abs($0) > SpeechGate.activityFloor })
        let last = try XCTUnwrap(speech.lastIndex { abs($0) > SpeechGate.activityFloor })
        let voiced = Array(speech[first...last])
        var long: [Float] = []
        while long.count < seconds * 16_000 { long += voiced }
        let mic = try microphone(held: true, onSpeechStart: onSpeechStart, onSegmentDropped: onSegmentDropped)
        try feed(mic, speech + quiet, at: 0)
        try feed(mic, long, at: speech.count + quiet.count)
        return (mic, speech.count + quiet.count + long.count)
    }

    func testAHeldPhrasePastTheCaptureLimitDiscardsTheWholeHoldAndReportsTheLimitOnce() throws {
        // 64 seconds: the limit is passed and its two-second key-up grace ends while the key is still down.
        var onsets: [Int64] = []
        var dropped: [(Int64, SpeechDrop)] = []
        let (mic, end) = try holdPastThePhraseLimit(seconds: 64, onSpeechStart: { onsets.append($0) },
                                                    onSegmentDropped: { dropped.append(($0, $1)) })
        XCTAssertEqual(onsets.count, 1, "The over-limit phrase belongs to the hold that the first phrase opened")
        XCTAssertEqual(dropped.map(\.0), onsets, "The limit settles the hold's own onset")
        XCTAssertEqual(dropped.map(\.1), [.captureLimit], "and reports the capture limit, once")
        XCTAssertNil(mic.heldPreview, "A hold that lost speech previews nothing more")
        XCTAssertEqual(mic.stop(releasedAt: Int64(end / 16)).count, 0, "Release delivers none of the hold, not even its first phrase")
        XCTAssertEqual(dropped.count, 1)
    }

    func testKeyUpAfterTheCaptureLimitDiscardsTheWholeHoldAndReportsTheLimitOnce() throws {
        // 61 seconds: key-up comes after the first excess sample but inside the grace period, so release decides.
        var onsets: [Int64] = []
        var dropped: [(Int64, SpeechDrop)] = []
        let (mic, end) = try holdPastThePhraseLimit(seconds: 61, onSpeechStart: { onsets.append($0) },
                                                    onSegmentDropped: { dropped.append(($0, $1)) })
        XCTAssertTrue(dropped.isEmpty, "Key-up may still fall inside the limit")
        XCTAssertEqual(mic.stop(releasedAt: Int64(end / 16)).count, 0)
        XCTAssertEqual(onsets.count, 1)
        XCTAssertEqual(dropped.map(\.0), onsets)
        XCTAssertEqual(dropped.map(\.1), [.captureLimit])
    }

    func testGapDuringUnfinishedSpeechPreservesTheConfiguredHoldDeadline() throws {
        let limit = try XCTUnwrap(CaptureLimit(configuredSeconds: 60))
        var drops: [SpeechDrop] = []
        let mic = try microphone(held: true, limit: limit, onSpeechStart: { _ in },
                                 onSegmentDropped: { _, reason in drops.append(reason) })
        let clip = try speech()
        let first = try XCTUnwrap(clip.firstIndex { abs($0) > 0.05 })
        let last = try XCTUnwrap(clip.lastIndex { abs($0) > 0.05 })
        let voiced = clip[first...last]
        let gapStart = 59 * 16_000
        var phrase: [Float] = []
        while phrase.count < gapStart { phrase += voiced }
        try feed(mic, Array(phrase.prefix(gapStart)), at: 0)
        XCTAssertEqual(try XCTUnwrap(mic.heldPreview?.open).speechStartHostUs, 0)

        // Skip 100 ms with the phrase open. Then give the replacement detector
        // 800 ms of quiet to end its discard before the next speech starts.
        let afterGap = gapStart + 1600
        let quiet = Array(repeating: Float.zero, count: 12_800)
        try feed(mic, quiet, at: afterGap)
        let resumed = afterGap + quiet.count
        try feed(mic, Array(voiced.prefix(limit.samples - resumed)), at: resumed)
        XCTAssertEqual(try XCTUnwrap(mic.heldPreview?.open).speechStartHostUs, 59_900_000)
        XCTAssertTrue(drops.isEmpty)

        // Key-up is still within the interrupted phrase's two-second recovery window.
        // Losing the deadline would report an interruption instead of the limit.
        let excess = Array(voiced.dropFirst(limit.samples - resumed).prefix(3200))
        try feed(mic, excess, at: limit.samples)
        XCTAssertTrue(mic.heldPreview?.open == nil, "The replacement phrase crossed the original deadline")
        XCTAssertTrue(drops.isEmpty)
        XCTAssertTrue(mic.stop(releasedAt: Int64((limit.samples + excess.count) / 16)).isEmpty)
        XCTAssertEqual(drops, [.captureLimit])
    }

    func testSpeechLostToAnInputGapDiscardsTheWholeHoldAndSettlesItsOnsetOnce() async throws {
        let speech = try speech()
        let quiet = Array(repeating: Float(0), count: 16_000)
        var onsets: [Int64] = []
        var dropped: [(Int64, SpeechDrop)] = []
        let mic = try microphone(held: true, onSpeechStart: { onsets.append($0) }, onSegmentDropped: { dropped.append(($0, $1)) })
        let form = FormAudioFeed(stream: UUID().uuidString, held: true)
        mic.installFormFeed(form)
        try feed(mic, speech + quiet, at: 0)
        // The second phrase is interrupted by a jump in the input timeline, and speech continues after it.
        let split = speech.count / 2
        try feed(mic, Array(speech.prefix(split)), at: speech.count + quiet.count)
        let resumed = speech.count + quiet.count + split + 3200
        try feed(mic, Array(speech.dropFirst(split)), at: resumed)
        form.finish()
        XCTAssertEqual(onsets.count, 1)
        // Key-up after the gap cannot recover the interrupted speech, so nothing of the hold is delivered.
        let phrases = mic.stop(releasedAt: Int64((resumed + speech.count - split) / 16))
        XCTAssertEqual(phrases.count, 0)
        XCTAssertEqual(dropped.map(\.0), onsets, "The hold's reservation is settled once, under its own onset")
        XCTAssertEqual(dropped.map(\.1), [.interrupted])

        var activity: [FormAudioFeed.Sample] = []
        for await sample in form.samples { activity.append(sample) }
        let start = try XCTUnwrap(activity.first)
        XCTAssertEqual(start.phase, "start")
        XCTAssertEqual(start.onsetUs, try XCTUnwrap(onsets.first))
        let invalidations = activity.filter { $0.phase == "invalidated" }
        XCTAssertEqual(invalidations.count, 1)
        let invalidation = try XCTUnwrap(invalidations.first)
        XCTAssertEqual(invalidation.onsetUs, start.onsetUs)
        XCTAssertEqual(invalidation.stream, start.stream)
        XCTAssertEqual(activity.map(\.sequence), Array(1...activity.count))
        XCTAssertEqual(activity.last?.phase, "invalidated", "The gap retires the open capture with the next sequence")
    }
}
