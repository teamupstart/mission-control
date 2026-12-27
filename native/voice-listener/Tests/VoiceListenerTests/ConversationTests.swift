import AVFoundation
import XCTest
@testable import VoiceListener

private func tone(_ frequency: Double, _ gain: Float = 0.12) -> [Float] {
    (0..<320).map { gain * Float(sin(2 * Double.pi * frequency * Double($0) / 16_000)) }
}

final class ConversationTests: XCTestCase {
    private let origin: Int64 = 1_000_000
    private func end(_ frame: Int) -> Int64 { origin * 1000 + Int64(frame + 1) * 20_000_000 }

    func testNoRouteQualifiedOnSyntheticResults() {
        XCTAssertNil(Microphone.qualifiedRoute())
    }

    func testEchoTailUsesOnlySamplesPlayedBeforeStop() {
        var audio = ConversationAudio(overlap: true)
        let unplayed = tone(700)
        let last = Array(tone(200).prefix(160))
        let reference = Array(repeating: Float.zero, count: 1440) + last + Array(repeating: unplayed, count: 8).flatMap { $0 }
        audio.playback(reference, startedUs: origin)
        audio.stopped(at: origin + 100_000)

        // At 220 ms a matching future frame must survive. A 150 ms room delay
        // puts the last 10 ms of actual playback in the next microphone frame.
        let silence = tone(0)
        _ = audio.filter(unplayed, endNs: end(11)) { input in
            XCTAssertEqual(input, unplayed)
            return false
        }
        _ = audio.filter(last + silence.suffix(160), endNs: end(12)) { input in
            XCTAssertEqual(input, silence)
            return false
        }
    }

    func testPlaybackReferenceAndNearEndOnsetRetainSoftLead() {
        var audio = ConversationAudio(overlap: true)
        let reference = (0..<25).flatMap { tone(220 + Double($0) * 10, 0.03) }
        let threshold: ([Float]) -> Bool = { $0.contains { abs($0) > 0.04 } }
        XCTAssertTrue(audio.filter(tone(130), endNs: end(0), voiced: threshold).isEmpty)
        audio.playback(reference, startedUs: origin)
        for i in 0..<16 {
            let echo = reference[(i*320)..<(i*320+320)].map { $0 * -2 }
            XCTAssertTrue(audio.filter(echo, endNs: end(i), voiced: threshold).isEmpty)
        }
        let soft = tone(190, 0.01)
        XCTAssertTrue(audio.filter(soft, endNs: end(16), voiced: threshold).isEmpty)
        var frames: [ConversationAudio.Frame] = []
        for i in 17..<23 {
            let mix = zip(tone(125 + Double(i-17) * 10), reference[(i*320)..<(i*320+320)]).map(+)
            frames += audio.filter(mix, endNs: end(i), voiced: threshold)
        }
        XCTAssertEqual(frames.count, 23)
        XCTAssertEqual(frames.first(where: { $0.active })?.endNs, end(16))
        XCTAssertTrue(frames.contains { $0.pcm == soft })
        XCTAssertEqual(audio.closeAtUs, audio.lastVoiceUs.map { $0 + 2_500_000 })
    }

    func testSpeechThatEndsDuringFetchCannotTriggerPlaybackInterruption() {
        var audio = ConversationAudio(overlap: true)
        for i in 0..<30 {
            XCTAssertTrue(audio.filter(tone(145 + Double(i % 6) * 9), endNs: end(i), voiced: { _ in true }).isEmpty)
        }
        audio.playback([], startedUs: end(29) / 1000)
        for i in 30..<48 {
            XCTAssertTrue(audio.filter(tone(0), endNs: end(i), voiced: { _ in false }).isEmpty)
        }
        XCTAssertNil(audio.lastVoiceUs)
    }

    func testActiveUnpitchedFrameAfterFetchCannotCompletePreStartSpeech() {
        var audio = ConversationAudio(overlap: true)
        for i in 0..<5 {
            XCTAssertTrue(audio.filter(tone(145 + Double(i) * 9), endNs: end(i), voiced: { _ in true }).isEmpty)
        }
        audio.playback([], startedUs: end(4) / 1000)
        // A sharp transient can keep the classifier active after voicing stops.
        var transient = tone(0)
        transient[100] = 0.8
        XCTAssertTrue(audio.filter(transient, endNs: end(5), voiced: { _ in true }).isEmpty)
        XCTAssertNil(audio.lastVoiceUs)
        XCTAssertTrue(audio.filter(tone(0), endNs: end(6), voiced: { _ in false }).isEmpty)
    }

    func testOrdinaryOpeningNeedsFreshPitchAndExpiresAtLeadInLimit() throws {
        var ordinary = ConversationAudio(overlap: false)
        for i in 0..<4 {
            XCTAssertTrue(ordinary.filter(tone(145 + Double(i) * 9), endNs: end(i), voiced: { _ in true }).isEmpty)
        }
        let candidate = try XCTUnwrap(ordinary.candidate(pending: [], pendingStartNs: nil))
        for age in [ConversationTiming.leadInUs, ConversationTiming.leadInUs + 1] {
            var audio = ConversationAudio(overlap: true)
            audio.restoreOpening(candidate)
            let start = origin + age - 60_000
            audio.playback([], startedUs: start)
            var frames: [ConversationAudio.Frame] = []
            for i in 0..<3 {
                XCTAssertTrue(frames.isEmpty)
                frames = audio.filter(tone(155 + Double(i) * 10), endNs: (start + Int64(i + 1) * 20_000) * 1000,
                                      voiced: { _ in true })
            }
            if age == ConversationTiming.leadInUs {
                XCTAssertEqual(frames.first.map { Array($0.pcm.prefix(candidate.samples.count)) }, candidate.samples)
            } else {
                XCTAssertTrue(frames.isEmpty)
                XCTAssertNil(audio.lastVoiceUs)
            }
        }
    }

