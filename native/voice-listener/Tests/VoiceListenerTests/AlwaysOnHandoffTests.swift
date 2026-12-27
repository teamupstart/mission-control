import AVFoundation
import XCTest
@testable import VoiceListener

/// Always-on speech and spoken replies: what holds a reply back, for how long, and what survives when
/// a reply takes the speaker anyway.
@MainActor final class AlwaysOnHandoffTests: XCTestCase {
    /// Records each request and accepts it, so a test can read what reached the daemon.
    final class RecordingProtocol: URLProtocol {
        struct Sent { let path: String; let headers: [String: String]; let body: [String: Any] }
        private static let lock = NSLock()
        nonisolated(unsafe) private static var recorded: [Sent] = []
        static func take() -> [Sent] { lock.withLock { defer { recorded = [] }; return recorded } }
        static var sent: [Sent] { lock.withLock { recorded } }

        override class func canInit(with request: URLRequest) -> Bool { true }
        override class func canonicalRequest(for request: URLRequest) -> URLRequest { request }
        override func startLoading() {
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
            let sent = Sent(path: request.url!.path, headers: request.allHTTPHeaderFields ?? [:],
                            body: (try? JSONSerialization.jsonObject(with: body)) as? [String: Any] ?? [:])
            Self.lock.withLock { Self.recorded.append(sent) }
            client?.urlProtocol(self, didReceive: HTTPURLResponse(url: request.url!, statusCode: 200,
                httpVersion: nil, headerFields: nil)!, cacheStoragePolicy: .notAllowed)
            client?.urlProtocol(self, didLoad: Data(#"{"accepted":true}"#.utf8))
            client?.urlProtocolDidFinishLoading(self)
        }
        override func stopLoading() {}
    }

    override func setUp() { _ = RecordingProtocol.take() }

    private func makeDaemon() throws -> Daemon {
        let config = URLSessionConfiguration.ephemeral
        config.protocolClasses = [RecordingProtocol.self]
        let token = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        try Data("test".utf8).write(to: token)
        defer { try? FileManager.default.removeItem(at: token) }
        return Daemon(environment: ["MISSION_VOICE_DAEMON_URL": "http://127.0.0.1",
            "MISSION_VOICE_TOKEN_FILE": token.path, "MISSION_VOICE_MODEL_DIR": token.deletingLastPathComponent().path], configuration: config)
    }

    /// The production microphone, gate and voice detector, fed samples in place of an input device.
    @MainActor private final class Tap {
        let mic: Microphone
        private let format = AVAudioFormat(standardFormatWithSampleRate: 16_000, channels: 1)!
        private let base = uptimeUs() - 20_000_000
        private var position: Int64 = 0

        init(_ batch: Capture, conversation: ConversationDirective? = nil) throws {
            let engine = TapFixtureEngine()
            try engine.enableManualRenderingMode(.offline, format: format, maximumFrameCount: 1024)
            XCTAssertTrue(engine.inputNode.setManualRenderingInputPCMFormat(format) { _ in nil })
            engine.connect(engine.inputNode, to: engine.mainMixerNode, format: format)
            mic = try Microphone(selection: "system-default", endOfSpeechMs: 500, limit: .oneMinute, conversation: conversation,
                devices: [], engine: engine,
                onSpeechStart: { [daemon = batch.daemon, revision = batch.revision, heard = batch.speechHeard] onset in
                    heard.set()
                    daemon.startSpeech(onset, revision: revision)
                },
                onSegmentDropped: { [daemon = batch.daemon, revision = batch.revision] onset, _ in
                    daemon.settleSpeech(onset, revision: revision)
                }, onStopped: { _ in })
            batch.conversation = conversation
            batch.mic = mic
        }

        func feed(seconds: Double, speech: Bool) throws {
            let buffer = try XCTUnwrap(AVAudioPCMBuffer(pcmFormat: format, frameCapacity: 320))
            buffer.frameLength = 320
            for i in 0..<Int(seconds * 50) {
                let frequency = 145 + Double(i % 6) * 9
                for n in 0..<320 {
                    buffer.floatChannelData![0][n] = speech ? 0.12 * Float(sin(2 * Double.pi * frequency * Double(n) / 16_000)) : 0
                }
                let time = Double(base) / 1e6 + Double(position) / 16_000
                mic.consume(buffer, at: AVAudioTime(hostTime: AVAudioTime.hostTime(forSeconds: time), sampleTime: position, atRate: 16_000))
                position += 320
            }
        }

        /// Host microseconds just after the last sample fed.
        var now: Int64 { base + position * 1_000_000 / 16_000 + 1000 }
    }

    func testTheLeaseBoundsOneStretchOfSpeechAndRestartsOnlyAfterSilence() {
        let limit = SpeechLease.limitUs(.oneMinute)
        XCTAssertEqual(limit, 90_000_000)
        XCTAssertEqual(SpeechLease.limitUs(.fiveMinutes), 330_000_000, "a long message is not reported as over while it is spoken")
        var lease = SpeechLease()
        XCTAssertEqual(lease.count(0, at: 0, limitUs: limit), 0)
        XCTAssertEqual(lease.count(1, at: 1_000_000, limitUs: limit), 1)
        // Noise that begins a phrase before the last one settles never reaches zero, so it is one stretch.
        XCTAssertEqual(lease.count(2, at: 60_000_000, limitUs: limit), 2)
        XCTAssertEqual(lease.count(1, at: 90_999_999, limitUs: limit), 1)
        XCTAssertEqual(lease.count(1, at: 91_000_000, limitUs: limit), 0, "the lease ended")
        XCTAssertEqual(lease.count(3, at: 200_000_000, limitUs: limit), 0, "and stays ended through the same stretch")
        XCTAssertEqual(lease.count(0, at: 201_000_000, limitUs: limit), 0)
        XCTAssertEqual(lease.count(1, at: 202_000_000, limitUs: limit), 1, "speech after silence starts a fresh lease")
    }

    func testTheListenerReportsNoOpenSpeechWhenTheLeaseEndsAndCountsAgainAfterSilence() async throws {
        let leaseUs: Int64 = 400_000
        let daemon = try makeDaemon()
        let listener = Listener(daemon: daemon, microphonePermission: { "granted" }, speechLeaseLimitUs: { _ in leaseUs })
        func reports() -> [String?] {
            RecordingProtocol.sent.filter { $0.path.hasSuffix("/dictation") }.map { $0.headers["x-voice-speech-open"] }
        }
        func waitForReports(_ count: Int) async throws {
            let deadline = ContinuousClock.now + .seconds(5)
            while reports().count < count && ContinuousClock.now < deadline { try await Task.sleep(for: .milliseconds(5)) }
        }
        let noisy = Capture("noisy", daemon: daemon)
        daemon.startSpeech(1000, revision: "noisy")
        let started = uptimeUs()
        listener.current = noisy
        try await waitForReports(1)
        XCTAssertEqual(reports(), ["1"])
        XCTAssertEqual(listener.dictationOpen.speech, 1)

        // Nothing settles and nothing else touches the listener. Only the lease's own timer can report.
        try await waitForReports(2)
        XCTAssertEqual(reports(), ["1", "0"], "a reply is no longer held back")
        XCTAssertGreaterThanOrEqual(uptimeUs() - started, leaseUs, "and not before the lease was over")
        XCTAssertEqual(daemon.openSpeech(revision: "noisy"), 1, "although the speech never settled")
        XCTAssertEqual(listener.dictationOpen.speech, 0, "each poll repeats the same answer")

        // Silence ends the stretch. Later speech is counted under a lease, and a timer, of its own.
        noisy.cancel()
        listener.current = nil
        let next = Capture("next", daemon: daemon)
        daemon.startSpeech(2000, revision: "next")
        let restarted = uptimeUs()
        listener.current = next
        try await waitForReports(4)
        XCTAssertEqual(reports(), ["1", "0", "1", "0"])
        XCTAssertGreaterThanOrEqual(uptimeUs() - restarted, leaseUs)
        XCTAssertEqual(daemon.openSpeech(revision: "next"), 1)
        next.cancel()
        listener.current = nil
    }

    func testAStretchThatSettlesDoesNotShortenTheNextLease() async throws {
        let daemon = try makeDaemon()
        let listener = Listener(daemon: daemon, microphonePermission: { "granted" }, speechLeaseLimitUs: { _ in 600_000 })
        for revision in ["first", "second"] {
            let batch = Capture(revision, daemon: daemon)
            daemon.startSpeech(1000, revision: revision)
            let started = uptimeUs()
            listener.current = batch
            // The second stretch is still open when the first one's lease would have ended.
            try await Task.sleep(for: .milliseconds(400))
            if uptimeUs() - started < 600_000 { XCTAssertEqual(listener.dictationOpen.speech, 1, revision) }
            batch.cancel()
            listener.current = nil
            XCTAssertEqual(listener.dictationOpen.speech, 0)
        }
    }

    func testSpeechIsOpenFromItsOnsetUntilItsWordsSettleAndNeverWhileQuiet() throws {
        let batch = Capture("always-on", daemon: try makeDaemon())
        let tap = try Tap(batch)
        defer { batch.cancel() }
        try tap.feed(seconds: 2, speech: false)
        XCTAssertEqual(batch.openSpeech, 0, "an open microphone that hears nothing holds no reply back")
        try tap.feed(seconds: 1, speech: true)
        XCTAssertEqual(batch.openSpeech, 1, "a phrase still being spoken")
        let onset = try XCTUnwrap(tap.mic.preview?.speechStartHostUs)
        try tap.feed(seconds: 1, speech: false)
        XCTAssertNil(tap.mic.preview, "the phrase ended at its pause")
        XCTAssertEqual(batch.openSpeech, 1, "and is still queued for decoding and posting")
        batch.daemon.settleSpeech(onset, revision: batch.revision, accepted: true)
        XCTAssertEqual(batch.openSpeech, 0)
    }

    func testAFormAnswerIsOpenSpeechWhileItsFeedIsActiveAndAnIdleFormIsNot() throws {
        let batch = Capture("form", daemon: try makeDaemon())
        let tap = try Tap(batch)
        defer { batch.cancel() }
        batch.updateFormFeed("stream")
        try tap.feed(seconds: 1, speech: false)
        XCTAssertNotNil(batch.formFeed)
        XCTAssertEqual(batch.openSpeech, 0, "an open form nobody is answering holds no reply back")
        try tap.feed(seconds: 1, speech: true)
        XCTAssertEqual(batch.openSpeech, 1)
    }

    func testAConversationAndAHeldMessageAreNotCountedAsAlwaysOnSpeech() throws {
        let daemon = try makeDaemon()
        let call = Capture("call", daemon: daemon)
        call.conversation = ConversationDirective(generation: "call", overlap: nil)
        daemon.startSpeech(1000, revision: "call")
        let hold = Capture("grant:1", daemon: daemon, direct: true, held: true)
        daemon.startSpeech(1000, revision: "grant:1")
        XCTAssertEqual([call.openSpeech, hold.openSpeech], [0, 0])
        call.cancel()
        hold.cancel()
    }

    func testAReplyKeepsFinishedPhrasesAndMarksTheOneItCutOff() async throws {
        let batch = Capture("always-on", daemon: try makeDaemon())
        let tap = try Tap(batch)
        batch.updateFormFeed("stream")
        try tap.feed(seconds: 0.5, speech: false)
        try tap.feed(seconds: 1, speech: true)
        let finished = try XCTUnwrap(tap.mic.preview?.speechStartHostUs)
        try tap.feed(seconds: 1, speech: false)
        try tap.feed(seconds: 1, speech: true)
        let open = try XCTUnwrap(tap.mic.preview?.speechStartHostUs)
        XCTAssertGreaterThan(open, finished)
        XCTAssertEqual(batch.openSpeech, 2)

        batch.finishSpeech(at: tap.now)
        XCTAssertNil(batch.mic, "the microphone is closed before the pause is acknowledged")
        XCTAssertFalse(tap.mic.isRunning)
        XCTAssertEqual(batch.releasedSegments.map(\.speechStartHostUs), [open])
        XCTAssertEqual(batch.cutOffOnset, open)
        XCTAssertEqual(batch.openSpeech, 2, "both phrases still have to reach the daemon")
        try tap.feed(seconds: 1, speech: true)
        XCTAssertEqual(batch.openSpeech, 2, "a stopped tap hears nothing more")

        var kept: [Int64] = []
        await batch.consumeSegments(tap.mic.segments) { kept.append($0.speechStartHostUs) }
        XCTAssertEqual(kept, [finished], "the finished phrase is still there to decode")

        // Only the answer that was cut off is withdrawn from the form. The finished one waits for its words.
        let deadline = ContinuousClock.now + .seconds(5)
        func invalidated() -> [Int64] {
            RecordingProtocol.sent.filter { $0.path.hasSuffix("/form-activity") && $0.body["phase"] as? String == "invalidated" }
                .compactMap { ($0.body["onsetUs"] as? NSNumber)?.int64Value }
        }
        while invalidated().isEmpty && ContinuousClock.now < deadline { try await Task.sleep(for: .milliseconds(10)) }
        XCTAssertEqual(invalidated(), [open])
        batch.cancel()
        XCTAssertEqual(batch.openSpeech, 0, "discarding the capture settles everything it held")
    }

    func testTheHandoffCarriesBothCountsAndTheCutOffMark() async throws {
        let daemon = try makeDaemon()
        _ = try await daemon.directive(revision: nil, microphonePaused: true) { DictationCount(held: 0, speech: 2, seq: 7) }
        daemon.reportDictation(DictationCount(held: 1, speech: 0, seq: 8))
        for cutOff in [false, true] {
            _ = try await daemon.postUtterance(revision: "always-on", capture: (1, 2, 3), body: Data("{}".utf8), cutOff: cutOff)
        }
        let deadline = ContinuousClock.now + .seconds(5)
        while RecordingProtocol.sent.count < 4 && ContinuousClock.now < deadline { try await Task.sleep(for: .milliseconds(10)) }
        let sent = RecordingProtocol.take()
        let poll = try XCTUnwrap(sent.first { $0.path.hasSuffix("/directive") })
        XCTAssertEqual(["x-voice-dictation-open", "x-voice-speech-open", "x-voice-dictation-seq"].map { poll.headers[$0] }, ["0", "2", "7"])
        let report = try XCTUnwrap(sent.first { $0.path.hasSuffix("/dictation") })
        XCTAssertEqual(report.headers["x-voice-speech-open"], "0")
        XCTAssertEqual(Set(report.body.keys), ["open", "seq"], "an older daemon refuses an unknown field")
        XCTAssertEqual(sent.filter { $0.path.hasSuffix("/utterances") }.map { $0.headers["x-voice-cut-off"] }, [nil, "1"])
    }
}