    func testRecordedSpeechAgainstDelayedPlaybackOnly() async throws {
        let root = URL(fileURLWithPath: #filePath).deletingLastPathComponent().appending(path: "../../../..")
        let file = try AVAudioFile(forReading: root.appending(path: "test/fixtures/voice/steve-check-the-build.wav"))
        let buffer = try XCTUnwrap(AVAudioPCMBuffer(pcmFormat: file.processingFormat, frameCapacity: AVAudioFrameCount(file.length)))
        try file.read(into: buffer)
        let speech = Array(UnsafeBufferPointer(start: buffer.floatChannelData![0], count: Int(buffer.frameLength)))
        let silence = Array(repeating: Float.zero, count: 48_000)
        let echo = Array(silence.prefix(960)) + speech.map { $0 * 0.6 }
        for near in [false, true] {
            let detector = try SpeechSegmenter(endOfSpeechMs: 2500, limit: .fiveMinutes)
            detector.conversation = ConversationAudio(overlap: true)
            detector.conversation?.playback(speech, startedUs: origin)
            let mic = near ? Array(silence.prefix(8000)) + speech : silence
            let mix = zip(echo + silence, mic + silence).map(+)
            let segments = detector.consume(mix, endNs: origin * 1000 + Int64(mix.count) * Segment.sampleNs)
            XCTAssertEqual(segments.count, near ? 1 : 0)
            if near {
                let first = try XCTUnwrap(speech.firstIndex { abs($0) > 0.05 })
                let onset = origin + Int64(first + 8000) * Segment.sampleNs / 1000
                let segment = try XCTUnwrap(segments.first)
                XCTAssertLessThanOrEqual(segment.startedAtHostUs, onset)
                if let models = ProcessInfo.processInfo.environment["MISSION_VOICE_MODEL_DIR"] {
                    let recognizer = try await Recognizer(directory: URL(fileURLWithPath: models))
                    let words = try await recognizer.transcribe(segment, boosting: nil)
                    guard words?.text.lowercased().split(whereSeparator: { !$0.isLetter }) == ["steve", "check", "the", "build"] else {
                        return XCTFail("Local recognition lost words from the mixed fixture")
                    }
                    print("Recorded speech mixed with delayed echo: 1/1 opening words retained by local ASR")
                }
            }
        }
    }

    func testSteadyToneShortBurstAndDigitalSilenceCannotStart() {
        var audio = ConversationAudio(overlap: false)
        for i in 0..<60 {
            let input = i < 40 ? tone(400) : i < 44 ? tone(140 + Double(i)*8) : Array(repeating: 0, count: 320)
            XCTAssertTrue(audio.filter(input, endNs: end(i), voiced: { _ in i < 44 }).isEmpty)
        }
        XCTAssertNil(audio.lastVoiceUs)
    }

    func testSustainedAperiodicNoiseMarkedActiveStillRequiresPitch() {
        var audio = ConversationAudio(overlap: false)
        var seed: UInt32 = 1729
        var activeFrames = 0
        for index in 0..<60 {
            let noise: [Float] = (0..<320).map { _ in
                seed = seed &* 1664525 &+ 1013904223
                return Float(Int32(bitPattern: seed)) / Float(Int32.max) * 0.15
            }
            XCTAssertTrue(audio.filter(noise, endNs: end(index)) { _ in activeFrames += 1; return true }.isEmpty)
        }
        XCTAssertEqual(activeFrames, 60)
        XCTAssertNil(audio.lastVoiceUs)
    }

    func testActiveNoiseCannotExtendOpenTurnButResumedSpeechResetsDeadline() throws {
        var audio = ConversationAudio(overlap: false)
        let detector = try SpeechSegmenter(endOfSpeechMs: 2500)
        detector.conversation = audio
        var seed: UInt32 = 1729
        var starts: [Int64] = []
        var delivered: [Segment] = []
        func feed(_ samples: [Float], _ i: Int) {
            // Force even aperiodic noise active, then compare with the real WebRTC path.
            _ = audio.filter(samples, endNs: end(i), voiced: { _ in true })
            delivered += detector.consume(samples, endNs: end(i)) { starts.append($0) }
        }
        func noise() -> [Float] {
            (0..<320).map { _ in
                seed = seed &* 1664525 &+ 1013904223
                return Float(Int32(bitPattern: seed)) / Float(Int32.max) * 0.15
            }
        }
        for i in 0..<12 { feed(tone(145 + Double(i % 6) * 9), i) }
        let first = try XCTUnwrap(audio.lastVoiceUs)
        audio.complete(lastVoiceUs: first)
        for i in 12..<55 { feed(noise(), i) }
        XCTAssertEqual(audio.lastVoiceUs, first)
        XCTAssertEqual(audio.closeAtUs, first + ConversationTiming.clearUs)
        for i in 55..<65 { feed(tone(150 + Double(i % 6) * 8), i) }
        let resumed = try XCTUnwrap(audio.lastVoiceUs)
        XCTAssertGreaterThan(resumed, first)
        for i in 65..<189 { feed(noise(), i) }
        XCTAssertEqual(audio.lastVoiceUs, resumed)
        XCTAssertEqual(audio.closeAtUs, resumed + ConversationTiming.graceUs)
        XCTAssertTrue(delivered.isEmpty)
        feed(noise(), 189)
        XCTAssertEqual(starts.count, 1)
        XCTAssertEqual(delivered.map(\.speechStartHostUs), starts)
    }

    func testClassifierActiveSteadyToneCannotExtendConfirmedSpeech() throws {
        for clear in [false, true] {
            var audio = ConversationAudio(overlap: false)
            let detector = try SpeechSegmenter(endOfSpeechMs: 2500)
            detector.conversation = audio
            var starts: [Int64] = []
            for i in 0..<12 {
                let samples = tone(145 + Double(i % 6) * 9)
                _ = audio.filter(samples, endNs: end(i), voiced: { _ in true })
                _ = detector.consume(samples, endNs: end(i)) { starts.append($0) }
            }
            let last = try XCTUnwrap(audio.lastVoiceUs)
            XCTAssertEqual(starts.count, 1)
            if clear {
                audio.complete(lastVoiceUs: last)
                let detectorLast = try XCTUnwrap(detector.conversation?.lastVoiceUs)
                detector.conversation?.complete(lastVoiceUs: detectorLast)
            }
            let deadline = try XCTUnwrap(audio.closeAtUs)
            let steady = tone(250)
            let boundary = 11 + (clear ? 50 : 125)
            var delivered: [Segment] = []
            for i in 12...boundary {
                XCTAssertTrue(delivered.isEmpty)
                let frames = audio.filter(steady, endNs: end(i), voiced: { _ in true })
                XCTAssertEqual(frames.map(\.active), [false])
                delivered += detector.consume(steady, endNs: end(i))
            }
            XCTAssertEqual(audio.lastVoiceUs, last)
            XCTAssertEqual(audio.closeAtUs, deadline)
            XCTAssertEqual(delivered.map(\.speechStartHostUs), starts)
        }
    }

    func testLastFrameContinuationKeepsOneSegmentAtClearProviderAndGraceCutoffs() throws {
        try verifyLastFrameContinuation(resuming: true)
    }

    func testSteadyToneStartingAtCutoffGetsOnlyOneConfirmationFrame() throws {
        try verifyLastFrameContinuation(resuming: false)
    }

    func testEqualPitchBeforeAndAtCutoffThenChangingPitchKeepsOneSegment() throws {
        try verifyLastFrameContinuation(resuming: true, startsBeforeCutoff: true)
    }

    func testSteadyToneStartingBeforeCutoffGetsOnlyOneConfirmationFrame() throws {
        try verifyLastFrameContinuation(resuming: false, startsBeforeCutoff: true)
    }

    private func verifyLastFrameContinuation(resuming: Bool, startsBeforeCutoff: Bool = false) throws {
        // A positive provider response can arrive after the short window has elapsed.
        for pauseFrames in [50, 65, 125] {
            let detector = try SpeechSegmenter(endOfSpeechMs: ConversationTiming.graceMs)
            detector.conversation = ConversationAudio(overlap: false)
            var starts: [Int64] = []
            var segments: [Segment] = []
            func feed(_ i: Int, _ frequency: Double) {
                segments += detector.consume(tone(frequency), endNs: end(i)) { starts.append($0) }
            }
            for i in 0..<12 { feed(i, 145 + Double(i % 6) * 9) }
            let opening = try XCTUnwrap(detector.preview)
            let last = try XCTUnwrap(detector.conversation?.lastVoiceUs)
            let cutoff = 11 + pauseFrames
            let firstPitch = startsBeforeCutoff ? cutoff - 1 : cutoff
            for i in 12..<firstPitch { feed(i, 0) }
            if startsBeforeCutoff { feed(firstPitch, 160) }
            if pauseFrames < 125 { detector.conversation?.complete(lastVoiceUs: last) }
            feed(cutoff, 160)
            XCTAssertTrue(segments.isEmpty)
            XCTAssertEqual(detector.conversation?.lastVoiceUs, last)
            feed(cutoff + 1, resuming ? 175 : 160)
            if resuming {
                XCTAssertTrue(segments.isEmpty)
                let resumed = try XCTUnwrap(detector.conversation?.lastVoiceUs)
                XCTAssertGreaterThan(resumed, last)
                detector.conversation?.complete(lastVoiceUs: last)
                XCTAssertEqual(detector.conversation?.closeAtUs, resumed + ConversationTiming.graceUs)
                for i in (cutoff + 2)...(cutoff + 125) { feed(i, 0) }
                XCTAssertTrue(segments.isEmpty)
                feed(cutoff + 126, 0)
            } else {
                XCTAssertEqual(segments.count, 1)
                for i in (cutoff + 2)...(cutoff + 130) { feed(i, 160) }
            }
            XCTAssertEqual(starts, [opening.speechStartHostUs])
            XCTAssertEqual(segments.map(\.speechStartHostUs), starts)
            let delivered = try XCTUnwrap(segments.first)
            XCTAssertEqual(Array(delivered.samples.prefix(opening.samples.count)), opening.samples)
            let expected = (startsBeforeCutoff ? tone(160) : []) + tone(160) + tone(resuming ? 175 : 160)
            let continuation = delivered.samples.dropFirst(firstPitch * 320).prefix(expected.count)
            XCTAssertEqual(Array(continuation), expected)
        }
    }

    func testClearGraceResumeAndOrdinaryFixedDelay() throws {
        XCTAssertTrue(ConversationEnding.clear("Yes."))
        XCTAssertTrue(ConversationEnding.clear("What failed?"))
        XCTAssertFalse(ConversationEnding.clear("I was going to..."))
        XCTAssertFalse(ConversationEnding.clear("And."))
        for clear in [true, false] {
            let detector = try SpeechSegmenter(endOfSpeechMs: 2500, limit: .fiveMinutes)
            detector.conversation = ConversationAudio(overlap: false)
            var starts: [Int64] = []
            for i in 0..<20 {
                _ = detector.consume(tone(145 + Double(i % 6)*9), endNs: end(i)) { starts.append($0) }
            }
            let first = try XCTUnwrap(detector.conversation?.lastVoiceUs)
            let quiet = Array(repeating: Float.zero, count: 320)
            for i in 20..<60 { XCTAssertTrue(detector.consume(quiet, endNs: end(i)).isEmpty) }
            _ = detector.consume(tone(160), endNs: end(60))
            _ = detector.consume(tone(175), endNs: end(61))
            detector.conversation?.complete(lastVoiceUs: first)
            let last = try XCTUnwrap(detector.conversation?.lastVoiceUs)
            XCTAssertGreaterThan(last, first)
            XCTAssertEqual(detector.conversation?.closeAtUs, last + 2_500_000)
            if clear { detector.conversation?.complete(lastVoiceUs: last) }
            var ends: [Int] = []
            for i in 62...200 where !detector.consume(quiet, endNs: end(i)).isEmpty { ends.append(i-61) }
            XCTAssertEqual(ends, [clear ? 50 : 125])
            XCTAssertEqual(starts.count, 1)
        }
        var ordinary = SpeechGate(endOfSpeechMs: 3000)
        _ = ordinary.feed(tone(150), active: true, endNs: end(0))
        for i in 1..<150 { XCTAssertNil(ordinary.feed(tone(0), active: false, endNs: end(i))) }
        XCTAssertNotNil(ordinary.feed(tone(0), active: false, endNs: end(150)))
    }
}

// Drive the real tap and preview loop with sample time anchored just past a one-second pause.
private final class ConversationTap {
    let mic: Microphone
    private let format = AVAudioFormat(standardFormatWithSampleRate: 16_000, channels: 1)!
    private var position: Int64 = 0
    var base: Int64

    convenience init(_ call: ConversationDirective, base: Int64, onSpeechStart: @escaping (Int64) -> Void = { _ in }) throws {
        try self.init(call, base: base, limit: .oneMinute, onSegmentDropped: { _, _ in }, onStopped: { _ in }, onSpeechStart: onSpeechStart)
    }

    init(_ call: ConversationDirective?, base: Int64, limit: CaptureLimit, onSegmentDropped: @escaping SegmentDropped,
         onStopped: @escaping @MainActor (Microphone) -> Void, onSpeechStart: @escaping (Int64) -> Void) throws {
        self.base = base
        let engine = TapFixtureEngine()
        try engine.enableManualRenderingMode(.offline, format: format, maximumFrameCount: 1024)
        XCTAssertTrue(engine.inputNode.setManualRenderingInputPCMFormat(format) { _ in nil })
        engine.connect(engine.inputNode, to: engine.mainMixerNode, format: format)
        mic = try Microphone(selection: "system-default", endOfSpeechMs: 2500, limit: limit, conversation: call, devices: [], engine: engine,
                             onSpeechStart: onSpeechStart, onSegmentDropped: onSegmentDropped, onStopped: onStopped)
    }

    func feed(_ frames: Int, speech: Bool = false, signal: ((Int) -> [Float])? = nil) throws {
        let buffer = try XCTUnwrap(AVAudioPCMBuffer(pcmFormat: format, frameCapacity: 320))
        buffer.frameLength = 320
        for i in 0..<frames {
            let samples = signal?(i) ?? tone(speech ? 145 + Double(i % 6) * 9 : 0)
            samples.withUnsafeBufferPointer { buffer.floatChannelData![0].update(from: $0.baseAddress!, count: 320) }
            let time = Double(base) / 1e6 + Double(position) / 16_000
            mic.consume(buffer, at: AVAudioTime(hostTime: AVAudioTime.hostTime(forSeconds: time), sampleTime: position, atRate: 16_000))
            position += 320
        }
    }
}

@MainActor final class ConversationEndpointTests: XCTestCase {
    private enum Ending { case clear, complete, resumed, failure, decodeFailure }

    private func verify(_ ending: Ending) async throws {
        // Close and drain a separate stream one frame early to probe the queue without a timeout.
        try await verify(ending, reachDeadline: false)
        try await verify(ending, reachDeadline: true)
    }

    private func verify(_ ending: Ending, reachDeadline: Bool) async throws {
        let tap = try ConversationTap(ConversationDirective(generation: "call", overlap: nil), base: uptimeUs() - 1_470_000)
        let mic = tap.mic
        try tap.feed(2)
        try tap.feed(20, speech: true)
        let opening = try XCTUnwrap(mic.preview)
        XCTAssertEqual(opening.samples.count, 22 * 320)
        try tap.feed(49)
        let onset = opening.speechStartHostUs
        let last = try XCTUnwrap(mic.lastVoiceUs)
        var decoded = 0, checked = 0
        let loop = Task {
            await runConversationEndpoint(microphone: mic, decode: { segment in
                decoded += 1
                XCTAssertEqual(segment.speechStartHostUs, onset)
                if ending == .decodeFailure { throw URLError(.cannotDecodeContentData) }
                return ending == .clear ? "Yes." : "I was going to"
            }, check: { text, start, voice in
                checked += 1
                XCTAssertEqual(text, "I was going to")
                XCTAssertEqual(start, onset)
                XCTAssertEqual(voice, last)
                if ending == .failure { throw URLError(.timedOut) }
                if ending == .resumed {
                    try tap.feed(4, speech: true)
                    try? await Task.sleep(for: .milliseconds(80))
                }
                return true
            })
        }
        defer { loop.cancel() }
        let expectsCheck = ending != .clear && ending != .decodeFailure
        for _ in 0..<100 where decoded == 0 || (expectsCheck && checked == 0) {
            try await Task.sleep(for: .milliseconds(10))
        }
        XCTAssertEqual(decoded, 1)
        XCTAssertEqual(checked, expectsCheck ? 1 : 0)
        if ending == .resumed {
            try await Task.sleep(for: .milliseconds(110))
            XCTAssertGreaterThan(try XCTUnwrap(mic.lastVoiceUs), last)
            try tap.feed(49)
        }
        if ending == .failure || ending == .resumed || ending == .decodeFailure { try tap.feed(75) }
        XCTAssertEqual(mic.preview?.speechStartHostUs, onset)
        if reachDeadline {
            try tap.feed(1)
            XCTAssertNil(mic.preview)
        }
        mic.stop()
        var segments = tap.mic.segments.makeAsyncIterator()
        let first = await segments.next()
        if reachDeadline {
            let completed = try XCTUnwrap(first)
            XCTAssertEqual(completed.speechStartHostUs, onset)
            XCTAssertEqual(Array(completed.samples.prefix(opening.samples.count)), opening.samples)
            let extra = await segments.next()
            XCTAssertNil(extra)
        } else {
            XCTAssertNil(first)
        }
    }

    func testClearTurnClosesAtOneSecondWithoutProvider() async throws { try await verify(.clear) }
    func testPositivePauseCheckShortensGrace() async throws { try await verify(.complete) }
    func testResumedSpeechIgnoresLatePositive() async throws { try await verify(.resumed) }
    func testThrownDecodeSkipsProviderAndEmitsOneSegmentAtLocalDeadline() async throws { try await verify(.decodeFailure) }
    func testThrownCheckKeepsLocalDeadline() async throws { try await verify(.failure) }
}

@MainActor private final class TestPlayer: SpeechPlayer {
    var finish: ((String) -> Void)?
    var stopped = false
    func play(_ content: SpeechContent, started: @escaping () -> Void, ended: @escaping (String) -> Void) throws {
        finish = ended
        started()
    }
    var delayStop = false
    func stop() {
        stopped = true
        if !delayStop { finish?("stopped") }
    }
}

/// Polls until the condition holds, for up to 10 s. A fixed count of 5 ms sleeps runs out on a loaded machine.
@MainActor private func waitUntil(_ condition: () -> Bool) async throws {
    let deadline = ContinuousClock.now + .seconds(10)
    while !condition() && ContinuousClock.now < deadline { try await Task.sleep(for: .milliseconds(5)) }
}

@MainActor final class ConversationPlaybackTests: XCTestCase {
    private func makeDaemon() throws -> Daemon {
        final class OnsetProtocol: URLProtocol {
            override class func canInit(with request: URLRequest) -> Bool { true }
            override class func canonicalRequest(for request: URLRequest) -> URLRequest { request }
            override func startLoading() {
                // Echo the actual POST so each test can inspect its own wire payload.
                var body = request.httpBody ?? Data()
                if let stream = request.httpBodyStream {
                    stream.open()
                    defer { stream.close() }
                    var buffer = [UInt8](repeating: 0, count: 1024)
                    while true {
                        let count = stream.read(&buffer, maxLength: buffer.count)
                        guard count > 0 else { break }
                        body.append(contentsOf: buffer.prefix(count))
                    }
                }
                client?.urlProtocol(self, didReceive: HTTPURLResponse(url: request.url!, statusCode: 200,
                    httpVersion: nil, headerFields: nil)!, cacheStoragePolicy: .notAllowed)
                client?.urlProtocol(self, didLoad: body)
                client?.urlProtocolDidFinishLoading(self)
            }
            override func stopLoading() {}
        }
        let config = URLSessionConfiguration.ephemeral
        config.protocolClasses = [OnsetProtocol.self]
        let token = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        try Data("test".utf8).write(to: token)
        defer { try? FileManager.default.removeItem(at: token) }
        return Daemon(environment: ["MISSION_VOICE_DAEMON_URL": "http://127.0.0.1",
            "MISSION_VOICE_TOKEN_FILE": token.path, "MISSION_VOICE_MODEL_DIR": token.deletingLastPathComponent().path], configuration: config)
    }

    func testConfirmedTurnDrainsBeforeSpeakerPauseAcknowledgment() async throws {
        let daemon = try makeDaemon()
        let listener = Listener(daemon: daemon)
        let batch = Capture("ordinary", daemon: daemon)
        let call = ConversationDirective(generation: "call", overlap: nil)
        batch.conversation = call
        let tap = try ConversationTap(call, base: uptimeUs() - 300_000) { onset in
            daemon.startSpeech(onset, revision: "ordinary")
        }
        batch.mic = tap.mic
        defer { batch.cancel() }
        let playback = Playback(player: TestPlayer(), fetch: { _ in XCTFail("Fetched before pause"); return Data() },
                                report: { _, _ in XCTFail("No playback yet") })
        try tap.feed(4, speech: true)
        let pause = try JSONDecoder().decode(Directive.self, from: Data("""
            {"revision":"pause","inputDevice":"system-default","capture":false,"roster":[],"speak":null,
             "conversation":{"generation":"call","leadIn":{"job":"line","from":"ordinary"}}}
            """.utf8))
        func apply() async throws -> Bool {
            try await listener.applyPlayback(pause, current: batch, playback: playback,
                close: { _ in XCTFail("Closed before settling") }, open: { _ in XCTFail("Reopened"); return nil })
        }
        try tap.feed(8, speech: true)
        let phrase = try XCTUnwrap(tap.mic.preview)
        let onset = phrase.speechStartHostUs
        XCTAssertEqual(daemon.pendingOnset(revision: batch.revision), onset)
        let duringSpeech = try await apply()
        XCTAssertFalse(duringSpeech)
        XCTAssertTrue(tap.mic.isRunning)
        try tap.feed(130)
        XCTAssertNil(tap.mic.preview)
        let queued = try await apply()
        XCTAssertFalse(queued)
        var segments = tap.mic.segments.makeAsyncIterator()
        let segment = await segments.next()
        XCTAssertEqual(segment?.speechStartHostUs, onset)
        XCTAssertEqual(segment.map { Array($0.samples.prefix(phrase.samples.count)) }, phrase.samples)
        let decoding = try await apply()
        XCTAssertFalse(decoding)
        daemon.settleSpeech(onset, revision: batch.revision, accepted: true)
        let settled = try await apply()
        XCTAssertTrue(settled)
        batch.cancel()
        XCTAssertFalse(tap.mic.isRunning)
        let duplicate = await segments.next()
        XCTAssertNil(duplicate)
    }

    func testStalledFirstFetchRetainsOpeningThroughLocalStopAndSingleDelivery() async throws {
        try await verifyFirstFetch(ordinaryGrant: nil)
    }

    func testOrdinaryTapOpeningSurvivesSpeakerPauseAndFirstFetchExactlyOnce() async throws {
        try await verifyFirstFetch(ordinaryGrant: "ordinary")
    }

    func testSpeakerPauseCannotCarryOpeningFromAnotherGrant() async throws {
        try await verifyFirstFetch(ordinaryGrant: "other")
    }

    private func verifyFirstFetch(ordinaryGrant: String?) async throws {
        let daemon = try makeDaemon()
        let listener = Listener(daemon: daemon)
        let batch = Capture("grant", daemon: daemon)
        var call = ConversationDirective(generation: "call", overlap: .init(job: "line", grant: "grant", part: 1))
        if ordinaryGrant != nil { call.leadIn = .init(job: "line", from: "ordinary") }
        batch.conversation = call
        var detected: [Int64] = []
        let tap = try ConversationTap(call, base: 0) { detected.append($0) }
        batch.mic = tap.mic
        let player = TestPlayer()
        var release: CheckedContinuation<Void, Never>?
        var stops: [PlaybackInterruption] = []
        // Physical receipts read this pinned clock, so playback starts as the fed audio ends, as it does when idle.
        var clock = uptimeUs()
        let playback = Playback(player: player, fetch: { _ in
            await withCheckedContinuation { release = $0 }
            batch.reference = []
            return Data()
        }, report: { _, event in
            if let stop = event.interruption { stops.append(stop) }
        }, now: { clock })
        playback.began = batch.playbackBegan
        playback.finished = batch.playbackFinished
        let openingTime = clock - 260_000
        let initial = (0..<4).flatMap { tone(170 + Double($0) * 11) }
        if let ordinaryGrant {
            let current = Capture(ordinaryGrant, daemon: daemon)
            let listening = ConversationDirective(generation: "call", overlap: nil)
            current.conversation = listening
            let ordinary = try ConversationTap(listening, base: openingTime) { _ in XCTFail("Premature onset") }
            current.mic = ordinary.mic
            try ordinary.feed(4) { tone(170 + Double($0) * 11) }
            XCTAssertNil(ordinary.mic.preview)
            let pause = try JSONDecoder().decode(Directive.self, from: Data("""
                {"revision":"pause","inputDevice":"system-default","capture":false,"roster":[],"speak":null,
                 "conversation":{"generation":"call","leadIn":{"job":"line","from":"ordinary"}}}
                """.utf8))
            try await listener.applyPlayback(pause, current: current, playback: playback,
                close: { _ in current.cancel() }, open: { _ in XCTFail("Opened before pause acknowledgment"); return nil })
            current.cancel()
            XCTAssertFalse(ordinary.mic.isRunning)
        }
        var first = try JSONDecoder().decode(Directive.self, from: Data("""
            {"revision":"first","inputDevice":"system-default","capture":false,"roster":[],
             "speak":{"kind":"audio","id":"line","durationMs":1000}}
            """.utf8))
        first.conversation = call
        try await listener.applyPlayback(first, current: nil, playback: playback, close: { _ in }) { grant in
            XCTAssertEqual(grant, batch.revision)
            return tap.mic
        }
        try await waitUntil { release != nil }
        let fetch = try XCTUnwrap(release)
        tap.base = clock - 160_000
        let opening = (0..<8).flatMap { tone(145 + Double($0 % 6) * 9) }
        try tap.feed(8, speech: true)
        XCTAssertTrue(detected.isEmpty)
        XCTAssertNil(tap.mic.preview)
        fetch.resume()
        try await waitUntil { playback.physical != nil }
        let start = try XCTUnwrap(playback.physical?.startedUs)
        try await Task.sleep(for: .milliseconds(125))
        clock += 125_000
        try tap.feed(6, speech: true)
        let onset = try XCTUnwrap(detected.first)
        let carried = ordinaryGrant == "ordinary"
        XCTAssertEqual(onset, (carried ? openingTime : tap.base) + Segment.sampleNs / 1000, accuracy: 1)
        XCTAssertLessThan(onset, start)
        XCTAssertTrue(batch.overlapOnset(onset, player: playback))
        XCTAssertTrue(player.stopped)
        try await playback.apply(nil)
        XCTAssertEqual(stops.map(\.onsetUs), [onset])
        XCTAssertEqual(stops.first?.startedUs, start)
        XCTAssertTrue(batch.applyLiveEdit(captureRevision: "grant", held: false, endOfSpeechMs: 2500, separator: nil,
            firstPreviewVoicedMs: nil, conversation: .init(generation: "call", overlap: nil)))
        try tap.feed(130)
        tap.mic.stop()
        var delivered: [Segment] = []
        await batch.consumeSegments(tap.mic.segments) { delivered.append($0) }
        XCTAssertEqual(delivered.map(\.speechStartHostUs), [onset])
        let expected = carried ? initial : opening
        XCTAssertEqual(delivered.first.map { Array($0.samples.prefix(expected.count)) }, expected)
    }

    func testConfirmedOnsetStopsPlayingPartBeforePostingInterruptionAndKeepsOpeningAudio() async throws {
        try await verifyInterruption(stallStart: false)
    }

    func testDelayedPlayerStopKeepsEchoFilteredUntilConfirmedReceiptAndTail() async throws {
        try await verifyInterruption(stallStart: false, delayStop: true)
    }

    func testLocalInterruptionBeforeStartAcknowledgmentStillPostsPhysicalReceiptAndDeliversOnce() async throws {
        try await verifyInterruption(stallStart: true)
    }

    func testCompletedInterruptionWaitsForGrantAndSurvivesSecondOnsetBeforeStopAcknowledgment() async throws {
        try await verifyInterruption(stallStart: false, secondTurn: true)
    }

    private func verifyInterruption(stallStart: Bool, secondTurn: Bool = false, delayStop: Bool = false) async throws {
        let daemon = try makeDaemon()
        let grant = UUID().uuidString
        let generation = UUID().uuidString
        let call = ConversationDirective(generation: generation, overlap: .init(job: "line", grant: grant, part: 2))
        let batch = Capture(grant, daemon: daemon)
        batch.conversation = call
        let echo = tone(500)
        batch.reference = delayStop ? Array(repeating: echo, count: 100).flatMap { $0 } : []
        var detected: [Int64] = []
        let tap = try ConversationTap(call, base: 0) { detected.append($0) }
        batch.mic = tap.mic
        let player = TestPlayer()
        player.delayStop = delayStop
        var reports: [NSDictionary] = []
        var startPending = false
        // Physical receipts read this pinned clock, so stop receipts and the echo tail line up with the fed audio.
        var clock = uptimeUs()
        let playback = Playback(player: player, fetch: { _ in Data() }, report: { id, event in
            if event.type == "started", stallStart {
                startPending = true
                defer { startPending = false }
                try await Task.sleep(for: .seconds(3))
                XCTFail("The stalled start held up the stop receipt")
            }
            if event.type == "ended" {
                XCTAssertTrue(player.stopped)
                XCTAssertFalse(startPending)
            }
            let response = try await daemon.reportPlayback(id, event)
            XCTAssertEqual(response.http.url?.path, "/voice/speech/jobs/line/events")
            reports.append(try XCTUnwrap(JSONSerialization.jsonObject(with: response.data) as? NSDictionary))
        }, now: { clock })
        playback.began = batch.playbackBegan
        playback.finished = batch.playbackFinished
        try await playback.apply(.audioPart(id: "line", durationMs: 1000, part: 2, last: true), conversation: batch.conversation)
        try await waitUntil { !reports.isEmpty || startPending }
        XCTAssertEqual(startPending, stallStart)
        let start = try XCTUnwrap(playback.physical?.startedUs)
        let physical: [String: Any] = ["generation": generation, "grant": grant, "part": 2, "startedUs": start]
        let expectedStarts: [NSDictionary] = stallStart ? [] : [["type": "started", "playback": physical] as NSDictionary]
        XCTAssertEqual(reports, expectedStarts)
        tap.base = start + 1000
        try await Task.sleep(for: .milliseconds(250))
        clock += 250_000
        try tap.feed(2)
        try tap.feed(10, speech: true)
        let phrase = try XCTUnwrap(tap.mic.preview)
        let onset = try XCTUnwrap(detected.first)
        XCTAssertEqual(detected, [phrase.speechStartHostUs])
        XCTAssertEqual(phrase.samples.count, 12 * 320)
        XCTAssertFalse(player.stopped)
        var before = clock
        XCTAssertTrue(batch.overlapOnset(onset, player: playback))
        XCTAssertTrue(player.stopped)
        if delayStop {
            XCTAssertNil(playback.physical?.stoppedUs)
            XCTAssertNil(daemon.pendingOnset(revision: grant))
            // Advance past the echo tail a provisional stop would have started.
            try await Task.sleep(for: .milliseconds(240))
            clock += 240_000
            let pendingFrame = Int((clock - tap.base) / 20_000)
            try tap.feed(pendingFrame - 12)
            try tap.feed(1) { _ in echo }
            XCTAssertEqual(tap.mic.preview.map { Array($0.samples.suffix(320)) }, tone(0))
            XCTAssertEqual(reports, expectedStarts)
            before = clock
            player.finish?("stopped")
        }
        let after = clock
        if delayStop {
            XCTAssertEqual(daemon.pendingOnset(revision: grant), onset)
            try tap.feed(1) { _ in echo }
            XCTAssertEqual(tap.mic.preview.map { Array($0.samples.suffix(320)) }, tone(0))
            try tap.feed(11)
            try tap.feed(1) { _ in echo }
            XCTAssertEqual(tap.mic.preview.map { Array($0.samples.suffix(320)) }, echo)
        }
        XCTAssertEqual(reports, expectedStarts)
        XCTAssertEqual(startPending, stallStart)
        var delivered: [Segment] = []
        if secondTurn {
            // Move the tap's sample clock past the clear deadline while the player
            // is still awaiting its terminal acknowledgment.
            batch.decoding = Task {
                await batch.consumeSegments(tap.mic.segments) { segment in
                    XCTAssertNil(batch.conversation?.overlap)
                    delivered.append(segment)
                    daemon.settleSpeech(segment.speechStartHostUs, revision: grant, accepted: true)
                }
            }
            tap.mic.complete(lastVoiceUs: try XCTUnwrap(tap.mic.lastVoiceUs))
            try tap.feed(51)
            XCTAssertNil(tap.mic.preview)
            try await Task.sleep(for: .milliseconds(30))
            XCTAssertTrue(delivered.isEmpty)
            try tap.feed(10, speech: true)
            let second = try XCTUnwrap(tap.mic.preview?.speechStartHostUs)
            XCTAssertGreaterThan(second, onset)
            XCTAssertEqual(detected, [onset, second])
            XCTAssertTrue(batch.overlapOnset(second, player: playback))
            XCTAssertEqual(daemon.pendingOnset(revision: grant), onset)
            XCTAssertEqual(reports, expectedStarts)
            let stop = try JSONDecoder().decode(Directive.self, from: Data("""
                {"revision":"retry","capture":false,"inputDevice":"system-default","roster":[],
                 "conversation":{"generation":"\(generation)"},"speak":{"id":"line","stop":true}}
                """.utf8))
            let applied = try await Listener(daemon: daemon).applyPlayback(stop, current: batch, playback: playback,
                close: { _ in XCTFail("Lost the pending turn") }, open: { _ in XCTFail("Reopened the tap"); return nil })
            XCTAssertFalse(applied)
            XCTAssertTrue(tap.mic.isRunning)
        }
        try await playback.apply(nil)
        XCTAssertEqual(reports.count, expectedStarts.count + 1)
        let stop = try XCTUnwrap(playback.physical?.stoppedUs)
        XCTAssertTrue((before...after).contains(stop))
        var interruption = physical
        interruption["onsetUs"] = onset
        interruption["stoppedUs"] = stop
        XCTAssertEqual(reports.last, ["type": "ended", "outcome": "stopped", "interruption": interruption] as NSDictionary)
        func resume(_ revision: String, _ epoch: String) -> Bool {
            batch.applyLiveEdit(captureRevision: revision, held: false, endOfSpeechMs: 2500, separator: nil,
                firstPreviewVoicedMs: nil, conversation: .init(generation: epoch, overlap: nil))
        }
        XCTAssertFalse(resume("other", generation))
        XCTAssertFalse(resume(grant, "other"))
        XCTAssertTrue(delivered.isEmpty)
        XCTAssertTrue(resume(grant, generation))
        XCTAssertEqual(daemon.pendingOnset(revision: grant), detected.last)
        try tap.feed(150)
        tap.mic.stop()
        if let decoding = batch.decoding { await decoding.value }
        else { await batch.consumeSegments(tap.mic.segments) { delivered.append($0) } }
        XCTAssertEqual(delivered.map(\.speechStartHostUs), detected)
        XCTAssertEqual(delivered.first.map { Array($0.samples.prefix(phrase.samples.count)) }, phrase.samples)
    }

    func testDelayedEchoAcrossPartsCannotInterruptButNearEndSpeechKeepsItsOpening() async throws {
        let first = (0..<12).map { tone($0 < 4 ? 0 : 225 + Double($0 - 4) * 12, 0.075) }
        let second = (0..<12).flatMap { tone(480 + Double($0) * 5) }
        // A 160 ms path puts the last eight frames of part one over part two.
        let echo = first.suffix(8).map { frame in frame.map { -0.8 * $0 } }
        let near = (0..<10).map { tone(125 + Double($0) * 7, 0.18) }
        for speaking in [false, true] {
            let daemon = try makeDaemon()
            let batch = Capture("grant", daemon: daemon)
            let call = ConversationDirective(generation: "call", overlap: .init(job: "line", grant: "grant", part: 1))
            batch.conversation = call
            let player = TestPlayer()
            var endedPart = false
            let playback = Playback(player: player, fetchPart: { _, part in
                batch.reference = part == 1 ? first.flatMap { $0 } : second
                return Data()
            }, report: { _, _ in }, reportPart: { _, _ in endedPart = true })
            playback.began = batch.playbackBegan
            playback.finished = batch.playbackFinished
            try await playback.apply(.audioPart(id: "line", durationMs: 240, part: 1, last: false), conversation: batch.conversation)
            for _ in 0..<100 where playback.physical == nil { try await Task.sleep(for: .milliseconds(5)) }
            try await Task.sleep(for: .milliseconds(240))
            player.finish?("finished")
            for _ in 0..<100 where !endedPart { try await Task.sleep(for: .milliseconds(5)) }
            XCTAssertTrue(batch.continuePlayback(.init(generation: "call", overlap: .init(job: "line", grant: "grant", part: 2))))
            try await playback.apply(.audioPart(id: "line", durationMs: 240, part: 2, last: true), conversation: batch.conversation)
            for _ in 0..<100 where playback.physical?.part != 2 { try await Task.sleep(for: .milliseconds(5)) }
            XCTAssertEqual(playback.physical?.part, 2)
            let boundary = try XCTUnwrap(playback.physical?.startedUs)
            // Replay the offline samples against the physical boundary, independent of task scheduling.
            var detected: [Int64] = []
            let tap = try ConversationTap(call, base: boundary - 240_000) { detected.append($0) }
            batch.mic = tap.mic
            defer { tap.mic.stop() }
            if !speaking {
                // Without the preceding reference this exact echo is voiced enough to trip the detector.
                var unfiltered: [Int64] = []
                let control = try ConversationTap(call, base: boundary) { unfiltered.append($0) }
                defer { control.mic.stop() }
                control.mic.playback(second, startedUs: boundary)
                try control.feed(8) { echo[$0] }
                XCTAssertEqual(unfiltered.count, 1)
            }
            tap.mic.playback(first.flatMap { $0 }, startedUs: tap.base)
            try tap.feed(10)
            try tap.feed(2) { speaking ? near[$0] : tone(0) }
            XCTAssertTrue(detected.isEmpty)
            tap.mic.playback(second, startedUs: boundary)
            try tap.feed(8) { i in speaking ? zip(near[i + 2], echo[i]).map(+) : echo[i] }
            for onset in detected { XCTAssertTrue(batch.overlapOnset(onset, player: playback)) }
            XCTAssertEqual(player.stopped, speaking)
            if speaking {
                let phrase = try XCTUnwrap(tap.mic.preview)
                XCTAssertEqual(detected, [phrase.speechStartHostUs])
                XCTAssertEqual(phrase.speechStartHostUs, boundary - 40_000 + Segment.sampleNs / 1000, accuracy: 1)
                let opening = phrase.samples.count - 10 * 320
                XCTAssertEqual(Array(phrase.samples.dropFirst(max(0, opening)).prefix(640)), near[0] + near[1])
            } else {
                XCTAssertTrue(detected.isEmpty)
                XCTAssertNil(tap.mic.preview)
                player.finish?("finished")
            }
            try await playback.apply(nil)
        }
    }

    private func verifyPartBoundary(startNext: Bool, stallStart: Bool = false) async throws {
        let daemon = try makeDaemon()
        let batch = Capture("grant", daemon: daemon)
        func call(_ part: Int) -> ConversationDirective {
            .init(generation: "call", overlap: .init(job: "line", grant: "grant", part: part))
        }
        batch.conversation = call(1)
        let tap = try ConversationTap(call(1), base: 0)
        batch.mic = tap.mic
        defer { tap.mic.stop() }
        let player = TestPlayer()
        var reports: [NSDictionary] = []
        var betweenParts = false
        var startPending = false
        // Physical receipts read this pinned clock, so part 2 always starts 100 ms after part 1 as the fed
        // audio's timestamps assume. On a loaded machine the real gap could exceed the lead-in window.
        var clock = uptimeUs()
        let playback = Playback(player: player, fetchPart: { _, _ in
            batch.reference = []
            return Data()
        }, report: { id, event in
            if stallStart && event.playback?.part == 1 {
                startPending = true
                defer { startPending = false }
                try await Task.sleep(for: .seconds(3))
                XCTFail("The pending start blocked the transition")
            }
            let response = try await daemon.reportPlayback(id, event)
            reports.append(try XCTUnwrap(JSONSerialization.jsonObject(with: response.data) as? NSDictionary))
        }, reportPart: { id, receipt in
            XCTAssertFalse(startPending)
            let response = try await daemon.reportPart(id, receipt)
            XCTAssertEqual(response.http.url?.path, "/voice/speech/jobs/line/events")
            reports.append(try XCTUnwrap(JSONSerialization.jsonObject(with: response.data) as? NSDictionary))
            betweenParts = true
        }, now: { clock })
        playback.began = batch.playbackBegan
        playback.finished = batch.playbackFinished
        try await playback.apply(.audioPart(id: "line", durationMs: 80, part: 1, last: false), conversation: batch.conversation)
        try await waitUntil { !reports.isEmpty || startPending }
        XCTAssertEqual(startPending, stallStart)
        let start = try XCTUnwrap(playback.physical?.startedUs)
        tap.base = start + 1000
        try tap.feed(4, speech: true)
        XCTAssertNil(tap.mic.preview)
        try await Task.sleep(for: .milliseconds(85))
        clock += 85_000
        let finishedAt = clock
        player.finish?("finished")
        try await waitUntil { betweenParts }
        XCTAssertTrue(betweenParts)
        XCTAssertEqual(reports.count, stallStart ? 1 : 2)
        let finish = try XCTUnwrap(reports.last?["finished"] as? NSDictionary)
        let time = try XCTUnwrap(finish["finishedUs"] as? Int64)
        XCTAssertEqual(time, finishedAt)
        let physical: [String: Any] = ["part": 1, "grant": "grant", "generation": "call", "startedUs": start, "finishedUs": time]
        XCTAssertEqual(reports.last, ["type": "part-ended", "part": 1, "finished": physical] as NSDictionary)
        XCTAssertEqual(playback.physical?.finishedUs, time)
        let gap = try JSONDecoder().decode(Directive.self, from: Data("""
            {"revision":"gap","inputDevice":"system-default","capture":false,"roster":[],"speak":null,
             "conversation":{"generation":"call","overlap":{"job":"line","part":1,"grant":"grant"}}}
            """.utf8))
        try await Listener(daemon: daemon).applyPlayback(gap, current: batch, playback: playback,
            close: { _ in XCTFail("Closed the tap during synthesis") },
            open: { _ in XCTFail("Reopened the tap during synthesis"); return nil })
        XCTAssertTrue(playback.waitingForPart(job: "line", after: 1))
        XCTAssertTrue(batch.mic === tap.mic)
        var stale = gap
        stale.conversation = call(2)
        XCTAssertFalse(batch.holdsBetweenParts(stale, player: playback))
        XCTAssertFalse(batch.continuePlayback(call(3)))
        XCTAssertTrue(batch.continuePlayback(call(2)))
        if startNext {
            clock += 15_000
            try await playback.apply(.audioPart(id: "line", durationMs: 1000, part: 2, last: true), conversation: batch.conversation)
            try await waitUntil { reports.last?["type"] as? String == "started" }
            XCTAssertEqual(playback.physical?.part, 2)
        }
        try await Task.sleep(for: .milliseconds(120))
        clock += 120_000
        try tap.feed(6, speech: true)
        let phrase = try XCTUnwrap(tap.mic.preview)
        let onset = phrase.speechStartHostUs
        // The first sample of the sine is zero. The next sample is the physical onset.
        XCTAssertEqual(onset, tap.base + Segment.sampleNs / 1000, accuracy: 1)
        XCTAssertEqual(phrase.samples.count, 3200)
        let opening = (0..<4).flatMap { tone(145 + Double($0) * 9) }
        XCTAssertEqual(Array(phrase.samples.prefix(opening.count)), opening)
        XCTAssertTrue(batch.overlapOnset(onset, player: playback))
        XCTAssertEqual(player.stopped, startNext)
        try await playback.apply(nil)
        let stop = try XCTUnwrap(reports.last?["interruption"] as? NSDictionary)
        XCTAssertEqual(stop["part"] as? Int, startNext ? 2 : 1)
        XCTAssertEqual(stop["onsetUs"] as? Int64, onset)
        XCTAssertEqual(stop["startedUs"] as? Int64, playback.physical?.startedUs)
        if !startNext {
            XCTAssertGreaterThan(try XCTUnwrap(stop["stoppedUs"] as? Int64), time)
            XCTAssertNil(stop["finishedUs"])
            XCTAssertEqual(playback.physical?.finishedUs, time)
            XCTAssertNil(playback.physical?.stoppedUs)
        }
        XCTAssertEqual(daemon.pendingOnset(revision: "grant"), onset)
        XCTAssertEqual(tap.mic.preview?.samples, phrase.samples)
    }

    func testNonFinalPartBeforeStartAcknowledgmentKeepsOriginalOnsetAndOpeningAudio() async throws {
        try await verifyPartBoundary(startNext: true, stallStart: true)
    }

    func testSilentDirectiveDuringSynthesisKeepsOpeningSpeechThroughNextPart() async throws {
        try await verifyPartBoundary(startNext: true)
    }

    func testSpeechConfirmedBetweenPartsStopsRemainingPlayback() async throws {
        try await verifyPartBoundary(startNext: false)
    }

    func testPhysicalReceiptsSurviveCaptureReplacementAndTerminalRetry() async throws {
        let daemon = try makeDaemon()
        let player = TestPlayer()
        var current: Capture? = Capture("original", daemon: daemon)
        current?.conversation = .init(generation: "call", overlap: .init(job: "line", grant: "original", part: 1))
        var posts: [NSDictionary] = []
        let playback = Playback(player: player, fetch: { _ in
            // The capture and its reference are gone before the player starts.
            current = nil
            return Data()
        }, report: { id, event in
            XCTAssertNil(current)
            let response = try await daemon.reportPlayback(id, event)
            posts.append(try XCTUnwrap(JSONSerialization.jsonObject(with: response.data) as? NSDictionary))
            if event.type == "ended" && posts.count == 2 { throw URLError(.networkConnectionLost) }
        })
        var began: PhysicalPlayback?
        playback.began = { id, receipt in
            XCTAssertEqual(id, "line")
            XCTAssertNil(current)
            began = receipt
        }
        try await playback.apply(.audio(id: "line", durationMs: 100), conversation: current?.conversation)
        for _ in 0..<100 where posts.isEmpty { try await Task.sleep(for: .milliseconds(5)) }
        player.finish?("finished")
        try await playback.apply(nil)
        XCTAssertEqual(posts.count, 3)
        let start = try XCTUnwrap(posts.first?["playback"] as? NSDictionary)
        let observed = try XCTUnwrap(began)
        XCTAssertEqual(observed.part, 1)
        XCTAssertEqual(observed.generation, "call")
        XCTAssertEqual(observed.grant, "original")
        XCTAssertEqual(start["startedUs"] as? Int64, observed.startedUs)
        XCTAssertEqual(start["grant"] as? String, "original")
        XCTAssertEqual(start["generation"] as? String, "call")
        let finish = try XCTUnwrap(posts.last?["finished"] as? NSDictionary)
        XCTAssertEqual(finish["startedUs"] as? Int64, start["startedUs"] as? Int64)
        XCTAssertEqual(finish["grant"] as? String, "original")
        XCTAssertNotNil(finish["finishedUs"])
        XCTAssertEqual(posts[1], posts[2])
    }

    func testSpeechStarting600msAfterNaturalFinishKeepsOpeningAcrossDelayedGrant() async throws {
        let daemon = try makeDaemon()
        let batch = Capture("grant", daemon: daemon)
        let call = ConversationDirective(generation: "call", overlap: .init(job: "line", grant: "grant", part: 1))
        batch.conversation = call
        let end = uptimeUs() - 900_000
        let tap = try ConversationTap(call, base: end)
        batch.mic = tap.mic
        batch.reference = []
        var receipt = PhysicalPlayback(generation: "call", grant: "grant", part: 1, startedUs: end - 80_000)
        batch.playbackBegan(job: "line", receipt: receipt)
        receipt.finishedUs = end
        batch.playbackFinished(receipt, boundary: .jobEnded)
        let player = Playback(player: TestPlayer(), fetch: { _ in Data() }, report: { _, _ in XCTFail("Already silent") })
        try tap.feed(30)
        try tap.feed(10, speech: true)
        let opening = try XCTUnwrap(tap.mic.preview)
        let onset = opening.speechStartHostUs
        XCTAssertEqual(onset, end + 600_000 + Segment.sampleNs / 1000, accuracy: 1)
        XCTAssertTrue(batch.overlapOnset(onset, player: player))
        XCTAssertNil(daemon.pendingOnset(revision: "grant"))
        try tap.feed(5)
        XCTAssertTrue(batch.applyLiveEdit(captureRevision: "grant", held: false, endOfSpeechMs: 2500, separator: nil,
            firstPreviewVoicedMs: nil, conversation: .init(generation: "call", overlap: nil)))
        XCTAssertEqual(daemon.pendingOnset(revision: "grant"), onset)
        try tap.feed(125)
        tap.mic.stop()
        var delivered: [Segment] = []
        await batch.consumeSegments(tap.mic.segments) { delivered.append($0) }
        XCTAssertEqual(delivered.map(\.speechStartHostUs), [onset])
        XCTAssertEqual(delivered.first.map { Array($0.samples.prefix(opening.samples.count)) }, opening.samples)
    }

    func testOnsetConfirmedAfterNaturalEndKeepsFirstFramesAndSameGrant() async throws {
        try await verifyNaturalEnd(stallStart: false)
    }

    func testNaturalEndBeforeStartAcknowledgmentKeepsOriginalOnsetAndOpeningAudio() async throws {
        try await verifyNaturalEnd(stallStart: true)
    }

    func testCompletedSegmentWaitsForOriginalGrantAfterNaturalEnd() async throws {
        try await verifyNaturalEnd(stallStart: false, completion: .waiting)
    }

    func testCompletedSegmentStillQueuedWhenGrantReturnsAfterNaturalEnd() async throws {
        try await verifyNaturalEnd(stallStart: true, completion: .queued)
    }

    func testRevocationDiscardsCompletedSegmentWaitingForGrant() async throws {
        try await verifyNaturalEnd(stallStart: false, completion: .revoked)
    }

    private enum Completion { case live, queued, waiting, revoked }

    private func verifyNaturalEnd(stallStart: Bool, completion: Completion = .live) async throws {
        let daemon = try makeDaemon()
        let batch = Capture("grant", daemon: daemon)
        let call = ConversationDirective(generation: "call", overlap: .init(job: "line", grant: "grant", part: 1))
        batch.conversation = call
        let player = TestPlayer()
        var reports: [NSDictionary] = []
        var startPending = false
        let playback = Playback(player: player, fetch: { _ in Data() }, report: { id, event in
            if event.type == "started", stallStart {
                startPending = true
                defer { startPending = false }
                try await Task.sleep(for: .seconds(3))
                XCTFail("Natural completion waited for the stalled start")
            }
            if event.type == "ended" { XCTAssertFalse(startPending) }
            let response = try await daemon.reportPlayback(id, event)
            XCTAssertEqual(response.http.url?.path, "/voice/speech/jobs/line/events")
            reports.append(try XCTUnwrap(JSONSerialization.jsonObject(with: response.data) as? NSDictionary))
        })
        batch.reference = []
        playback.began = batch.playbackBegan
        playback.finished = batch.playbackFinished
        try await playback.apply(.audio(id: "line", durationMs: 100), conversation: batch.conversation)
        for _ in 0..<100 where reports.isEmpty && !startPending { try await Task.sleep(for: .milliseconds(5)) }
        XCTAssertEqual(startPending, stallStart)
        let start = try XCTUnwrap(playback.physical?.startedUs)
        let tap = try ConversationTap(call, base: start + 1000)
        batch.mic = tap.mic
        defer { if tap.mic.isRunning { tap.mic.stop() } }
        tap.mic.playback([], startedUs: start)
        try tap.feed(4, speech: true)
        XCTAssertNil(tap.mic.preview)
        try await Task.sleep(for: .milliseconds(85))
        let before = uptimeUs()
        player.finish?("finished")
        let after = uptimeUs()
        try tap.feed(6, speech: true)
        let phrase = try XCTUnwrap(tap.mic.preview)
        XCTAssertLessThan(phrase.speechStartHostUs, try XCTUnwrap(playback.physical?.finishedUs))
        XCTAssertTrue(batch.overlapOnset(phrase.speechStartHostUs, player: playback))
        XCTAssertFalse(player.stopped)
        XCTAssertNil(daemon.pendingOnset(revision: "grant"))
        try await playback.apply(nil)
        let end = try XCTUnwrap(playback.physical?.finishedUs)
        XCTAssertTrue((before...after).contains(end))
        var physical: [String: Any] = ["generation": "call", "grant": "grant", "part": 1, "startedUs": start]
        XCTAssertEqual(reports.count, stallStart ? 1 : 2)
        if !stallStart { XCTAssertEqual(reports.first, ["type": "started", "playback": physical] as NSDictionary) }
        physical["finishedUs"] = end
        XCTAssertEqual(reports.last, ["type": "ended", "outcome": "finished", "finished": physical] as NSDictionary)
        func resume(_ grant: String, _ generation: String) -> Bool {
            batch.applyLiveEdit(captureRevision: grant, held: false, endOfSpeechMs: 2500, separator: nil,
                firstPreviewVoicedMs: nil, conversation: .init(generation: generation, overlap: nil))
        }
        XCTAssertEqual(phrase.samples.count, 3200)
        var delivered: [Segment] = []
        func consume() async {
            await batch.consumeSegments(tap.mic.segments) { segment in
                XCTAssertEqual(daemon.pendingOnset(revision: "grant"), segment.speechStartHostUs)
                delivered.append(segment)
                daemon.settleSpeech(segment.speechStartHostUs, revision: "grant", accepted: true)
            }
        }
        if completion != .live {
            tap.mic.complete(lastVoiceUs: try XCTUnwrap(tap.mic.lastVoiceUs))
            try tap.feed(51)
            XCTAssertNil(tap.mic.preview)
        }
        if completion == .waiting || completion == .revoked {
            batch.decoding = Task { await consume() }
            try await Task.sleep(for: .milliseconds(30))
        }
        XCTAssertFalse(resume("other", "call"))
        XCTAssertFalse(resume("grant", "other"))
        XCTAssertNil(daemon.pendingOnset(revision: "grant"))
        XCTAssertTrue(delivered.isEmpty)
        if completion == .revoked {
            batch.cancel()
            await batch.decoding?.value
            XCTAssertFalse(resume("grant", "call"))
            XCTAssertNil(daemon.pendingOnset(revision: "grant"))
            XCTAssertTrue(delivered.isEmpty)
            return
        }
        XCTAssertTrue(resume("grant", "call"))
        XCTAssertEqual(daemon.pendingOnset(revision: "grant"), phrase.speechStartHostUs)
        if completion == .live {
            XCTAssertEqual(tap.mic.preview?.samples, phrase.samples)
            return
        }
        tap.mic.stop()
        if let decoding = batch.decoding { await decoding.value } else { await consume() }
        XCTAssertEqual(delivered.map(\.speechStartHostUs), [phrase.speechStartHostUs])
        XCTAssertEqual(delivered.first.map { Array($0.samples.prefix(phrase.samples.count)) }, phrase.samples)
        XCTAssertNil(daemon.pendingOnset(revision: "grant"))
    }

    func testLocalStopPrecedesTerminalAndCannotStopAnotherJob() async throws {
        let player = TestPlayer()
        var events: [String] = []
        let playback = Playback(player: player, fetch: { _ in Data() },
                                report: { _, event in events.append(event.outcome ?? event.type) })
        let call = ConversationDirective(generation: "call", overlap: .init(job: "a", grant: "grant", part: 1))
        // No Capture callback or reference is needed for physical receipts.
        try await playback.apply(.audio(id: "a", durationMs: 500), conversation: call)
        for _ in 0..<50 where events.isEmpty { await Task.yield() }
        XCTAssertFalse(playback.interrupt("a", grant: "stale", onsetUs: uptimeUs()))
        XCTAssertFalse(playback.interrupt("b", grant: "grant", onsetUs: uptimeUs()))
        XCTAssertFalse(player.stopped)
        XCTAssertTrue(playback.interrupt("a", grant: "grant", onsetUs: uptimeUs()))
        XCTAssertTrue(player.stopped)
        XCTAssertTrue(playback.busy)
        XCTAssertFalse(playback.interrupt("a", grant: "grant", onsetUs: uptimeUs()))
        try await playback.apply(nil)
        XCTAssertEqual(events, ["started", "stopped"])
    }
}

/// The desktop spec supervises the real listener. Only the room and devices are simulated.
@MainActor final class ConversationDesktopTests: XCTestCase {
    @MainActor private final class RoomSpeaker: SpeechPlayer {
        var samples: [Float] = []
        var startUs: Int64?
        var stopUs: Int64?
        private var finish: ((String) -> Void)?

        func play(_ content: SpeechContent, started: @escaping () -> Void, ended: @escaping (String) -> Void) throws {
            guard case .audio(let wav) = content else { throw CaptureError.format }
            samples = try Recognizer.playbackReference(wav)
            finish = ended
            started()
            startUs = uptimeUs()
        }

        func stop() {
            XCTAssertNil(stopUs)
            stopUs = uptimeUs()
            finish?("stopped")
            finish = nil
        }
    }

    func testRecordedInterruption() async throws {
        let env = ProcessInfo.processInfo.environment
        guard let path = env["MISSION_CONVERSATION_WAV"] else { throw XCTSkip("Requires the conversation desktop spec") }
        XCTAssertNil(Microphone.qualifiedRoute())
        let speech = try Recognizer.playbackReference(Data(contentsOf: URL(fileURLWithPath: path)))
        let speaker = RoomSpeaker()
        let daemon = Daemon(environment: env)
        let route = ConversationCapability(inputDevice: "system-default", route: UUID().uuidString)
        var overlap: (ConversationTap, String)?
        let listener = Listener(daemon: daemon, qualifiedRoute: { route }, microphonePermission: { "granted" }, player: speaker) {
            _, held, _, limit, call, start, drop, stop in
            XCTAssertFalse(held)
            let tap = try ConversationTap(call, base: 0, limit: limit, onSegmentDropped: drop, onStopped: stop, onSpeechStart: start)
            if let permit = call?.overlap { overlap = (tap, permit.grant) }
            return tap.mic
        }
        var failure: Error?
        let run = Task { do { try await listener.run() } catch { failure = error } }
        defer { run.cancel(); listener.close() }
        let deadline = ContinuousClock.now + .seconds(90)
        while speaker.startUs == nil {
            if let failure { throw failure }
            guard ContinuousClock.now < deadline else { return XCTFail("No playback from the dashboard call") }
            try await Task.sleep(for: .milliseconds(5))
        }
        let (tap, grant) = try XCTUnwrap(overlap)
        tap.base = try XCTUnwrap(speaker.startUs)
        // Delay the fetched WAV by 60 ms. The recorded near-end speaker joins
        // after 500 ms. Keep feeding through local stop, the echo tail and silence.
        let offset = 8000
        let delay = 960
        var onset: Int64?
        for frame in 0..<((offset + speech.count) / 320 + 150) {
            let due = tap.base + Int64(frame + 1) * 20_000
            try await Task.sleep(for: .microseconds(max(0, due - uptimeUs())))
            let audible = speaker.stopUs.map { Int(($0 - tap.base) * 16 / 1000) } ?? speaker.samples.count
            try tap.feed(1) { _ in
                (frame * 320..<(frame + 1) * 320).map { i in
                    let echo = i - delay
                    let near = i - offset
                    let sound = speaker.samples.indices.contains(echo) && echo < audible ? speaker.samples[echo] * 0.6 : 0
                    return sound + (speech.indices.contains(near) ? speech[near] : 0)
                }
            }
            if let pending = daemon.pendingOnset(revision: grant) {
                if let onset { XCTAssertEqual(pending, onset) }
                else { onset = pending }
            }
        }
        let stop = try XCTUnwrap(speaker.stopUs)
        let start = try XCTUnwrap(onset)
        XCTAssertGreaterThanOrEqual(start, tap.base + 500_000)
        XCTAssertGreaterThan(stop, start)
        XCTAssertLessThan(stop - tap.base, Int64(speaker.samples.count) * Segment.sampleNs / 1000)
        XCTAssertNil(tap.mic.preview)
        while daemon.pendingOnset(revision: grant) != nil {
            if let failure { throw failure }
            guard ContinuousClock.now < deadline else { return XCTFail("The native upload never settled") }
            try await Task.sleep(for: .milliseconds(20))
        }
        if let failure { throw failure }
        print("Recorded interruption over delayed echo: onset +\(start - tap.base) us, local stop +\(stop - tap.base) us, segment settled")
    }
}
