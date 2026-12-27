import AVFoundation
import XCTest
@testable import VoiceListener

// The test drives tap callbacks explicitly so it can release between two buffers.
final class TapFixtureEngine: AVAudioEngine, @unchecked Sendable {
    private var started = false
    override var isRunning: Bool { started }
    override func start() throws { started = true }
    override func stop() { started = false }
}

final class ListenerTests: XCTestCase {
    func testPlaybackAlignmentYieldsToCPUOnlyLookaheadAndCapture() {
        XCTAssertFalse(PlaybackAlignment.allowed(cpuOnly: true, part: nil, busy: false))
        XCTAssertFalse(PlaybackAlignment.allowed(cpuOnly: false, part: 1, busy: false))
        XCTAssertFalse(PlaybackAlignment.allowed(cpuOnly: false, part: nil, busy: true))
        XCTAssertTrue(PlaybackAlignment.allowed(cpuOnly: false, part: nil, busy: false))
    }

    func testPlaybackRecoveryKeepsAcceptedOnsetsAndRejectsRegressingTail() {
        let accepted = [PlaybackWord(text: "Steve.", startMs: 200)]
        let shifted = PlaybackWord(text: "Steve", startMs: 100)
        let check = PlaybackWord(text: "check", startMs: 1050)
        let early = PlaybackWord(text: "check", startMs: 180)
        let tail = PlaybackWord(text: "the", startMs: 900)
        func merge(_ words: [PlaybackWord]) -> [Double]? {
            PlaybackAlignment.extending(accepted, with: words)?.map(\.startMs)
        }
        XCTAssertEqual(merge([shifted, check]), [200, 1050])
        XCTAssertNil(merge([shifted, early]), "Restoring Steve would put check before it")
        XCTAssertNil(merge([shifted, check, tail]), "The entire recovery tail must be ordered")
        XCTAssertNil(merge([check, tail]), "A different opening cannot extend the accepted prefix")
    }

    func testPlaybackWordSequenceRejectsShiftedSharedInitials() {
        let words = [PlaybackWord(text: "Please", startMs: 0), PlaybackWord(text: "check", startMs: 250),
                     PlaybackWord(text: "cheese.", startMs: 500)]
        let please = [PlaybackWord(text: "▁Please", startMs: 0)]
        let check = [PlaybackWord(text: "▁che", startMs: 400), PlaybackWord(text: "ck", startMs: 450)]
        let cheese = [PlaybackWord(text: "▁che", startMs: 700), PlaybackWord(text: "ese", startMs: 750)]
        let extra = [PlaybackWord(text: "▁che", startMs: 280), PlaybackWord(text: "ers", startMs: 310)]
        XCTAssertEqual(Recognizer.playbackPrefix(words, tokens: please + check + cheese).map(\.startMs), [0, 400, 700])
        XCTAssertEqual(Recognizer.playbackPrefix(words, tokens: please + cheese).map(\.text), ["Please"])
        XCTAssertEqual(Recognizer.playbackPrefix(words, tokens: please + extra + check + cheese).map(\.text), ["Please"])
        XCTAssertEqual(Recognizer.playbackPrefix(words, tokens: please + check + extra + cheese).map(\.text), ["Please", "check"])
    }

    func testPlaybackWordAlternativeRequiresReferencePositionAndTime() {
        let primary = [PlaybackWord(text: "the", startMs: 0), PlaybackWord(text: "build", startMs: 500)]
        let tokens = [PlaybackWord(text: "▁the", startMs: 0), PlaybackWord(text: "▁bild", startMs: 520)]
        var alignment = PlaybackAlignment(alternatives: [[], [PlaybackWord(text: "▁build", startMs: 550)]],
                                          reference: ["the", "build"])
        func starts() -> [Double] {
            Recognizer.playbackPrefix(primary, tokens: tokens, alignment: alignment).map(\.startMs)
        }
        XCTAssertEqual(starts(), [0, 550])
        alignment.reference = ["the", "bill"]
        XCTAssertEqual(starts(), [0])
        alignment.reference = ["the", "build"]
        alignment.alternatives = [[PlaybackWord(text: "build", startMs: 550)], []]
        XCTAssertEqual(starts(), [0])
        alignment.alternatives = [[], [PlaybackWord(text: "build", startMs: 700)]]
        XCTAssertEqual(starts(), [0])
    }

    func testPlaybackWordBoundariesFollowTimedTokens() {
        let reference = ["テスト", "は", "成功"]
        let primary = [PlaybackWord(text: "テスト", startMs: 80), PlaybackWord(text: "は", startMs: 480),
                       PlaybackWord(text: "成功", startMs: 740)]
        let grouped = [PlaybackWord(text: "▁テストは成功", startMs: 90)]
        let tokens = [PlaybackWord(text: "▁テ", startMs: 90), PlaybackWord(text: "スト", startMs: 200),
                      PlaybackWord(text: "は", startMs: 500), PlaybackWord(text: "成", startMs: 720),
                      PlaybackWord(text: "功", startMs: 920)]
        func starts(_ first: [PlaybackWord], _ second: [PlaybackWord]) -> [Double] {
            Recognizer.segmentedPlayback(reference, primary: first, secondary: second).map(\.startMs)
        }
        XCTAssertEqual(starts(primary, grouped), [90, 480, 740])
        XCTAssertEqual(starts(grouped, tokens), [90, 500, 720])
        XCTAssertEqual(starts(primary, tokens), [90, 500, 740])
        XCTAssertEqual(starts(grouped, grouped), [90], "a single acoustic timestamp cannot time three segments")
        XCTAssertTrue(starts(primary, Array(tokens.dropLast())).isEmpty)
    }

    func testPlaybackWordsUnspacedRecording() async throws {
        let env = ProcessInfo.processInfo.environment
        guard let models = env["MISSION_VOICE_MODEL_DIR"], let path = env["MC_E2E_JAPANESE_WAV"] else {
            throw XCTSkip("Supply the local FluidAudio model revision and Japanese recording.")
        }
        let wav = try Data(contentsOf: URL(fileURLWithPath: path))
        let recognizer = try await Recognizer(directory: URL(fileURLWithPath: models))
        var alignment = PlaybackAlignment()
        let started = ContinuousClock.now
        let initial = try await recognizer.playbackWords(wav, recovery: false, alignment: &alignment)
        XCTAssertFalse(initial.isEmpty)
        alignment.reference = ["テスト", "は", "成功", "しま", "した"]
        let words = try await recognizer.playbackWords(wav, recovery: true, alignment: &alignment)
        print("Japanese first pass", initial.map { ($0.text, $0.startMs) })
        print("Japanese recovery in \(started.duration(to: .now))", words.map { ($0.text, $0.startMs) })
        XCTAssertEqual(words.map(\.key), alignment.reference)
        // Kyoko's recording has a pause before 成功, then two separate
        // sibilants in しました. None of the starts are evenly interpolated.
        for (word, range) in zip(words, [60.0...140, 440...590, 720...830, 1270...1420, 1560...1700]) {
            XCTAssertTrue(range.contains(word.startMs), "\(word) outside \(range)")
        }
        // Pass the actual native reports to the browser test on the same WAV.
        let reports = try JSONEncoder().encode(["initial": initial, "recovered": words])
        try reports.write(to: URL(fileURLWithPath: path + ".json"), options: .atomic)
    }

    func testPlaybackWordsKeepTheRecordedPause() async throws {
        guard let models = ProcessInfo.processInfo.environment["MISSION_VOICE_MODEL_DIR"] else {
            throw XCTSkip("Supply the local FluidAudio model revision.")
        }
        let root = URL(fileURLWithPath: #filePath).deletingLastPathComponent().deletingLastPathComponent()
            .deletingLastPathComponent().deletingLastPathComponent().deletingLastPathComponent()
        var wav = try Data(contentsOf: root.appending(path: "test/fixtures/voice/steve-check-the-build.wav")).prefix(44 + 1800 * 32)
        // Same trailing-silence trim as the browser fixture.
        withUnsafeBytes(of: UInt32(wav.count - 8)) { wav.replaceSubrange(4..<8, with: $0) }
        withUnsafeBytes(of: UInt32(wav.count - 44)) { wav.replaceSubrange(40..<44, with: $0) }
        let recognizer = try await Recognizer(directory: URL(fileURLWithPath: models))
        var alignment = PlaybackAlignment()
        let initial = try await recognizer.playbackWords(wav, recovery: false, alignment: &alignment)
        alignment.reference = ["steve", "check", "the", "build"]
        let words = try await recognizer.playbackWords(wav, recovery: true, alignment: &alignment)
        print("First pass", initial.map { ($0.text, $0.startMs) })
        XCTAssertEqual(initial.first?.startMs, words.first?.startMs)
        XCTAssertEqual(words.map { Recognizer.core($0.text) }, ["steve", "check", "the", "build"])
        let build = try XCTUnwrap(words.last)
        XCTAssertGreaterThan(build.startMs, 1400)
        XCTAssertLessThan(build.startMs, 1700)
        let check = try XCTUnwrap(words.first { $0.text.lowercased().hasPrefix("check") })
        print("Recorded word starts in ms", words.map { ($0.text, $0.startMs) })
        XCTAssertEqual(words.first?.text.lowercased().trimmingCharacters(in: .punctuationCharacters), "steve")
        XCTAssertGreaterThanOrEqual(check.startMs, 1000)
        XCTAssertLessThan(check.startMs, 1250)
        let mono = wav.dropFirst(44).withUnsafeBytes { bytes in
            stride(from: 0, to: bytes.count, by: 2).map { Float(bytes.loadUnaligned(fromByteOffset: $0, as: Int16.self)) / 32768 }
        }
        let early = try XCTUnwrap((8000..<9600).first { abs(mono[$0]) >= 0.003 })
        let candidates = [PlaybackWord(text: "Steve", startMs: 200),
                          PlaybackWord(text: "check", startMs: Double(early) / 16)]
        let aligned = try await recognizer.alignedPlaybackWords(candidates, mono: mono, recovery: true, alignment: &alignment)
        let second = try XCTUnwrap(aligned.last)
        XCTAssertEqual(second.text, "check")
        XCTAssertGreaterThanOrEqual(second.startMs, 1000)
        XCTAssertEqual(aligned.filter { $0.startMs <= 900 }.map(\.text), ["Steve"])
        print("Audible previous word at \(Double(early) / 16) ms, verified check at \(second.startMs) ms")
    }

    func testNativePreviewDiscoversFocusAfterSpeechOnset() async throws {
        // Only a mid-phrase focus check gets a positive response. Preview delivery
        // models a subsequent blur, so the same capture must be able to check again.
        final class FocusProtocol: URLProtocol {
            override class func canInit(with request: URLRequest) -> Bool { true }
            override class func canonicalRequest(for request: URLRequest) -> URLRequest { request }
            override func startLoading() {
                var body = request.httpBody ?? Data()
                if let stream = request.httpBodyStream {
                    stream.open()
                    defer { stream.close() }
                    var buffer = [UInt8](repeating: 0, count: 1024)
                    let size = stream.read(&buffer, maxLength: buffer.count)
                    if size > 0 { body = Data(buffer.prefix(size)) }
                }
                struct Phase: Decodable { let phase: String }
                let focused = (try? JSONDecoder().decode(Phase.self, from: body).phase) == "focus"
                let response = HTTPURLResponse(url: request.url!, statusCode: 200, httpVersion: nil,
                                               headerFields: focused ? ["x-voice-dictation": "1"] : [:])!
                client?.urlProtocol(self, didReceive: response, cacheStoragePolicy: .notAllowed)
                client?.urlProtocolDidFinishLoading(self)
            }
            override func stopLoading() {}
        }
        let token = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        try Data("test".utf8).write(to: token)
        defer { try? FileManager.default.removeItem(at: token) }
        let configuration = URLSessionConfiguration.ephemeral
        configuration.protocolClasses = [FocusProtocol.self]
        let daemon = Daemon(environment: ["MISSION_VOICE_DAEMON_URL": "http://127.0.0.1",
                                          "MISSION_VOICE_TOKEN_FILE": token.path, "MISSION_VOICE_MODEL_DIR": token.deletingLastPathComponent().path],
                            configuration: configuration)
        _ = try await daemon.request("voice/listener/hello")
        daemon.startSpeech(10, revision: "test")
        let gained = await daemon.shouldPreview(10, revision: "test")
        XCTAssertTrue(gained)
        try await daemon.preview("Steve", onset: 10, revision: "test")
        XCTAssertFalse(daemon.isDictating(10, revision: "test"))
        let regained = await daemon.shouldPreview(10, revision: "test")
        XCTAssertTrue(regained)
        daemon.settleSpeech(10, revision: "test", accepted: true)
        let finished = await daemon.shouldPreview(10, revision: "test")
        XCTAssertFalse(finished)
    }

    @MainActor func testPreviewLoopPublishesGrowingWordsBeforeFinalSpeech() async throws {
        var gate = SpeechGate(endOfSpeechMs: 500)
        var ticks = 0
        var phases: [String] = []
        var texts: [String] = []
        var onsets: [Int64] = []
        var decodedLengths: [Int] = []
        let frame = Array(repeating: Float(0.25), count: 320)
        var endNs: Int64 = 1_000_000_000
        await runTranscriptPreview(isRunning: { ticks < 4 }, snapshot: { gate.preview }, pendingOnset: { nil },
            decode: { segment in
                decodedLengths.append(segment.samples.count)
                if decodedLengths.count == 1 { throw URLError(.cannotDecodeContentData) }
                return decodedLengths.count == 2 ? "ordinary" : "ordinary words"
            }, report: { phase, onset, text in
                phases.append(phase)
                if let text { texts.append(text) }
                if let onset { onsets.append(onset) }
                return true
            }, pause: {
                while decodedLengths.count < ticks { await Task.yield() }
                ticks += 1
                if ticks <= 3 {
                    endNs += 20_000_000
                    XCTAssertNil(gate.feed(frame, active: true, endNs: endNs, toUnixMs: { $0 / 1_000_000 }))
                }
            })
        XCTAssertEqual(phases, ["ready", "audio", "audio", "words", "audio", "words"])
        XCTAssertEqual(texts, ["ordinary", "ordinary words"])
        XCTAssertEqual(decodedLengths, [320, 640, 960])
        var completed: Segment?
        for _ in 0..<25 {
            endNs += 20_000_000
            completed = gate.feed(Array(repeating: 0, count: 320), active: false, endNs: endNs,
                                  toUnixMs: { $0 / 1_000_000 })
        }
        let final = try XCTUnwrap(completed)
        XCTAssertEqual(onsets, Array(repeating: final.speechStartHostUs, count: 5))
        XCTAssertEqual(Array(final.samples.prefix(960)), frame + frame + frame)
    }

    @MainActor func testAudioHeartbeatContinuesWhilePreviewDecodeIsSuspended() async {
        var gate = SpeechGate(endOfSpeechMs: 500)
        _ = gate.feed(Array(repeating: Float(0.25), count: 320), active: true, endNs: 1_000_000_000,
                      toUnixMs: { $0 / 1_000_000 })
        var resume: CheckedContinuation<Void, Never>?
        var beats = 0
        var attempts = 0
        await runTranscriptPreview(isRunning: { beats < 10 }, snapshot: { gate.preview }, pendingOnset: { nil },
            decode: { _ in
                attempts += 1
                await withCheckedContinuation { resume = $0 }
                return nil
            }, report: { phase, _, _ in
                XCTAssertEqual(phase, "audio")
                beats += 1
                return true
            }, pause: { while resume == nil { await Task.yield() } })
        resume?.resume()
        XCTAssertEqual(beats, 10)
        XCTAssertEqual(attempts, 1)
    }

    func testHeldPostDeadlineCancelsAnUnansweredRequest() async throws {
        let cancelled = expectation(description: "pending send cancelled")
        do {
            _ = try await Daemon.postWithHeldRetries(revision: "held", budget: .milliseconds(100)) {
                do { try await Task.sleep(for: .seconds(60)) }
                catch { cancelled.fulfill(); throw error }
                throw URLError(.badServerResponse)
            }
            XCTFail("A stalled send must expire")
        } catch let error as URLError {
            XCTAssertEqual(error.code, .timedOut)
        }
        await fulfillment(of: [cancelled], timeout: 1)
    }

    func testStereoDeviceConversionSilenceAndFreshSegmentAfterMute() throws {
        let stereo = AVAudioFormat(standardFormatWithSampleRate: 48_000, channels: 2)!
        let frame = AVAudioPCMBuffer(pcmFormat: stereo, frameCapacity: 960)!
        frame.frameLength = 960
        func fill(_ amplitude: Float) {
            for channel in 0..<2 {
                for i in 0..<Int(frame.frameLength) {
                    frame.floatChannelData![channel][i] = amplitude * sin(Float(i) * 2 * .pi * 400 / 48_000)
                }
            }
        }
        var tap = try InputSegmenter(source: stereo)
        var start = 2000
        func consume() -> [Segment] {
            defer { start += 20 }
            return tap.consume(frame, at: AVAudioTime(hostTime: AVAudioTime.hostTime(forSeconds: Double(start) / 1000)))
        }
        fill(0.1)
        for _ in 0..<15 { XCTAssertTrue(consume().isEmpty) }
        XCTAssertNotNil(tap.preview, "Detected PCM is available before end of speech")
        tap = try InputSegmenter(source: stereo) // Discard partial speech and converter history on mute.
        fill(0)
        for _ in 0..<90 { XCTAssertTrue(consume().isEmpty) }
        XCTAssertNil(tap.preview, "Silent frames do not start a transcript")
        fill(0.1)
        for _ in 0..<15 { XCTAssertTrue(consume().isEmpty) }
        let preview = try XCTUnwrap(tap.preview)
        fill(0)
        let segments = (0..<110).flatMap { _ in consume() }
        XCTAssertEqual(segments.count, 1)
        let segment = try XCTUnwrap(segments.first)
        XCTAssertEqual(preview.speechStartHostUs, segment.speechStartHostUs)
        XCTAssertEqual(preview.samples, Array(segment.samples.prefix(preview.samples.count)))
        // The 300 ms stereo tone spans 4,800 output samples, regardless of when
        // the detector starts treating the steady part of the tone as background.
        let firstTone = try XCTUnwrap(segment.samples.firstIndex { abs($0) > 0.05 })
        let lastTone = try XCTUnwrap(segment.samples.lastIndex { abs($0) > 0.05 })
        XCTAssertEqual(Double(lastTone - firstTone + 1), 4_800, accuracy: 40)
        XCTAssertGreaterThan(segment.startedAtHostMs, 3000)
    }

    func testRosterCorrectionPreservesStandaloneCancelAndItsPunctuation() async {
        for original in ["Cancel.", "CANCEL!", "cancel", "“Cancel”"] {
            var text = original
            var words = [TimedWord(text: original, startMs: 80, endMs: 320)]
            await Recognizer.applyAddressCorrection("Voice", in: 0..<1, roster: ["Voice"], text: &text, words: &words)
            XCTAssertEqual(text, original)
            XCTAssertEqual(words.map(\.text), [original])
        }
    }

    func testRosterCorrectionPreservesInbox() async {
        for original in ["Inbox!", "Um, INBOX."] {
            var text = original
            var words = original.split(separator: " ").map {
                TimedWord(text: String($0), startMs: 80, endMs: 320)
            }
            await Recognizer.applyAddressCorrection("Index", in: 0..<words.count, roster: ["Index"], text: &text, words: &words)
            XCTAssertEqual(text, original)
            XCTAssertEqual(words.map(\.text).joined(separator: " "), original)
        }
        // A valid proposal to replace only the filler must also leave the command intact.
        var text = "Um, Inbox."
        var words = [TimedWord(text: "Um,", startMs: 0, endMs: 150), TimedWord(text: "Inbox.", startMs: 175, endMs: 500)]
        await Recognizer.applyAddressCorrection("Un", in: 0..<1, roster: ["Un"], text: &text, words: &words)
        XCTAssertEqual(text, "Um, Inbox.")
        XCTAssertEqual(words.map(\.text), ["Um,", "Inbox."])

        text = "Buzz inbox"
        words[0].text = "Buzz"
        words[1].text = "inbox"
        await Recognizer.applyAddressCorrection("Bzz", in: 0..<1, roster: [], text: &text, words: &words)
        XCTAssertEqual(text, "Buzz inbox")
        XCTAssertEqual(words.map(\.text), ["Buzz", "inbox"])
        await Recognizer.applyAddressCorrection("Bzz", in: 0..<1, roster: ["Bzz"], checkInboxRewrite: { original, corrected in
            XCTAssertEqual(original, "Buzz inbox")
            XCTAssertEqual(corrected, "Bzz inbox")
            return true
        }, text: &text, words: &words)
        XCTAssertEqual(text, "Bzz inbox")
        XCTAssertEqual(words.map(\.text), ["Bzz", "inbox"])
    }

    func testInboxCommandGrammar() {
        for command in ["Inbox", "Um, Inbox.", "uh inbox", "♪ inbox", "[noise] inbox", "Bzz inbox", "frrr inbox", "The. Inbox."] {
            XCTAssertTrue(Recognizer.matchesInboxCommand(command), command)
        }
        for phrase in ["Buzz inbox", "the inbox", "Inbox Monitor", "Inbox Moniter, check the build", "Inbox please",
                       "um uh ah inbox", "uh-inbox!", "uh-inbox", "uh\u{2010}inbox!", "uh\u{2010}inbox",
                       "uh\u{2011}inbox!", "uh\u{2011}inbox", "uh_inbox!", "uh_inbox", "uh__inbox", "uh\u{203f}inbox"] {
            XCTAssertFalse(Recognizer.matchesInboxCommand(phrase), phrase)
        }
    }

    func testInboxCommandApostrophesAndQuotes() {
        for phrase in ["uh'inbox", "uh'inbox!", "uh’inbox", "uh’inbox!"] {
            XCTAssertFalse(Recognizer.matchesInboxCommand(phrase), phrase)
        }
        for command in ["'Inbox!'", "‘Inbox!’", "uh 'Inbox!'", "uh ‘Inbox!’", "‘uh’ Inbox"] {
            XCTAssertTrue(Recognizer.matchesInboxCommand(command), command)
        }
    }

    func testRosterCorrectionAllowsMultiwordAddressContainingInbox() async {
        var text = "Inbox Moniter, check the build"
        var words = text.split(separator: " ").enumerated().map {
            TimedWord(text: String($1), startMs: Double($0) * 300, endMs: Double($0) * 300 + 250)
        }
        await Recognizer.applyAddressCorrection("Inbox Monitor", in: 0..<2, roster: ["Inbox Monitor"], text: &text, words: &words)
        XCTAssertEqual(text, "Inbox Monitor, check the build")
        XCTAssertEqual(words.map(\.text), ["Inbox", "Monitor,", "check", "the", "build"])
    }

    func testRosterCorrectionPreservesInboxOutsideOpeningAddress() async {
        var text = "Steave, check the inbox."
        var words = text.split(separator: " ").enumerated().map {
            TimedWord(text: String($1), startMs: Double($0) * 300, endMs: Double($0) * 300 + 250)
        }
        await Recognizer.applyAddressCorrection("Steve", in: 0..<1, roster: ["Steve"], text: &text, words: &words)
        XCTAssertEqual(text, "Steve, check the inbox.")
        XCTAssertEqual(words.map(\.text), ["Steve,", "check", "the", "inbox."])
        XCTAssertEqual(words.map(\.startMs), [0, 300, 600, 900])
        XCTAssertEqual(words.map(\.endMs), [250, 550, 850, 1150])
    }

    func testRosterCorrectionPreservesAnOpeningSeparatorWord() async {
        for original in ["Bagel.", "bagel Carol, check the build", "BAGEL, Carol"] {
            var text = original
            var words = original.split(separator: " ").enumerated().map {
                TimedWord(text: String($1), startMs: Double($0) * 300, endMs: Double($0) * 300 + 250)
            }
            let decoded = words.map(\.text)
            await Recognizer.applyAddressCorrection("Carol", in: 0..<1, roster: ["Carol"], separator: "bagel", text: &text, words: &words)
            XCTAssertEqual(text, original)
            XCTAssertEqual(words.map(\.text), decoded)
        }
        // A quoted opening word is ordinary text to the daemon, so CTC may still correct it.
        for quoted in ["\"Bagel\" check it", "“Bagel” check it"] {
            var text = quoted
            var words = quoted.split(separator: " ").enumerated().map {
                TimedWord(text: String($1), startMs: Double($0) * 300, endMs: Double($0) * 300 + 250)
            }
            await Recognizer.applyAddressCorrection("Carol", in: 0..<1, roster: ["Carol"], separator: "bagel", text: &text, words: &words)
            XCTAssertNotEqual(text, quoted, quoted)
            XCTAssertTrue(text.contains("Carol"), text)
        }
        // Without a separator, or with a call sign spelled like it, the opening word is still corrected.
        var text = "Bagel."
        var words = [TimedWord(text: "Bagel.", startMs: 0, endMs: 250)]
        await Recognizer.applyAddressCorrection("Carol", in: 0..<1, roster: ["Carol"], text: &text, words: &words)
        XCTAssertEqual(text, "Carol.")
        text = "bagle, run it"
        words = [TimedWord(text: "bagle,", startMs: 0, endMs: 250), TimedWord(text: "run", startMs: 300, endMs: 400), TimedWord(text: "it", startMs: 450, endMs: 500)]
        await Recognizer.applyAddressCorrection("Bagel", in: 0..<1, roster: ["Bagel"], separator: "bagel", text: &text, words: &words)
        XCTAssertEqual(text, "Bagel, run it")
    }

    func testRosterCorrectionNeverRewritesTheFocusVerb() async {
        func timed(_ text: String) -> [TimedWord] {
            text.split(separator: " ").enumerated().map {
                TimedWord(text: String($1), startMs: Double($0) * 300, endMs: Double($0) * 300 + 250)
            }
        }
        let roster = ["Steve", "Luna", "Release Captain"]
        // A one-word suggestion over the verb itself, in any case and punctuation, quoted or bracketed too:
        // the daemon's grammar reads each of these as the command.
        for (original, name) in [("focus Steve", "Steve"), ("Focus, Luna.", "Luna"), ("FOCUS Steve", "Steve"),
                                 ("“focus Steve”", "Steve"), ("\"Focus, Luna.\"", "Luna"), ("(focus Steve)", "Steve")] {
            var text = original
            var words = timed(original)
            let decoded = words.map(\.text)
            await Recognizer.applyAddressCorrection(name, in: 0..<1, roster: roster, text: &text, words: &words)
            XCTAssertEqual(text, original, original)
            XCTAssertEqual(words.map(\.text), decoded, original)
        }
        // A longer suggestion whose range covers a lead word and the verb, which a comma would
        // otherwise let through as a two-word address.
        var text = "um focus, Steve"
        var words = timed(text)
        await Recognizer.applyAddressCorrection("Release Captain", in: 0..<2, roster: roster, text: &text, words: &words)
        XCTAssertEqual(text, "um focus, Steve")
        XCTAssertEqual(words.map(\.text), ["um", "focus,", "Steve"])
        XCTAssertEqual(words.map(\.endMs), [250, 550, 850])
    }

    func testRosterCorrectionNeverRewritesSwitchToOrSwapTo() async {
        func timed(_ text: String) -> [TimedWord] {
            text.split(separator: " ").enumerated().map {
                TimedWord(text: String($1), startMs: Double($0) * 300, endMs: Double($0) * 300 + 250)
            }
        }
        let roster = ["Steve", "Mitch", "Release Captain"]
        // The verb word before any form of "to" is the command the daemon reads, so it is never replaced.
        for original in ["switch to Steve", "Switch two, Steve.", "SWAP too Steve", "“swap 2 Steve”", "(Switch to Steve)"] {
            var text = original
            var words = timed(original)
            let decoded = words.map(\.text)
            await Recognizer.applyAddressCorrection("Mitch", in: 0..<1, roster: roster, text: &text, words: &words)
            XCTAssertEqual(text, original, original)
            XCTAssertEqual(words.map(\.text), decoded, original)
        }
        var text = "um switch to Steve"
        var words = timed(text)
        await Recognizer.applyAddressCorrection("Release Captain", in: 0..<2, roster: roster, text: &text, words: &words)
        XCTAssertEqual(text, "um switch to Steve")
        // Without its "to", "switch" is an ordinary word, corrected as before.
        text = "Switch, check the build"
        words = timed(text)
        await Recognizer.applyAddressCorrection("Mitch", in: 0..<1, roster: roster, text: &text, words: &words)
        XCTAssertEqual(text, "Mitch, check the build")
    }

    func testRosterCorrectionStillFixesAMisheardNameBeforeTheWordFocus() async {
        // An ordinary message to an agent that contains "focus" keeps its opening correction.
        var text = "Luka, focus on the failing test"
        var words = text.split(separator: " ").enumerated().map {
            TimedWord(text: String($1), startMs: Double($0) * 300, endMs: Double($0) * 300 + 250)
        }
        await Recognizer.applyAddressCorrection("Luna", in: 0..<1, roster: ["Steve", "Luna"], text: &text, words: &words)
        XCTAssertEqual(text, "Luna, focus on the failing test")
        XCTAssertEqual(words.map(\.text), ["Luna,", "focus", "on", "the", "failing", "test"])
        // And a misheard first name in a message without the word is corrected as before.
        text = "Stee, check the build"
        words = [TimedWord(text: "Stee,", startMs: 0, endMs: 250), TimedWord(text: "check", startMs: 300, endMs: 400),
                 TimedWord(text: "the", startMs: 450, endMs: 500), TimedWord(text: "build", startMs: 550, endMs: 700)]
        await Recognizer.applyAddressCorrection("Steve", in: 0..<1, roster: ["Steve", "Luna"], text: &text, words: &words)
        XCTAssertEqual(text, "Steve, check the build")
        XCTAssertEqual(words.map(\.text), ["Steve,", "check", "the", "build"])
    }

    @MainActor func testSeparatorEditWhileListeningReachesTheNextDecodeAndKeepsTheMicrophoneOpen() async throws {
        // Records the separator each decode is given, standing in for the speech model.
        final class RecordingTranscriber: SegmentTranscriber, @unchecked Sendable {
            var separators: [String?] = []
            func transcribe(_ segment: Segment, boosting: Never?, separator: String?, deferInboxRewrite: Bool) async throws -> Utterance? {
                separators.append(separator)
                return Utterance(text: "Steve, check the build", words: [], capturedAt: segment.capturedAt)
            }
        }
        let token = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        try Data("test".utf8).write(to: token)
        defer { try? FileManager.default.removeItem(at: token) }
        let daemon = Daemon(environment: ["MISSION_VOICE_DAEMON_URL": "http://127.0.0.1",
                                          "MISSION_VOICE_TOKEN_FILE": token.path, "MISSION_VOICE_MODEL_DIR": token.deletingLastPathComponent().path])
        let format = try XCTUnwrap(AVAudioFormat(standardFormatWithSampleRate: 16_000, channels: 1))
        let engine = TapFixtureEngine()
        try engine.enableManualRenderingMode(.offline, format: format, maximumFrameCount: 1024)
        XCTAssertTrue(engine.inputNode.setManualRenderingInputPCMFormat(format) { _ in nil })
        engine.connect(engine.inputNode, to: engine.mainMixerNode, format: format)
        let mic = try Microphone(selection: "system-default", endOfSpeechMs: 500, devices: [], engine: engine)
        XCTAssertTrue(mic.isRunning)

        // An Always-on capture opened with the default word, as the directive loop opens it.
        let capture = Capture("capture-1", daemon: daemon)
        capture.separator = "bagel"
        capture.mic = mic
        let recognizer = RecordingTranscriber()
        let segment = Segment(samples: [Float](repeating: 0, count: 160), startNs: 0, capturedAt: 0, firstVoicedSample: 0)
        _ = try await capture.transcribe(segment, using: recognizer, boosting: nil)

        // The operator edits the word while the same capture is listening.
        XCTAssertTrue(capture.applyLiveEdit(captureRevision: "capture-1", held: false, endOfSpeechMs: 800, separator: "pineapple", firstPreviewVoicedMs: nil))
        XCTAssertTrue(mic.isRunning, "a live edit must not close the microphone")
        XCTAssertTrue(capture.mic === mic, "a live edit keeps the same open input")
        _ = try await capture.transcribe(segment, using: recognizer, boosting: nil)
        XCTAssertEqual(recognizer.separators, ["bagel", "pineapple"], "the decode after the edit uses the edited word")

        // A directive for another capture, or a held capture, reopens instead and leaves the word alone.
        XCTAssertFalse(capture.applyLiveEdit(captureRevision: "capture-2", held: false, endOfSpeechMs: 800, separator: "kiwi", firstPreviewVoicedMs: nil))
        XCTAssertFalse(capture.applyLiveEdit(captureRevision: "capture-1", held: true, endOfSpeechMs: 800, separator: "kiwi", firstPreviewVoicedMs: nil))
        XCTAssertFalse(capture.applyLiveEdit(captureRevision: nil, held: false, endOfSpeechMs: 800, separator: "kiwi", firstPreviewVoicedMs: nil))
        XCTAssertEqual(capture.separator, "pineapple")
        mic.stop()
        XCTAssertFalse(capture.applyLiveEdit(captureRevision: "capture-1", held: false, endOfSpeechMs: 800, separator: "kiwi", firstPreviewVoicedMs: nil),
                       "a stopped microphone cannot take a live edit")
        XCTAssertEqual(capture.separator, "pineapple")
    }

    func testMultiWordRosterCorrectionAlignsTimingLabelsWithinDecoderSpan() async {
        var text = "maryjane,  ask mare tomorrow!"
        var words = [
            TimedWord(text: "maryjane,", startMs: 120, endMs: 375),
            TimedWord(text: "ask", startMs: 410, endMs: 490),
            TimedWord(text: "mare", startMs: 500, endMs: 580),
            TimedWord(text: "tomorrow!", startMs: 600, endMs: 730)
        ]
        let roster = ["Mary Jane", "Mary"]
        await Recognizer.applyAddressCorrection("Mary", in: 2..<3, roster: roster, text: &text, words: &words)
        await Recognizer.applyAddressCorrection("Mary Jane", in: 0..<1, roster: roster, text: &text, words: &words)
        XCTAssertEqual(text, "Mary Jane,  ask mare tomorrow!")
        XCTAssertEqual(words.map(\.text), ["Mary", "Jane,", "ask", "mare", "tomorrow!"])
        XCTAssertEqual(words.map(\.startMs), [120, 247.5, 410, 500, 600])
        XCTAssertEqual(words.map(\.endMs), [247.5, 375, 490, 580, 730])
    }

    func testRosterCorrectionCannotCrossTheAddressCommaOrAnExactFirstName() async {
        for original in ["Will, smith can help", "Will smith, can help", "Wyl smith can help"] {
            var text = original
            var words = text.split(separator: " ").map { TimedWord(text: String($0), startMs: 0, endMs: 10) }
            await Recognizer.applyAddressCorrection("Will Smith", in: 0..<2, roster: ["Will", "Will Smith"], text: &text, words: &words)
            XCTAssertEqual(text, original)
            XCTAssertEqual(words.map(\.text).joined(separator: " "), original)
        }
    }

    func testExactMultiWordAddressWinsOverCompetingRosterCorrection() async {
        for range in [0..<2, 0..<1] {
            var text = "Mary   Jane, check the build"
            let original = text
            let decoded = ["Mary", "Jane,", "check", "the", "build"]
            var words = decoded.enumerated().map {
                TimedWord(text: $0.element, startMs: Double($0.offset * 100), endMs: Double($0.offset * 100 + 80))
            }
            await Recognizer.applyAddressCorrection("Mary Jean", in: range, roster: ["Mary Jean", "mary jane"],
                                              text: &text, words: &words)
            XCTAssertEqual(text, original)
            XCTAssertEqual(words.map(\.text), decoded)
            XCTAssertEqual(words.map(\.endMs), [80, 180, 280, 380, 480])
        }
    }

    func testShortRosterEntryAllowsCorrectionOfExplicitLongerAddress() async {
        var text = "Will Smyth, check the build"
        var words = text.split(separator: " ").enumerated().map {
            TimedWord(text: String($0.element), startMs: Double($0.offset * 100), endMs: Double($0.offset * 100 + 80))
        }
        await Recognizer.applyAddressCorrection("Will Smith", in: 0..<2, roster: ["Will", "Will Smith"], text: &text, words: &words)
        XCTAssertEqual(text, "Will Smith, check the build")
        XCTAssertEqual(words.map(\.text), ["Will", "Smith,", "check", "the", "build"])
        XCTAssertEqual(words.map(\.startMs), [0, 100, 200, 300, 400])
    }

    func testPartialRosterMatchCannotRewriteACommaDelimitedAddress() async {
        let original = "Wyl Smyth, check the build"
        let decoded = original.split(separator: " ").enumerated().map {
            TimedWord(text: String($0.element), startMs: Double($0.offset * 100), endMs: Double($0.offset * 100 + 80))
        }
        var text = original
        var words = decoded
        await Recognizer.applyAddressCorrection("Will Smith", in: 0..<1, roster: ["Will Smith"], text: &text, words: &words)
        XCTAssertEqual(text, original)
        XCTAssertEqual(words.map(\.text), decoded.map(\.text))
        XCTAssertEqual(words.map(\.startMs), decoded.map(\.startMs))
        XCTAssertEqual(words.map(\.endMs), decoded.map(\.endMs))
    }

    func testMessageCommaPreservesFirstWordAddressCorrection() async {
        for original in ["Wyl check the build, please", "Wyl stop, please"] {
            var text = original
            let decoded = original.split(separator: " ").enumerated().map {
                TimedWord(text: String($0.element), startMs: Double($0.offset * 100), endMs: Double($0.offset * 100 + 80))
            }
            var words = decoded
            await Recognizer.applyAddressCorrection("Will", in: 0..<1, roster: ["Will"], text: &text, words: &words)
            XCTAssertEqual(text, "Will" + original.dropFirst(3))
            XCTAssertEqual(words.map(\.text), ["Will"] + decoded.dropFirst().map(\.text))
            XCTAssertEqual(words.map(\.startMs), decoded.map(\.startMs))
            XCTAssertEqual(words.map(\.endMs), decoded.map(\.endMs))
        }
    }

    func testDictationSnapshotGrowsBeforeSilenceWithoutConsumingFinalAudio() throws {
        var gate = SpeechGate(endOfSpeechMs: 500)
        let frame = Array(repeating: Float(0.2), count: 320)
        XCTAssertNil(gate.preview)
        XCTAssertNil(gate.feed(frame, active: true, endNs: 20_000_000))
        let first = try XCTUnwrap(gate.preview)
        XCTAssertNil(gate.feed(frame, active: true, endNs: 40_000_000))
        XCTAssertEqual(first.samples, frame)
        XCTAssertEqual(gate.preview?.samples, frame + frame)
        let silence = Array(repeating: Float(0), count: 8000)
        let final = try XCTUnwrap(gate.feed(silence, active: false, endNs: 540_000_000))
        XCTAssertEqual(first.speechStartHostUs, final.speechStartHostUs)
        XCTAssertEqual(final.samples, frame + frame + silence)
        XCTAssertNil(gate.preview)
    }

    func testFirstVoicedSampleOrdersSpeechIndependentlyOfThePCMLeadIn() throws {
        var gate = SpeechGate(held: true)
        let quiet = Array(repeating: Float(0), count: 2400)
        XCTAssertNil(gate.feed(quiet, active: false, endNs: 1_150_000_000))
        let frame = Array(quiet.prefix(16)) + Array(repeating: Float(0.2), count: 304)
        XCTAssertNil(gate.feed(frame, active: true, endNs: 1_170_000_000))
        let released = try XCTUnwrap(gate.finish(at: 1160))
        XCTAssertEqual(released.startedAtHostUs, 1_000_000)
        XCTAssertEqual(released.speechStartHostUs, 1_151_000)
        XCTAssertEqual(released.endedAt, 1160)
    }

    func testAutomaticSpeechResumingBeforeSelectedBoundaryStaysInOneUtterance() throws {
        for duration in [500, 2000, 5000] {
            var gate = duration == 2000 ? SpeechGate() : SpeechGate(endOfSpeechMs: duration)
            let pause = Array(repeating: Float(0), count: duration * 16 - 1)
            var now: Int64 = 0
            func feed(_ frame: [Float], voiced: Bool) -> Segment? {
                now += Int64(frame.count) * Segment.sampleNs
                return gate.feed(frame, active: voiced, endNs: now)
            }
            XCTAssertNil(feed([0.1], voiced: true))
            XCTAssertNil(feed(pause, voiced: false))
            XCTAssertNil(feed([0.2], voiced: true))
            XCTAssertNil(feed(pause, voiced: false))
            let complete = try XCTUnwrap(feed([0], voiced: false))
            XCTAssertEqual(complete.samples, [0.1] + pause + [0.2] + pause + [0])
            XCTAssertNil(feed([0], voiced: false))
        }
    }

    func testLiveDelayChangeCountsSilenceAlreadyRecorded() throws {
        var gate = SpeechGate(endOfSpeechMs: 2000)
        let speech: [Float] = [0.25, 0.5]
        let quiet = Array(repeating: Float(0), count: 16_000)
        XCTAssertNil(gate.feed(speech, active: true, endNs: Int64(speech.count) * Segment.sampleNs))
        XCTAssertNil(gate.feed(quiet, active: false, endNs: Int64(speech.count + quiet.count) * Segment.sampleNs))

        var shortened = gate
        let early = try XCTUnwrap(shortened.updateEndOfSpeechMs(500))
        XCTAssertEqual(early.samples, speech + Array(quiet.prefix(8000)))
        XCTAssertNil(shortened.updateEndOfSpeechMs(500))

        XCTAssertNil(gate.updateEndOfSpeechMs(3000))
        XCTAssertNil(gate.feed(quiet, active: false, endNs: 2_000_125_000))
        let later = try XCTUnwrap(gate.feed(quiet, active: false, endNs: 3_000_125_000))
        XCTAssertEqual(later.samples, speech + Array(repeating: 0, count: 48_000))
    }

    func testShorteningAnElapsedPauseCarriesOnlyItsBoundedTailIntoTheNextPhrase() throws {
        for extra in [0, 320, 3200] {
            var gate = SpeechGate(endOfSpeechMs: 2000)
            var now: Int64 = 0
            func feed(_ pcm: [Float], active: Bool) -> Segment? {
                now += Int64(pcm.count) * Segment.sampleNs
                return gate.feed(pcm, active: active, endNs: now)
            }
            let quiet = Array(repeating: Float(0), count: 8000)
            let soft = (0..<extra).map { Float($0 + 1) / 2_000_000 }
            XCTAssertNil(feed([0.2], active: true))
            XCTAssertNil(feed(quiet + soft, active: false))
            let first = try XCTUnwrap(gate.updateEndOfSpeechMs(500))
            XCTAssertEqual(first.samples, [0.2] + quiet)
            let onset = now
            XCTAssertNil(feed([0.3], active: true))
            let second = try XCTUnwrap(feed(quiet, active: false))
            let retained = Array(soft.suffix(2400))
            XCTAssertEqual(second.samples, retained + [0.3] + quiet)
            XCTAssertEqual(second.firstVoicedSample, retained.count)
            XCTAssertEqual(second.startNs, onset - Int64(retained.count) * Segment.sampleNs)
        }
    }

    func testLiveMicrophoneDelayEditsPreserveBothCommandsAndCompleteAnElapsedPause() async throws {
        let root = URL(fileURLWithPath: #filePath).deletingLastPathComponent().appending(path: "../../../..")
        let speech = try samples(from: root.appending(path: "test/fixtures/voice/steve-check-the-build.wav"))
        let format = try XCTUnwrap(AVAudioFormat(standardFormatWithSampleRate: 16_000, channels: 1))
        let engine = TapFixtureEngine()
        try engine.enableManualRenderingMode(.offline, format: format, maximumFrameCount: 1024)
        XCTAssertTrue(engine.inputNode.setManualRenderingInputPCMFormat(format) { _ in nil })
        engine.connect(engine.inputNode, to: engine.mainMixerNode, format: format)
        let mic = try Microphone(selection: "system-default", endOfSpeechMs: 500, devices: [], engine: engine)
        var offset = 0
        func feed(_ pcm: [Float]) throws {
            let buffer = try XCTUnwrap(AVAudioPCMBuffer(pcmFormat: format, frameCapacity: AVAudioFrameCount(pcm.count)))
            buffer.frameLength = buffer.frameCapacity
            buffer.floatChannelData![0].update(from: pcm, count: pcm.count)
            let time = AVAudioTime(hostTime: AVAudioTime.hostTime(forSeconds: 1 + Double(offset) / 16_000),
                                   sampleTime: Int64(offset), atRate: 16_000)
            mic.consume(buffer, at: time)
            offset += pcm.count
        }

        let split = 12_005 // Inside the first command and partway through a 320-sample VAD frame.
        try feed(Array(speech.prefix(split)))
        mic.updateEndOfSpeechMs(5000)
        try feed(Array(speech.dropFirst(split)))
        try feed(Array(repeating: 0, count: 32_000))
        try feed(speech)
        try feed(Array(repeating: 0, count: 16_000))
        mic.updateEndOfSpeechMs(500)
        mic.stop() // No more tap frames. Shortening the elapsed pause must already have yielded the segment.
        var completed: [Segment] = []
        for await segment in mic.segments { completed.append(segment) }
        XCTAssertEqual(completed.count, 1)
        let joined = try XCTUnwrap(completed.first)
        let voiced = speech.filter { abs($0) > 0.02 }
        XCTAssertFalse(voiced.isEmpty)
        XCTAssertTrue(joined.samples.filter { abs($0) > 0.02 }.elementsEqual(voiced + voiced),
                      "Both commands, including the partial frame at the edit, must survive in capture order")
    }

    func testOverlongSpeechIsDiscardedUntilACompleteSilenceBoundary() throws {
        var dropped: [Int64] = []
        var gate = SpeechGate(endOfSpeechMs: 800, onSegmentDropped: { onset, reason in
            XCTAssertEqual(reason, .captureLimit)
            dropped.append(onset)
        })
        let speech = Array(repeating: Float(0.1), count: 320)
        let quiet = Array(repeating: Float(0), count: 320)
        var now: Int64 = 0
        func feed(_ frame: [Float]) -> Segment? {
            now += 20
            return gate.feed(frame, active: frame[0] != 0, endNs: now * 1_000_000)
        }
        for _ in 0..<3001 { XCTAssertTrue(feed(speech) == nil) } // First frame beyond 60 seconds
        XCTAssertEqual(dropped, [0])
        for _ in 0..<39 { XCTAssertTrue(feed(quiet) == nil) } // 780 ms is still inside the utterance.
        for _ in 0..<1510 { XCTAssertTrue(feed(speech) == nil) }
        for _ in 0..<40 { XCTAssertTrue(feed(quiet) == nil) }

        let freshStart = now
        let fresh = Array(repeating: Float(0.2), count: 320)
        XCTAssertTrue(feed(fresh) == nil)
        for _ in 0..<39 { XCTAssertTrue(feed(quiet) == nil) }
        let segment = try XCTUnwrap(feed(quiet))
        XCTAssertEqual(segment.startedAtHostMs, freshStart)
        XCTAssertEqual(segment.samples, fresh + Array(repeating: 0, count: 12_800))
        XCTAssertEqual(dropped, [0])
    }

    func testSixtySecondsOfSpeechRetainsTheFullClosingDelay() throws {
        let limit = CaptureLimit.oneMinute.samples
        let quiet = Array(repeating: Float.zero, count: 5_000 * 16)
        let voiced = Array(repeating: Float(0.2), count: limit)
        var gate = SpeechGate(endOfSpeechMs: 5000)
        XCTAssertNil(gate.feed(voiced, active: true, endNs: 60_000_000_000))
        let result = try XCTUnwrap(gate.feed(quiet, active: false, endNs: 65_000_000_000))
        XCTAssertEqual(result.samples, voiced + quiet)
    }

    func testUnsupportedDirectiveDurationThrowsFormatAndOmittedDurationUsesNegotiatedFallback() throws {
        let unsupported = #"{"revision":"test","capture":true,"inputDevice":"system-default","roster":[],"captureSeconds":301}"#
        let directive = try JSONDecoder().decode(Directive.self, from: Data(unsupported.utf8))
        let fallback = CaptureLimit(daemonProtocol: "4.2")
        XCTAssertThrowsError(try directive.limit(fallback: fallback)) { error in
            XCTAssertEqual(error as? CaptureError, .format)
        }

        let omitted = #"{"revision":"test","capture":true,"inputDevice":"system-default","roster":[]}"#
        let olderDirective = try JSONDecoder().decode(Directive.self, from: Data(omitted.utf8))
        XCTAssertEqual(try olderDirective.limit(fallback: fallback), fallback)
        XCTAssertEqual(try olderDirective.limit(fallback: .legacy), .legacy)
    }

    func testConfiguredCaptureBoundaries() throws {
        for seconds in [60, 120, 300] {
            let limit = try XCTUnwrap(CaptureLimit(configuredSeconds: seconds))
            let voice = Array(repeating: Float(0.2), count: seconds * 16_000)
            let end = Int64(voice.count) * Segment.sampleNs
            let quiet = Array(repeating: Float.zero, count: 80_000)
            for held in [false, true] {
                var drops: [SpeechDrop] = []
                var gate = SpeechGate(held: held, endOfSpeechMs: 5000, limit: limit) { _, reason in drops.append(reason) }
                XCTAssertNil(gate.feed(voice, active: true, endNs: end))
                let captured = held ? gate.finish(at: end / 1_000_000)
                    : gate.feed(quiet, active: false, endNs: end + 5_000_000_000)
                XCTAssertEqual(captured?.samples.count, voice.count + (held ? 0 : quiet.count))
                XCTAssertEqual(captured?.samples.prefix(voice.count), voice[...])
                XCTAssertTrue(drops.isEmpty)

                var overflow = SpeechGate(held: held, endOfSpeechMs: 5000, limit: limit) { _, reason in drops.append(reason) }
                XCTAssertNil(overflow.feed(voice, active: true, endNs: end))
                XCTAssertEqual(overflow.preview?.samples.count, voice.count)
                XCTAssertTrue(drops.isEmpty)
                XCTAssertNil(overflow.feed([0.3], active: true, endNs: end + Segment.sampleNs))
                XCTAssertNil(overflow.preview)
                // Held capture settles the discard once key-up confirms that the excess sample belongs to the hold.
                XCTAssertEqual(drops, held ? [] : [.captureLimit])
                XCTAssertNil(overflow.finish(at: end / 1_000_000 + 1))
                XCTAssertEqual(drops, [.captureLimit])
            }
        }
    }

    func testHeldPauseDoesNotRenewTheMessageLimit() {
        var dropped: [SpeechDrop] = []
        var gate = SpeechGate(held: true, endOfSpeechMs: 800, limit: .fiveMinutes) { _, reason in dropped.append(reason) }
        let speech = Array(repeating: Float(0.2), count: 320)
        XCTAssertNil(gate.feed(speech, active: true, endNs: 20_000_000))
        XCTAssertNotNil(gate.feed(Array(repeating: 0, count: 12_800), active: false, endNs: 820_000_000))
        XCTAssertNil(gate.feed(speech, active: true, endNs: 300_020_000_000))
        XCTAssertNil(gate.finish(at: 300_020))
        XCTAssertEqual(dropped, [.captureLimit])
    }

    func testLegacyCaptureCountsLeadAndClosingSilenceTowardsThirtySeconds() {
        let quiet = Array(repeating: Float.zero, count: 320)
        var drops: [SpeechDrop] = []
        var gate = SpeechGate(endOfSpeechMs: 5000, limit: .legacy, onSegmentDropped: { _, reason in drops.append(reason) })
        XCTAssertNil(gate.feed(quiet, active: false, endNs: 20_000_000))
        let speech = Array(repeating: Float(0.2), count: 480_000 - 2 * quiet.count)
        XCTAssertNil(gate.feed(speech, active: true, endNs: 29_980_000_000))
        XCTAssertTrue(drops.isEmpty)
        XCTAssertNil(gate.feed(quiet, active: false, endNs: 30_000_000_000))
        XCTAssertEqual(drops, [.captureLimit])
        XCTAssertNil(gate.preview)
    }

    func testDelayedKeyUpCanRecoverOnlyThePreReleasePartOfAnOverflowedHold() throws {
        let limit = CaptureLimit.oneMinute.samples
        let start: Int64 = 1_000_000_000
        let samples = Array(repeating: Float(0.3), count: limit - 160)
        let crossing = Array(repeating: Float(0.8), count: 320)
        var dropped: [Int64] = []
        func overflow() -> SpeechGate {
            var gate = SpeechGate(held: true, onSegmentDropped: { onset, reason in
                XCTAssertEqual(reason, .captureLimit)
                dropped.append(onset)
            })
            XCTAssertNil(gate.feed(samples, active: true, endNs: start + Int64(samples.count) * Segment.sampleNs))
            XCTAssertNil(gate.feed(crossing, active: true, endNs: 61_010_000_000))
            return gate
        }
        // The final callback crossed the cap by 10 ms. Key-up was 5 ms before the cap.
        var gate = overflow()
        let recovered = try XCTUnwrap(gate.finish(at: 60_995))
        XCTAssertEqual(recovered.samples.count, limit - 80)
        XCTAssertEqual(recovered.samples.suffix(80), crossing.prefix(80))
        XCTAssertEqual(recovered.endedAt, 60_995)
        XCTAssertTrue(dropped.isEmpty)
        gate = overflow()
        XCTAssertNil(gate.finish(at: 61_001))
        XCTAssertEqual(dropped, [start / 1000])
        dropped.removeAll()
        gate = overflow()
        let quiet = Array(repeating: Float(0), count: 320)
        for i in 1...100 {
            XCTAssertNil(gate.feed(quiet, active: false, endNs: 61_010_000_000 + Int64(i) * 20_000_000))
        }
        XCTAssertEqual(dropped, [start / 1000])
        XCTAssertNil(gate.finish(at: 60_995))
    }

    func testLateReleaseIncludesTheLastCompleteSampleAtAFractionalCap() throws {
        // The last permitted sample ends just before the millisecond key-up.
        let start: Int64 = 999_990_000
        let count = CaptureLimit.oneMinute.samples
        var gate = SpeechGate(held: true, onSegmentDropped: { _, _ in XCTFail("Key-up preceded the first excess sample") })
        XCTAssertNil(gate.feed(Array(repeating: 0.2, count: count + 1), active: true,
                               endNs: start + Int64(count + 1) * Segment.sampleNs))
        XCTAssertEqual(gate.finish(at: 61_000)?.samples.count, count)
    }

    private func fixtureDirectories() throws -> (models: URL, corpus: URL) {
        let env = ProcessInfo.processInfo.environment
        guard let models = env["MISSION_VOICE_MODEL_DIR"], let audio = env["VOICE_TEST_CORPUS"] else {
            throw XCTSkip("Supply the downloaded model revision and the spike corpus directory.")
        }
        return (URL(fileURLWithPath: models), URL(fileURLWithPath: audio))
    }

    private func samples(from url: URL) throws -> [Float] {
        let file = try AVAudioFile(forReading: url)
        let buffer = try XCTUnwrap(AVAudioPCMBuffer(pcmFormat: file.processingFormat, frameCapacity: AVAudioFrameCount(file.length)))
        try file.read(into: buffer)
        return Array(UnsafeBufferPointer(start: buffer.floatChannelData![0], count: Int(buffer.frameLength)))
    }

    func testCommandOverSteadyBackgroundEndsWhileTheNoiseContinues() async throws {
        let (models, corpus) = try fixtureDirectories()
        let speech = try samples(from: corpus.appending(path: "Steve-0.wav"))
        let onset = 32 * 16_000
        let length = onset + speech.count + 3 * 16_000
        let detector = try SpeechSegmenter()
        var segments: [Segment] = []
        var random: UInt32 = 123
        // Fan hum and broadband noise continue through the command and its ending.
        // Use irregular tap sizes so detector frames cross callback boundaries.
        for start in stride(from: 0, to: length, by: 341) {
            let end = min(start + 341, length)
            let frame: [Float] = (start..<end).map { i in
                random = 1_664_525 &* random &+ 1_013_904_223
                let noise = 0.013 * sin(2 * Float.pi * 60 * Float(i) / 16_000)
                    + 0.006 * (Float(random) / Float(UInt32.max) - 0.5)
                return noise + (speech.indices.contains(i - onset) ? speech[i - onset] : 0)
            }
            segments += detector.consume(frame, endNs: Int64(end) * Segment.sampleNs)
        }
        let commands = segments.filter { $0.startedAtHostMs > 31_000 }
        XCTAssertEqual(commands.count, 1)
        let command = try XCTUnwrap(commands.first)
        let recognizer = try await Recognizer(directory: models)
        let utterance = try await recognizer.transcribe(command, boosting: nil)
        let result = try XCTUnwrap(utterance)
        XCTAssertEqual(result.text.lowercased().split(whereSeparator: { !$0.isLetter }), ["steve", "check", "the", "build"])
        XCTAssertFalse(result.words.isEmpty)
    }

    func testKeyReleaseTranscribesTheFinalPhraseWithoutWaitingForSilence() async throws {
        let (models, corpus) = try fixtureDirectories()
        let audio = try samples(from: corpus.appending(path: "Steve-0.wav"))
        let end = try XCTUnwrap(audio.lastIndex { abs($0) > 0.004 }) + 1
        let held = Array(audio.prefix(end))
        let capture = try SpeechSegmenter()
        let release = 1000 + Int64((end + 15) / 16)
        XCTAssertTrue(capture.consume(held, endNs: 1_000_000_000 + Int64(held.count) * Segment.sampleNs).isEmpty)
        let final = try XCTUnwrap(capture.finish(at: release))
        XCTAssertEqual(final.samples.suffix(100), held.suffix(100))
        XCTAssertNil(capture.finish(at: release))
        let recognizer = try await Recognizer(directory: models)
        let result = try await recognizer.transcribe(final, boosting: nil)
        XCTAssertEqual(result?.text.lowercased().split(whereSeparator: { !$0.isLetter }), ["steve", "check", "the", "build"])
        XCTAssertFalse(try XCTUnwrap(result).words.isEmpty)
    }

    func testKeyReleaseClipsAtTheBoundaryAndCannotFlushDiscardedSpeech() {
        var gate = SpeechGate()
        XCTAssertNil(gate.finish(at: 1000))
        let frame = Array(repeating: Float(0.5), count: 320)
        XCTAssertNil(gate.feed(frame, active: true, endNs: 1020 * 1_000_000))
        XCTAssertEqual(gate.finish(at: 1010)?.samples, Array(frame.prefix(160)))
        XCTAssertNil(gate.feed(Array(repeating: 0.5, count: CaptureLimit.oneMinute.samples + 1), active: true, endNs: 61_001 * 1_000_000))
        XCTAssertNil(gate.finish(at: 61_001))
    }

    func testKeyUpClassifiesOnlyRecordedSamplesOfTheFinalPartialFrame() throws {
        let tone = (0..<304).map { Float(0.5) * sin(Float($0) * 2 * .pi * 400 / 16_000) }
        let format = try XCTUnwrap(AVAudioFormat(standardFormatWithSampleRate: 16_000, channels: 1))
        func release(_ recorded: [Float], known: Bool) throws -> Segment? {
            let tap = try InputSegmenter(source: format, held: true)
            // The last eight samples arrive in the same tap and fall beyond key-up.
            let pcm = recorded + Array(tone.prefix(8))
            let frame = try XCTUnwrap(AVAudioPCMBuffer(pcmFormat: format, frameCapacity: AVAudioFrameCount(pcm.count)))
            frame.frameLength = frame.frameCapacity
            frame.floatChannelData![0].update(from: pcm, count: pcm.count)
            let when = AVAudioTime(hostTime: AVAudioTime.hostTime(forSeconds: 1))
            XCTAssertTrue(tap.consume(frame, at: when, cutoff: known ? 1019 : nil).isEmpty)
            return tap.finish(at: 1019)
        }
        for known in [true, false] {
            let phrase = try XCTUnwrap(release(tone, known: known))
            XCTAssertEqual(phrase.samples, tone)
            XCTAssertEqual(phrase.startNs, 1_000_000_000)
            XCTAssertEqual(phrase.endedAt, 1019)
            XCTAssertNil(try release(Array(repeating: 0, count: 304), known: known))
        }
    }

    func testFractionalMillisecondStartClipsOnlyCompleteSamplesBeforeRelease() throws {
        // 0.49 ms into a millisecond leaves room for eight complete 16 kHz samples.
        var gate = SpeechGate()
        let frame = (0..<320).map(Float.init)
        let startNs: Int64 = 1_000_490_000
        XCTAssertNil(gate.feed(frame, active: true, endNs: startNs + Int64(frame.count) * Segment.sampleNs))
        let clipped = try XCTUnwrap(gate.finish(at: 1001))
        XCTAssertEqual(clipped.samples, Array(frame.prefix(8)))
        XCTAssertEqual(clipped.startNs, startNs)
        XCTAssertEqual(clipped.startedAtHostMs, 1000)
        XCTAssertEqual(clipped.endedAt, 1001)
    }

    func testKeyUpInsideQuietLeadInCannotDeliverPostReleaseSpeech() throws {
        let quiet = Array(repeating: Float(0), count: 2400)
        let voiced = Array(repeating: Float(0), count: 80) + Array(repeating: Float(0.1), count: 240)
        var gate = SpeechGate(held: true)
        XCTAssertNil(gate.feed(quiet, active: false, endNs: 150_000_000))
        XCTAssertNil(gate.feed(voiced, active: true, endNs: 170_000_000))
        let full = try XCTUnwrap(gate.finish(at: 170))
        for cutoff: Int64 in [140, 150, 155] {
            XCTAssertTrue(full.through(cutoff) == nil, "release retained only quiet samples")
        }
        XCTAssertEqual(full.through(156)?.samples.count, 2496)
    }

    func testDelayedTapUsesCaptureTimeToKeepTheLastWordAndExcludeAudioAfterKeyUp() async throws {
        let (models, corpus) = try fixtureDirectories()
        let speech = try samples(from: corpus.appending(path: "Steve-0.wav"))
        let lastWordEnd = try XCTUnwrap(speech.lastIndex { abs($0) > 0.004 }) + 1
        let heldLength = (lastWordEnd + 15) / 16 * 16 // key-up on the shared millisecond clock
        let held = Array(speech.prefix(heldLength))
        let input = held + Array(repeating: Float(0.6), count: 1600)
        let format = try XCTUnwrap(AVAudioFormat(standardFormatWithSampleRate: 16_000, channels: 1))
        let tap = try InputSegmenter(source: format)
        for i in stride(from: 0, to: input.count, by: 341) {
            let end = min(i + 341, input.count)
            let frame = try XCTUnwrap(AVAudioPCMBuffer(pcmFormat: format, frameCapacity: AVAudioFrameCount(end - i)))
            frame.frameLength = frame.frameCapacity
            for j in i..<end { frame.floatChannelData![0][j - i] = input[j] }
            let when = i == 0
                ? AVAudioTime(hostTime: AVAudioTime.hostTime(forSeconds: 10), sampleTime: 0, atRate: 16_000)
                : AVAudioTime(sampleTime: AVAudioFramePosition(i), atRate: 16_000)
            XCTAssertTrue(tap.consume(frame, at: when).isEmpty)
        }
        let final = try XCTUnwrap(tap.finish(at: Int64(10_000 + heldLength / 16)))
        XCTAssertEqual(final.samples.suffix(320), held.suffix(320))
        let recognizer = try await Recognizer(directory: models)
        let result = try await recognizer.transcribe(final, boosting: nil)
        XCTAssertEqual(result?.text.lowercased().split(whereSeparator: { !$0.isLetter }), ["steve", "check", "the", "build"])
    }

    func test48kReleaseIsIndependentOfPostReleaseInput() throws {
        let format = try XCTUnwrap(AVAudioFormat(standardFormatWithSampleRate: 48_000, channels: 2))
        let release: Int64 = 205
        func released(afterKeyUp: Float, held: Bool, cutoffKnown: Bool) throws -> Segment {
            let tap = try InputSegmenter(source: format, held: held)
            let frame = try XCTUnwrap(AVAudioPCMBuffer(pcmFormat: format, frameCapacity: 960))
            frame.frameLength = frame.frameCapacity
            for start in stride(from: 0, through: 9600, by: 960) {
                for i in 0..<960 {
                    let n = start + i
                    let value = n < 9840 ? 0.3 * sin(Float(n) * 2 * .pi * 400 / 48_000) : afterKeyUp
                    for channel in 0..<2 { frame.floatChannelData![channel][i] = value }
                }
                let when = AVAudioTime(hostTime: AVAudioTime.hostTime(forSeconds: Double(start) / 48_000),
                                       sampleTime: Int64(start), atRate: 48_000)
                XCTAssertTrue(tap.consume(frame, at: when, cutoff: cutoffKnown && start == 9600 ? release : nil).isEmpty)
            }
            return try XCTUnwrap(tap.finish(at: release))
        }
        // An explicit cutoff protects either conversion mode. Held capture also
        // has to protect a boundary reported after the whole callback was read.
        for (held, cutoffKnown) in [(false, true), (true, true), (true, false)] {
            let positive = try released(afterKeyUp: 0.9, held: held, cutoffKnown: cutoffKnown)
            let negative = try released(afterKeyUp: -0.9, held: held, cutoffKnown: cutoffKnown)
            XCTAssertEqual(positive.endedAt, release)
            XCTAssertGreaterThan(positive.samples.count, 1600)
            XCTAssertEqual(positive.samples.count, negative.samples.count)
            XCTAssertTrue(positive.samples.elementsEqual(negative.samples), "Post-release audio affected the resampled command (known cutoff: \(cutoffKnown))")
        }
    }

    func testContiguousSamplePositionsSurviveHostJitter() throws {
        let format = try XCTUnwrap(AVAudioFormat(standardFormatWithSampleRate: 48_000, channels: 1))
        let frame = try XCTUnwrap(AVAudioPCMBuffer(pcmFormat: format, frameCapacity: 960))
        frame.frameLength = frame.frameCapacity
        for i in 0..<960 { frame.floatChannelData![0][i] = 0.3 * sin(Float(i) * 2 * .pi * 400 / 48_000) }
        let tap = try InputSegmenter(source: format, held: true)
        for i in 0..<12 {
            let jitter = i.isMultiple(of: 2) ? 0.0 : 0.0004
            let when = AVAudioTime(hostTime: AVAudioTime.hostTime(forSeconds: Double(i) * 0.02 + jitter),
                                   sampleTime: Int64(i * 960), atRate: 48_000)
            XCTAssertTrue(tap.consume(frame, at: when).isEmpty)
        }
        let phrase = try XCTUnwrap(tap.finish(at: 230))
        XCTAssertEqual(phrase.startNs, 0)
        XCTAssertEqual(phrase.samples.count, 230 * 16)
    }

    func testKnownCutoffInsideJitteredTapUsesAnchoredSampleTime() throws {
        let format = try XCTUnwrap(AVAudioFormat(standardFormatWithSampleRate: 48_000, channels: 1))
        let frame = try XCTUnwrap(AVAudioPCMBuffer(pcmFormat: format, frameCapacity: 960))
        frame.frameLength = frame.frameCapacity
        for i in 0..<960 { frame.floatChannelData![0][i] = 0.3 * sin(Float(i) * 2 * .pi * 400 / 48_000) }
        let release: Int64 = 205
        func capture(jitter: Double) throws -> Segment {
            let tap = try InputSegmenter(source: format, held: true)
            for i in 0...10 {
                let host = Double(i) * 0.02 + (i == 10 ? jitter : 0)
                let when = AVAudioTime(hostTime: AVAudioTime.hostTime(forSeconds: host),
                                       sampleTime: Int64(i * 960), atRate: 48_000)
                XCTAssertTrue(tap.consume(frame, at: when,
                                          cutoff: i == 10 ? release : nil).isEmpty)
            }
            XCTAssertEqual(tap.deliveredThrough, release)
            return try XCTUnwrap(tap.finish(at: release))
        }
        let expected = try capture(jitter: 0)
        XCTAssertEqual(expected.endedAt, release)
        for jitter in [0.0004, -0.0004] {
            let actual = try capture(jitter: jitter)
            XCTAssertEqual(actual.samples.count, expected.samples.count)
            XCTAssertTrue(actual.samples.elementsEqual(expected.samples))
        }
    }

    func testSampleClockResetWaitsForANewPairedAnchor() throws {
        let format = try XCTUnwrap(AVAudioFormat(standardFormatWithSampleRate: 16_000, channels: 1))
        let tap = try InputSegmenter(source: format, held: true, endOfSpeechMs: 800)
        func feed(_ time: AVAudioTime, frames: Int = 320, tone: Bool = false) throws {
            let frame = try XCTUnwrap(AVAudioPCMBuffer(pcmFormat: format, frameCapacity: AVAudioFrameCount(frames)))
            frame.frameLength = frame.frameCapacity
            for i in 0..<frames { frame.floatChannelData![0][i] = tone ? 0.3 * sin(Float(i) * 2 * .pi * 400 / 16_000) : 0 }
            XCTAssertTrue(tap.consume(frame, at: time).isEmpty)
        }
        try feed(AVAudioTime(hostTime: AVAudioTime.hostTime(forSeconds: 10), sampleTime: 32_000, atRate: 16_000), tone: true)
        for position: Int64 in [0, 320] {
            try feed(AVAudioTime(sampleTime: position, atRate: 16_000), tone: true)
            XCTAssertNil(tap.deliveredThrough, "A reset counter alone cannot date audio")
        }
        // The first paired callback on the new timeline supplies the silence boundary.
        try feed(AVAudioTime(hostTime: AVAudioTime.hostTime(forSeconds: 20), sampleTime: 640, atRate: 16_000), frames: 16_000)
        try feed(AVAudioTime(sampleTime: 16_640, atRate: 16_000), frames: 3200, tone: true)
        XCTAssertEqual(tap.deliveredThrough, 21_200)
        let final = try XCTUnwrap(tap.finish(at: 21_150))
        XCTAssertEqual(final.endedAt, 21_150)
    }

    func testTapGapDiscardsInterruptedSpeechThroughSilenceAndKeepsTheNextCommand() throws {
        let (_, corpus) = try fixtureDirectories()
        let speech = try samples(from: corpus.appending(path: "Steve-0.wav"))
        let format = try XCTUnwrap(AVAudioFormat(standardFormatWithSampleRate: 16_000, channels: 1))
        for hostOnly in [true, false] {
            let input = try InputSegmenter(source: format, endOfSpeechMs: 800)
            func callback(_ pcm: [Float], start: Int) throws -> [Segment] {
                let frame = try XCTUnwrap(AVAudioPCMBuffer(pcmFormat: format, frameCapacity: AVAudioFrameCount(pcm.count)))
                frame.frameLength = frame.frameCapacity
                frame.floatChannelData![0].update(from: pcm, count: pcm.count)
                let host = AVAudioTime.hostTime(forSeconds: Double(start) / 16_000)
                let time = hostOnly ? AVAudioTime(hostTime: host) :
                    AVAudioTime(hostTime: host, sampleTime: Int64(start), atRate: 16_000)
                return input.consume(frame, at: time)
            }
            let split = speech.count / 2
            XCTAssertTrue(try callback(Array(speech.prefix(split)), start: 0).isEmpty)
            let gap = 1600
            let end = speech.count + gap
            XCTAssertTrue(try callback(Array(speech.dropFirst(split)), start: split + gap).isEmpty)
            // Key-up inside the gap cannot flush a command stitched from both sides.
            XCTAssertNil(input.finish(at: Int64((split + gap / 2) / 16)))

            // Repeat without releasing, and let ordinary segmentation resume after silence.
            XCTAssertTrue(try callback(Array(speech.prefix(split)), start: end).isEmpty)
            XCTAssertTrue(try callback(Array(speech.dropFirst(split)), start: end + split + gap).isEmpty)
            let silence = Array(repeating: Float(0), count: 16_000)
            XCTAssertTrue(try callback(silence, start: 2 * end).isEmpty)
            let freshStart = 2 * end + silence.count
            let fresh = try callback(speech + silence, start: freshStart)
            XCTAssertEqual(fresh.count, 1)
            let captured = try XCTUnwrap(fresh.first)
            XCTAssertGreaterThanOrEqual(captured.startedAtHostMs, Int64(freshStart / 16) - 150)

            // After a complete phrase and quiet boundary, a gap has no phrase to discard.
            let afterIdleGap = freshStart + speech.count + silence.count + gap
            let next = try callback(speech + silence, start: afterIdleGap)
            XCTAssertEqual(next.count, 1)
            XCTAssertGreaterThanOrEqual(try XCTUnwrap(next.first).startNs, Int64(afterIdleGap) * Segment.sampleNs)
        }
    }

    func testDelayedKeyUpRecoversOnlySpeechCoveredBeforeTheTapGap() throws {
        let format = try XCTUnwrap(AVAudioFormat(standardFormatWithSampleRate: 16_000, channels: 1))
        func record(release: Int64, resumeAt: Int = 1600, timestamped: Bool = true) throws -> Segment? {
            let input = try InputSegmenter(source: format, held: true)
            func callback(from start: Int, count: Int, dated: Bool) throws {
                let frame = try XCTUnwrap(AVAudioPCMBuffer(pcmFormat: format, frameCapacity: AVAudioFrameCount(count)))
                frame.frameLength = frame.frameCapacity
                for i in 0..<count { frame.floatChannelData![0][i] = start == 0 ? 0.2 * sin(Float(i) * .pi / 20) : -0.6 }
                let time = dated ? AVAudioTime(hostTime: AVAudioTime.hostTime(forSeconds: Double(start) / 16_000),
                                              sampleTime: Int64(start), atRate: 16_000) :
                    AVAudioTime(sampleTime: Int64(start), atRate: 16_000)
                XCTAssertTrue(input.consume(frame, at: time).isEmpty)
            }
            try callback(from: 0, count: 1536, dated: true) // Speech through 96 ms, including a partial VAD frame.
            try callback(from: resumeAt, count: 320, dated: timestamped)
            if !timestamped { XCTAssertTrue(input.covers(release), "A later undated tap must not block closing the input at key-up") }
            return input.finish(at: release)
        }
        for release in [Int64(90), 96] {
            let phrase = try XCTUnwrap(record(release: release))
            XCTAssertEqual(phrase.endedAt, release)
            XCTAssertEqual(phrase.samples.count, Int(release * 16))
            XCTAssertFalse(phrase.samples.contains(-0.6))
        }
        XCTAssertNotNil(try record(release: 95, timestamped: false))
        XCTAssertNil(try record(release: 98)) // In the missing interval.
        XCTAssertNil(try record(release: 110)) // Would join speech across the gap.
        XCTAssertNil(try record(release: 90, resumeAt: 48_000)) // Recovery period elapsed.
    }

    private func captureFourPhrases(held: Bool, speech: [Float]? = nil,
                                    onSpeechStart: @escaping (Int64) -> Void = { _ in },
                                    onSegmentDropped: @escaping (Int64) -> Void = { _ in },
                                    onQueueFull: @escaping () -> Void) throws -> (Microphone, Int) {
        let speech = try speech ?? samples(from: fixtureDirectories().corpus.appending(path: "Steve-0.wav"))
        let pcm = speech + Array(repeating: Float(0), count: 16_000)
        let format = try XCTUnwrap(AVAudioFormat(standardFormatWithSampleRate: 16_000, channels: 1))
        let engine = TapFixtureEngine()
        try engine.enableManualRenderingMode(.offline, format: format, maximumFrameCount: 1024)
        XCTAssertTrue(engine.inputNode.setManualRenderingInputPCMFormat(format) { _ in nil })
        engine.connect(engine.inputNode, to: engine.mainMixerNode, format: format)
        let input = try Microphone(selection: "system-default", held: held, endOfSpeechMs: 800, devices: [], engine: engine,
                                   onSpeechStart: onSpeechStart, onSegmentDropped: { onset, _ in onSegmentDropped(onset) }, onQueueFull: onQueueFull)
        let frame = try XCTUnwrap(AVAudioPCMBuffer(pcmFormat: format, frameCapacity: AVAudioFrameCount(pcm.count)))
        frame.frameLength = frame.frameCapacity
        frame.floatChannelData![0].update(from: pcm, count: pcm.count)
        for i in 0..<4 {
            let when = AVAudioTime(hostTime: AVAudioTime.hostTime(forSeconds: Double(i * pcm.count) / 16_000))
            input.consume(frame, at: when)
        }
        return (input, pcm.count)
    }

    @MainActor func testMicrophonePreviewsUnfinishedRecordedSpeechInBothCaptureModes() async throws {
        let root = URL(fileURLWithPath: #filePath).deletingLastPathComponent().appending(path: "../../../..")
        let speech = try samples(from: root.appending(path: "test/fixtures/voice/steve-check-the-build.wav"))
        let format = try XCTUnwrap(AVAudioFormat(standardFormatWithSampleRate: 16_000, channels: 1))
        for held in [false, true] {
            let engine = TapFixtureEngine()
            try engine.enableManualRenderingMode(.offline, format: format, maximumFrameCount: 1024)
            XCTAssertTrue(engine.inputNode.setManualRenderingInputPCMFormat(format) { _ in nil })
            engine.connect(engine.inputNode, to: engine.mainMixerNode, format: format)
            let mic = try Microphone(selection: "system-default", held: held, devices: [], engine: engine)
            defer { mic.stop() }
            let frame = try XCTUnwrap(AVAudioPCMBuffer(pcmFormat: format, frameCapacity: 12_005))
            frame.frameLength = frame.frameCapacity
            frame.floatChannelData![0].update(from: speech, count: Int(frame.frameLength))
            mic.consume(frame, at: AVAudioTime(hostTime: AVAudioTime.hostTime(forSeconds: 1), sampleTime: 0, atRate: 16_000))
            var received: String?
            var attempts = 0
            let deadline = ContinuousClock.now + .seconds(3)
            await runTranscriptPreview(isRunning: { received == nil && ContinuousClock.now < deadline },
                snapshot: { mic.preview }, pendingOnset: { nil }, decode: { segment in
                    XCTAssertFalse(segment.samples.isEmpty)
                    return "Steve"
                }, report: { _, _, _ in false }, editorFocused: { _ in true },
                updateEditor: { _, text in
                    attempts += 1
                    if attempts == 1 { throw URLError(.timedOut) }
                    received = text
                }, pause: { await Task.yield() })
            XCTAssertEqual(attempts, 2)
            XCTAssertEqual(received, "Steve")
            XCTAssertTrue(mic.isRunning)
        }
    }

    func testHeldMicrophoneKeepsFourPhrasesInOrderUntilRelease() throws {
        let (input, length) = try captureFourPhrases(held: true) { XCTFail("The normal listening queue overflowed") }
        let held = input.stop(releasedAt: Int64((4 * length + 15) / 16))
        XCTAssertEqual(held.count, 4)
        for (i, phrase) in held.enumerated() {
            XCTAssertEqual(Double(phrase.startedAtHostMs), Double(i * length) / 16, accuracy: 200)
        }
    }

    @MainActor func testStalledReleaseClosesCaptureAndDeliversOnlyCompletedPhrases() async throws {
        let (input, length) = try captureFourPhrases(held: true) { XCTFail("Unexpected queue overflow") }
        let (_, corpus) = try fixtureDirectories()
        let speech = try samples(from: corpus.appending(path: "Steve-0.wav"))
        let start = 4 * length
        let format = try XCTUnwrap(AVAudioFormat(standardFormatWithSampleRate: 16_000, channels: 1))
        let frame = try XCTUnwrap(AVAudioPCMBuffer(pcmFormat: format, frameCapacity: AVAudioFrameCount(speech.count / 2)))
        frame.frameLength = frame.frameCapacity
        frame.floatChannelData![0].update(from: speech, count: Int(frame.frameLength))
        input.consume(frame, at: AVAudioTime(hostTime: AVAudioTime.hostTime(forSeconds: Double(start) / 16_000)))
        let release = Int64((start + Int(frame.frameLength)) / 16 + 100)
        let closed = expectation(description: "stalled input closed at timeout")
        var phrases: [Segment] = []
        input.whenCaptured(through: release) {
            phrases = input.stop(releasedAt: release)
            closed.fulfill()
        }
        await fulfillment(of: [closed], timeout: 2)
        XCTAssertFalse(input.isRunning)
        XCTAssertEqual(phrases.count, 4)
        XCTAssertTrue(phrases.allSatisfy { $0.endedAt <= Int64((start + 15) / 16) })
    }

    func testOpenMicrophoneReportsEachOverlongSegmentAsDropped() async throws {
        var onsets: [Int64] = []
        var dropped: [Int64] = []
        let tone = (0..<(CaptureLimit.oneMinute.samples + 16_000)).map { 0.2 * sin(Float($0) * .pi / 20) }
        let (input, _) = try captureFourPhrases(held: false, speech: tone, onSpeechStart: { onsets.append($0) },
                                              onSegmentDropped: { dropped.append($0) }) { XCTFail("Overlong segments reached the decoder queue") }
        XCTAssertEqual(onsets.count, 4)
        XCTAssertFalse(dropped.isEmpty, "Overlong speech must be released while capture is open")
        input.stop()
        // The adaptive detector can end a tone early. Only segments it actually
        // yields to the decoder may keep their reservations.
        var queued: [Int64] = []
        for await segment in input.segments { queued.append(segment.speechStartHostUs) }
        XCTAssertEqual(dropped, onsets.filter { !queued.contains($0) })
    }

    func testBackloggedMicrophoneKeepsOldestPhrasesAndReportsDrops() async throws {
        var warnings = 0
        var onsets: [Int64] = []
        var dropped: [Int64] = []
        let tone = (0..<4800).map { 0.2 * sin(Float($0) * .pi / 20) }
        let (input, length) = try captureFourPhrases(held: false, speech: tone, onSpeechStart: { onsets.append($0) },
                                                     onSegmentDropped: { dropped.append($0) }) { warnings += 1 }
        input.stop()
        var starts: [Int64] = []
        var queued: [Int64] = []
        for await segment in input.segments {
            starts.append(segment.startedAtHostMs)
            queued.append(segment.speechStartHostUs)
        }
        XCTAssertEqual(onsets.count, 4)
        XCTAssertEqual(queued, Array(onsets.prefix(2)))
        XCTAssertEqual(dropped, Array(onsets.suffix(2)))
        XCTAssertEqual(warnings, 1)
        XCTAssertEqual(starts.count, 2)
        for (i, start) in starts.enumerated() {
            XCTAssertEqual(Double(start), Double(i * length) / 16, accuracy: 200)
        }
    }

    func testHeldAudioOverflowDiscardsTheWholeHoldIncludingLaterSpeech() {
        let pcm = Array(repeating: Float(0.5), count: 32)
        var hold = HeldSpeech(limit: 48)
        for i in 0..<4 { hold.append(Segment(samples: pcm, startNs: Int64(i) * 2_000_000, capturedAt: 1000 + Int64(i) * 2, firstVoicedSample: 0)) }
        XCTAssertEqual(hold.finish(at: 2)?.map { $0.samples.count }, [32])
        XCTAssertEqual(hold.finish(at: 3)?.map { $0.samples.count }, [32, 16])
        XCTAssertEqual(hold.finish(at: 3)?.map(\.capturedAt), [1000, 1002])
        XCTAssertNil(hold.finish(at: 4))
        XCTAssertNil(hold.finish(at: 8))
    }

    @MainActor func testKeyUpBeforeFinalTapCallbackCollectsTheLastWord() async throws {
        let (models, corpus) = try fixtureDirectories()
        let speech = try samples(from: corpus.appending(path: "Steve-0.wav"))
        let last = try XCTUnwrap(speech.lastIndex { abs($0) > 0.004 }) + 1
        let held = Array(speech.prefix((last + 15) / 16 * 16))
        let format = try XCTUnwrap(AVAudioFormat(standardFormatWithSampleRate: 16_000, channels: 1))
        let engine = TapFixtureEngine()
        try engine.enableManualRenderingMode(.offline, format: format, maximumFrameCount: 1024)
        XCTAssertTrue(engine.inputNode.setManualRenderingInputPCMFormat(format) { _ in nil })
        engine.connect(engine.inputNode, to: engine.mainMixerNode, format: format)
        XCTAssertEqual(engine.inputNode.outputFormat(forBus: 0), format)
        let input = try Microphone(selection: "system-default", devices: [], engine: engine)
        func callback(_ pcm: [Float], start: Int) throws {
            let frame = try XCTUnwrap(AVAudioPCMBuffer(pcmFormat: format, frameCapacity: AVAudioFrameCount(pcm.count)))
            frame.frameLength = frame.frameCapacity
            for i in pcm.indices { frame.floatChannelData![0][i] = pcm[i] }
            let time = AVAudioTime(hostTime: AVAudioTime.hostTime(forSeconds: Double(start) / 16_000))
            input.consume(frame, at: time)
        }
        let split = held.count - 1600
        try callback(Array(held[..<split]), start: 0)
        let release = Int64(held.count / 16)
        var final: Segment?
        let closed = expectation(description: "the callback through key-up releases the input")
        input.whenCaptured(through: release) {
            final = input.stop(releasedAt: release).first
            closed.fulfill()
        }
        XCTAssertTrue(input.isRunning)
        try callback(Array(held[split...]) + Array(repeating: 0.7, count: 1600), start: split)
        await fulfillment(of: [closed], timeout: 1)
        XCTAssertFalse(input.isRunning)
        let command = try XCTUnwrap(final)
        XCTAssertEqual(command.samples.suffix(1600), held.suffix(1600))
        let recognizer = try await Recognizer(directory: models)
        let result = try await recognizer.transcribe(command, boosting: nil)
        XCTAssertEqual(result?.text.lowercased().split(whereSeparator: { !$0.isLetter }), ["steve", "check", "the", "build"])
    }

    func testMissingCTCDisablesPrimingAndStillTranscribes() async throws {
        let (models, corpus) = try fixtureDirectories()
        let files = FileManager.default
        let plain = files.temporaryDirectory.appending(path: UUID().uuidString)
        try files.createDirectory(at: plain, withIntermediateDirectories: false)
        defer { try? files.removeItem(at: plain) }
        let tdt = "parakeet-tdt-0.6b-v2-coreml"
        try files.createSymbolicLink(at: plain.appending(path: tdt), withDestinationURL: models.appending(path: tdt))

        let recognizer = try await Recognizer(directory: plain)
        XCTAssertNil(recognizer.ctc)
        let boosting = try await recognizer.prime(["Steve"])
        XCTAssertNil(boosting)
        let segment = Segment(samples: try samples(from: corpus.appending(path: "Steve-0.wav")), startNs: 1_000_000_000, capturedAt: 1000, firstVoicedSample: 0)
        let utterance = try await recognizer.transcribe(segment, boosting: boosting)
        let result = try XCTUnwrap(utterance)
        XCTAssertEqual(result.text.lowercased().split(whereSeparator: { !$0.isLetter }), ["steve", "check", "the", "build"])
        XCTAssertFalse(result.words.isEmpty)
    }

    func testClockStepAfterSpeechOnsetPreservesCaptureTimeThroughDecoding() async throws {
        let (models, corpus) = try fixtureDirectories()
        let pcm = try samples(from: corpus.appending(path: "Steve-0.wav"))
        let onset: Int64 = 1_000_000_000
        var unixAtHostZero: Int64 = 1_700_000_000_000
        func toUnixMs(_ ns: Int64) -> Int64 { unixAtHostZero + ns / 1_000_000 }
        var gate = SpeechGate(held: true)
        let end = onset + Int64(pcm.count) * Segment.sampleNs
        XCTAssertNil(gate.feed(pcm, active: true, endNs: end, toUnixMs: toUnixMs))
        unixAtHostZero += 60_000
        let silence = Array(repeating: Float(0), count: 32_000)
        let segment = try XCTUnwrap(gate.feed(silence, active: false, endNs: end + 2_000_000_000, toUnixMs: toUnixMs))
        let clipped = try XCTUnwrap(segment.through((end + 999_999) / 1_000_000))
        let recognizer = try await Recognizer(directory: models)
        let words = try await recognizer.transcribe(clipped, boosting: nil)
        XCTAssertEqual(words?.capturedAt, 1_700_000_001_000)
        XCTAssertEqual(clipped.endedAt, (end + 999_999) / 1_000_000)
    }

    func testGeneratedFirstWordsPlainAndPrimed() async throws {
        let (models, corpus) = try fixtureDirectories()
        let recognizer = try await Recognizer(directory: models)
        let names = ["Steve", "Will", "Luna", "Atlas", "Nova", "Jordan", "Quinn", "Sage", "Phoenix", "Rowan"]
        let primed = try await recognizer.prime(names)
        XCTAssertNotNil(primed)
        struct Clip: Decodable { let id: String; let text: String }
        let clips = try JSONDecoder().decode([Clip].self, from: Data(contentsOf: corpus.appending(path: "corpus.json")))
        XCTAssertEqual(clips.count, 57)
        for boosting in [nil, primed] {
            for clip in clips {
                let name = clip.text.split(whereSeparator: { !$0.isLetter }).first.map(String.init)
                let url = corpus.appending(path: clip.id + ".wav")
                var samples = try self.samples(from: url)
                samples += Array(repeating: 0, count: 36_000)
                let detector = try SpeechSegmenter()
                let segments = detector.consume(samples, endNs: 1_000_000_000 + Int64(samples.count) * Segment.sampleNs)
                XCTAssertEqual(segments.count, 1, clip.id)
                let segment = try XCTUnwrap(segments.first)
                let utterance = try await recognizer.transcribe(segment, boosting: boosting)
                let result = try XCTUnwrap(utterance)
                XCTAssertEqual(result.text.split(whereSeparator: { !$0.isLetter }).first.map(String.init), name, clip.id)
                XCTAssertFalse(result.words.isEmpty)
                XCTAssertTrue(result.words.allSatisfy { $0.startMs >= 0 && $0.endMs >= $0.startMs })
            }
        }
    }

    private final class StubHTTPProtocol: URLProtocol {
        static let lock = NSLock()
        static var handler: ((URLRequest) throws -> (Int, [String: String], Data))?
        static var delaySeconds: ((URLRequest) -> TimeInterval)?
        static var onStart: ((URLRequest) -> Void)?
        private var pendingWork: DispatchWorkItem?

        override class func canInit(with request: URLRequest) -> Bool { true }
        override class func canonicalRequest(for request: URLRequest) -> URLRequest { request }

        override func startLoading() {
            let (current, delay, startHook) = Self.lock.withLock {
                (Self.handler, Self.delaySeconds?(request) ?? 0, Self.onStart)
            }
            startHook?(request)
            guard let current else {
                client?.urlProtocol(self, didFailWithError: URLError(.badURL))
                return
            }
            let deliver = { [weak self] in
                guard let self else { return }
                do {
                    let (status, headers, data) = try current(self.request)
                    let response = HTTPURLResponse(url: self.request.url!, statusCode: status, httpVersion: nil, headerFields: headers)!
                    self.client?.urlProtocol(self, didReceive: response, cacheStoragePolicy: .notAllowed)
                    self.client?.urlProtocol(self, didLoad: data)
                    self.client?.urlProtocolDidFinishLoading(self)
                } catch {
                    self.client?.urlProtocol(self, didFailWithError: error)
                }
            }
            if delay > 0 {
                let work = DispatchWorkItem(block: deliver)
                pendingWork = work
                DispatchQueue.global().asyncAfter(deadline: .now() + delay, execute: work)
            } else {
                deliver()
            }
        }

        override func stopLoading() {
            pendingWork?.cancel()
            pendingWork = nil
        }
    }

    private final class LockedDiagnostics: @unchecked Sendable {
        private let lock = NSLock()
        private var items: [String] = []
        func append(_ line: String) { lock.withLock { items.append(line) } }
        var snapshot: [String] { lock.withLock { items } }
        func reset() { lock.withLock { items.removeAll() } }
    }

    @MainActor private final class HoldSpeechPlayer: SpeechPlayer {
        var ended: ((String) -> Void)?
        var stopped = false
        func play(_ content: SpeechContent, started: @escaping () -> Void, ended: @escaping (String) -> Void) throws {
            self.ended = ended
            started()
        }
        func stop() {
            stopped = true
            let callback = ended
            ended = nil
            callback?("stopped")
        }
    }

    private func makeStubDaemon(
        speechBoundaryRetryDelays: [Duration] = [.milliseconds(1), .milliseconds(2), .milliseconds(4)],
        dictationRetryDelays: [Duration] = [.milliseconds(1), .milliseconds(2), .milliseconds(4)],
        speechInstance: String? = nil,
        logDiagnostic: @escaping @Sendable (String) -> Void = { _ in },
        handler: @escaping (URLRequest) throws -> (Int, [String: String], Data)
    ) throws -> (Daemon, URL) {
        let token = FileManager.default.temporaryDirectory.appendingPathComponent("mc-test-token-\(UUID().uuidString)")
        try Data("test-token".utf8).write(to: token)
        StubHTTPProtocol.lock.withLock {
            StubHTTPProtocol.handler = handler
            StubHTTPProtocol.delaySeconds = nil
            StubHTTPProtocol.onStart = nil
        }
        let configuration = URLSessionConfiguration.ephemeral
        configuration.protocolClasses = [StubHTTPProtocol.self]
        var env = [
            "MISSION_VOICE_DAEMON_URL": "http://127.0.0.1",
            "MISSION_VOICE_TOKEN_FILE": token.path,
            "MISSION_VOICE_MODEL_DIR": token.deletingLastPathComponent().path,
        ]
        if let speechInstance { env["MISSION_VOICE_LISTENER_INSTANCE"] = speechInstance }
        let daemon = Daemon(
            environment: env,
            configuration: configuration,
            speechBoundaryRetryDelays: speechBoundaryRetryDelays,
            dictationRetryDelays: dictationRetryDelays,
            logDiagnostic: logDiagnostic
        )
        return (daemon, token)
    }

    @MainActor func testHeartbeatHelloRetriesTransientFailuresWithBackoffWhenUnarmed() async throws {
        var attempts = 0
        var seenTimeouts: [TimeInterval] = []
        let (daemon, token) = try makeStubDaemon { request in
            attempts += 1
            seenTimeouts.append(request.timeoutInterval)
            if attempts == 1 { throw URLError(.timedOut) }
            if attempts == 2 { return (503, [:], Data()) }
            if attempts == 3 { throw URLError(.networkConnectionLost) }
            return (200, [:], Data(#"{"accepted":true,"protocol":"4.4"}"#.utf8))
        }
        defer {
            StubHTTPProtocol.lock.withLock { StubHTTPProtocol.handler = nil }
            try? FileManager.default.removeItem(at: token)
        }
        let policy = HelloRetryPolicy(
            timeout: 15,
            heartbeatInterval: .milliseconds(10),
            maxConsecutiveFailures: 4,
            initialBackoff: .milliseconds(500),
            maxBackoff: .seconds(4),
            playbackDeferCap: .seconds(30)
        )
        let listener = Listener(daemon: daemon, microphonePermission: { "granted" }, helloPolicy: policy)
        var sleeps: [Duration] = []
        var fatalErrors: [Error] = []
        await listener.runHeartbeat(sleep: { duration in
            sleeps.append(duration)
            if attempts >= 4 { throw CancellationError() }
        }, onFatalFailure: { error in
            fatalErrors.append(error)
        })
        XCTAssertEqual(attempts, 4)
        XCTAssertTrue(seenTimeouts.allSatisfy { $0 == 15 }, "unarmed hello must keep the 15 s timeout")
        XCTAssertEqual(sleeps, [.milliseconds(10), .milliseconds(500), .milliseconds(1000), .milliseconds(2000), .milliseconds(10)])
        XCTAssertTrue(fatalErrors.isEmpty, "transient failures within budget must recover without exiting")
    }

    @MainActor func testHeartbeatHelloDefersExitDuringActivePlaybackUntilPlaybackFinishes() async throws {
        let player = HoldSpeechPlayer()
        var helloAttempts = 0
        var daemonHealthy = false
        let (daemon, token) = try makeStubDaemon { request in
            if request.url?.path.hasSuffix("/events") == true {
                return (200, [:], Data(#"{"ok":true}"#.utf8))
            }
            helloAttempts += 1
            if !daemonHealthy { throw URLError(.timedOut) }
            return (200, [:], Data(#"{"accepted":true,"protocol":"4.4"}"#.utf8))
        }
        defer {
            StubHTTPProtocol.lock.withLock { StubHTTPProtocol.handler = nil }
            try? FileManager.default.removeItem(at: token)
        }
        let policy = HelloRetryPolicy(
            timeout: 15,
            heartbeatInterval: .milliseconds(10),
            maxConsecutiveFailures: 2,
            initialBackoff: .milliseconds(10),
            maxBackoff: .milliseconds(40),
            playbackDeferCap: .seconds(5)
        )
        let listener = Listener(daemon: daemon, microphonePermission: { "granted" }, player: player, helloPolicy: policy)
        try await listener.playback.apply(.system(id: "speaking-job", voiceId: "voice", text: "Active reply"))
        XCTAssertTrue(listener.playing)
        XCTAssertNil(listener.armedHold)

        var fatalCalled = false
        await listener.runHeartbeat(sleep: { _ in
            // After 4 failed heartbeats (> maxConsecutiveFailures of 2), playback is still active and has not exited.
            if helloAttempts == 4 {
                XCTAssertFalse(fatalCalled, "must not exit while audio playback is actively playing")
                XCTAssertFalse(player.stopped, "active audio player must not be cut off")
                daemonHealthy = true
            } else if helloAttempts >= 5 {
                throw CancellationError()
            }
        }, onFatalFailure: { _ in
            fatalCalled = true
        })
        XCTAssertFalse(fatalCalled)
        XCTAssertGreaterThanOrEqual(helloAttempts, 5)
        XCTAssertFalse(player.stopped)
        player.ended?("finished")
        let finishDeadline = ContinuousClock.now + .seconds(2)
        while listener.playing && ContinuousClock.now < finishDeadline {
            try await Task.sleep(for: .milliseconds(10))
        }
        XCTAssertFalse(listener.playing)
    }

    @MainActor func testHeartbeatHelloExitsPromptlyOnNonRetryableAndAfterExhaustedIdleRetries() async throws {
        var attempts = 0
        let (nonRetryDaemon, token1) = try makeStubDaemon { _ in
            attempts += 1
            return (409, [:], Data(#"{"error":"listener_in_use"}"#.utf8))
        }
        defer {
            StubHTTPProtocol.lock.withLock { StubHTTPProtocol.handler = nil }
            try? FileManager.default.removeItem(at: token1)
        }
        let policy = HelloRetryPolicy(
            timeout: 15,
            heartbeatInterval: .milliseconds(10),
            maxConsecutiveFailures: 3,
            initialBackoff: .milliseconds(10),
            maxBackoff: .milliseconds(40),
            playbackDeferCap: .seconds(5)
        )
        let listener1 = Listener(daemon: nonRetryDaemon, microphonePermission: { "granted" }, helloPolicy: policy)
        var fatal1 = 0
        await listener1.runHeartbeat(sleep: { _ in }, onFatalFailure: { _ in fatal1 += 1 })
        XCTAssertEqual(attempts, 1, "409 listener_in_use must not retry")
        XCTAssertEqual(fatal1, 1)

        var idleAttempts = 0
        let (idleDaemon, token2) = try makeStubDaemon { _ in
            idleAttempts += 1
            throw URLError(.timedOut)
        }
        defer {
            StubHTTPProtocol.lock.withLock { StubHTTPProtocol.handler = nil }
            try? FileManager.default.removeItem(at: token2)
        }
        let listener2 = Listener(daemon: idleDaemon, microphonePermission: { "granted" }, helloPolicy: policy)
        var fatal2 = 0
        await listener2.runHeartbeat(sleep: { _ in }, onFatalFailure: { _ in fatal2 += 1 })
        XCTAssertEqual(idleAttempts, 3, "idle listener exits after maxConsecutiveFailures")
        XCTAssertEqual(fatal2, 1)
    }

    @MainActor func testHeartbeatHelloExitsOncePlaybackFinishesWhenFailurePersists() async throws {
        let player = HoldSpeechPlayer()
        var helloAttempts = 0
        let (daemon, token) = try makeStubDaemon { request in
            if request.url?.path.hasSuffix("/events") == true {
                return (200, [:], Data(#"{"ok":true}"#.utf8))
            }
            helloAttempts += 1
            throw URLError(.timedOut)
        }
        defer {
            StubHTTPProtocol.lock.withLock { StubHTTPProtocol.handler = nil; StubHTTPProtocol.delaySeconds = nil }
            try? FileManager.default.removeItem(at: token)
        }
        let policy = HelloRetryPolicy(
            timeout: 15,
            heartbeatInterval: .milliseconds(5),
            maxConsecutiveFailures: 2,
            initialBackoff: .milliseconds(5),
            maxBackoff: .milliseconds(20),
            playbackDeferCap: .seconds(5)
        )
        let listener = Listener(daemon: daemon, microphonePermission: { "granted" }, player: player, helloPolicy: policy)
        try await listener.playback.apply(.system(id: "persist-fail-job", voiceId: "voice", text: "Active reply"))
        XCTAssertTrue(listener.playing)

        var fatalCount = 0
        await listener.runHeartbeat(sleep: { _ in
            if helloAttempts == 3 {
                XCTAssertEqual(fatalCount, 0, "must still defer exit while playback is active")
                XCTAssertTrue(listener.playing)
                player.ended?("finished")
                let finishDeadline = ContinuousClock.now + .seconds(2)
                while listener.playing && ContinuousClock.now < finishDeadline {
                    try await Task.sleep(for: .milliseconds(5))
                }
                XCTAssertFalse(listener.playing)
            }
        }, onFatalFailure: { _ in
            fatalCount += 1
        })
        XCTAssertEqual(fatalCount, 1, "persistent failure must exit promptly once playback finishes")
        XCTAssertFalse(listener.playing)
        XCTAssertEqual(helloAttempts, 4)
    }

    @MainActor func testHeartbeatHelloExpiresStrictlyAtPlaybackDeferCapWhilePlaybackStaysActive() async throws {
        // Case A: an outstanding stalled deferred request receives a reduced timeout and is
        // cancelled right at the configured playback deferral deadline.
        let player = HoldSpeechPlayer()
        let stateLock = NSLock()
        var startedHelloCount = 0
        var startedTimeouts: [TimeInterval] = []
        var deferEnteredAt: ContinuousClock.Instant?
        let (daemon, token) = try makeStubDaemon { request in
            if request.url?.path.hasSuffix("/events") == true {
                return (200, [:], Data(#"{"ok":true}"#.utf8))
            }
            stateLock.withLock {
                if startedHelloCount == 2 && deferEnteredAt == nil {
                    deferEnteredAt = ContinuousClock.now
                }
            }
            throw URLError(.timedOut)
        }
        StubHTTPProtocol.lock.withLock {
            StubHTTPProtocol.onStart = { request in
                guard request.url?.path.hasSuffix("/hello") == true else { return }
                stateLock.withLock {
                    startedHelloCount += 1
                    startedTimeouts.append(request.timeoutInterval)
                }
            }
            StubHTTPProtocol.delaySeconds = { request in
                guard request.url?.path.hasSuffix("/hello") == true else { return 0 }
                let count = stateLock.withLock { startedHelloCount }
                // After entering deferral (attempt 3+), stall requests for 2 s to verify the cap interrupts them.
                return count >= 2 ? 2.0 : 0
            }
        }
        defer {
            StubHTTPProtocol.lock.withLock {
                StubHTTPProtocol.handler = nil
                StubHTTPProtocol.delaySeconds = nil
                StubHTTPProtocol.onStart = nil
            }
            try? FileManager.default.removeItem(at: token)
        }
        let policy = HelloRetryPolicy(
            timeout: 15,
            heartbeatInterval: .milliseconds(5),
            maxConsecutiveFailures: 2,
            initialBackoff: .milliseconds(40),
            maxBackoff: .seconds(4),
            playbackDeferCap: .milliseconds(300)
        )
        let listener = Listener(daemon: daemon, microphonePermission: { "granted" }, player: player, helloPolicy: policy)
        try await listener.playback.apply(.system(id: "cap-expiry-job", voiceId: "voice", text: "Long reply"))
        XCTAssertTrue(listener.playing)

        var fatalCount = 0
        var fatalAt: ContinuousClock.Instant?
        var clampedSleeps: [Duration] = []
        await listener.runHeartbeat(sleep: { duration in
            clampedSleeps.append(duration)
            try await Task.sleep(for: duration)
        }, onFatalFailure: { _ in
            fatalCount += 1
            fatalAt = ContinuousClock.now
        })
        let deferStart = try XCTUnwrap(stateLock.withLock { deferEnteredAt })
        let deferEnd = try XCTUnwrap(fatalAt)
        let deferElapsed = deferStart.duration(to: deferEnd)
        XCTAssertEqual(fatalCount, 1, "must exit once the playback deferral cap expires")
        XCTAssertTrue(listener.playing, "playback remained active through the deferral cap expiry")
        XCTAssertGreaterThanOrEqual(deferElapsed, .milliseconds(270),
            "deferral must persist until the configured 300 ms deadline, elapsed=\(deferElapsed)")
        XCTAssertLessThan(deferElapsed, .milliseconds(550),
            "deferral cap must interrupt a 2 s stalled request promptly at 300 ms, elapsed=\(deferElapsed)")
        XCTAssertTrue(clampedSleeps.allSatisfy { $0 <= .milliseconds(300) },
            "backoff sleeps during deferral must be clamped to remaining deferral budget: \(clampedSleeps)")
        let recordedTimeouts = stateLock.withLock { startedTimeouts }
        let deferredTimeouts = Array(recordedTimeouts.dropFirst(2))
        XCTAssertGreaterThanOrEqual(deferredTimeouts.count, 1,
            "at least one deferred hello request must start and have its reduced timeout recorded: \(recordedTimeouts)")
        XCTAssertTrue(deferredTimeouts.allSatisfy { $0 > 0 && $0 < policy.timeout && $0 <= 0.30 },
            "deferred hello requests must clamp timeoutInterval to remaining deferral budget: \(deferredTimeouts)")
        player.ended?("stopped")
        let caseAFinishDeadline = ContinuousClock.now + .seconds(2)
        while listener.playback.busy && ContinuousClock.now < caseAFinishDeadline {
            try await Task.sleep(for: .milliseconds(5))
        }
        XCTAssertFalse(listener.playback.busy)

        // Case B: an oversized 4 s backoff is clamped to the remaining 250 ms deferral budget.
        let backoffPlayer = HoldSpeechPlayer()
        var backoffDeferEnteredAt: ContinuousClock.Instant?
        StubHTTPProtocol.lock.withLock {
            StubHTTPProtocol.delaySeconds = nil
            StubHTTPProtocol.onStart = nil
        }
        let (backoffDaemon, token2) = try makeStubDaemon { request in
            if request.url?.path.hasSuffix("/events") == true {
                return (200, [:], Data(#"{"ok":true}"#.utf8))
            }
            stateLock.withLock {
                if backoffDeferEnteredAt == nil { backoffDeferEnteredAt = ContinuousClock.now }
            }
            throw URLError(.timedOut)
        }
        defer { try? FileManager.default.removeItem(at: token2) }
        let backoffPolicy = HelloRetryPolicy(
            timeout: 15,
            heartbeatInterval: .milliseconds(5),
            maxConsecutiveFailures: 1,
            initialBackoff: .seconds(4),
            maxBackoff: .seconds(4),
            playbackDeferCap: .milliseconds(250)
        )
        let backoffListener = Listener(daemon: backoffDaemon, microphonePermission: { "granted" }, player: backoffPlayer, helloPolicy: backoffPolicy)
        try await backoffListener.playback.apply(.system(id: "cap-backoff-job", voiceId: "voice", text: "Long reply"))
        XCTAssertTrue(backoffListener.playing)

        var backoffFatalCount = 0
        var backoffFatalAt: ContinuousClock.Instant?
        var backoffSleeps: [Duration] = []
        await backoffListener.runHeartbeat(sleep: { duration in
            backoffSleeps.append(duration)
            try await Task.sleep(for: duration)
        }, onFatalFailure: { _ in
            backoffFatalCount += 1
            backoffFatalAt = ContinuousClock.now
        })
        let backoffStart = try XCTUnwrap(stateLock.withLock { backoffDeferEnteredAt })
        let backoffEnd = try XCTUnwrap(backoffFatalAt)
        let backoffElapsed = backoffStart.duration(to: backoffEnd)
        XCTAssertEqual(backoffFatalCount, 1)
        XCTAssertTrue(backoffListener.playing)
        XCTAssertGreaterThanOrEqual(backoffElapsed, .milliseconds(220),
            "clamped backoff deferral must persist until the 250 ms deadline, elapsed=\(backoffElapsed)")
        XCTAssertLessThan(backoffElapsed, .milliseconds(500),
            "oversized 4 s backoff must be clamped to the 250 ms deferral cap, elapsed=\(backoffElapsed)")
        let deferredSleeps = Array(backoffSleeps.dropFirst())
        XCTAssertGreaterThanOrEqual(deferredSleeps.count, 1)
        XCTAssertTrue(deferredSleeps.allSatisfy { $0 <= .milliseconds(250) },
            "deferred backoff sleep must be clamped to <= 250 ms: \(deferredSleeps)")
        XCTAssertGreaterThanOrEqual(deferredSleeps[0], .milliseconds(150),
            "deferred backoff sleep must consume the remaining deferral window instead of exiting immediately: \(deferredSleeps)")
        backoffPlayer.ended?("stopped")
        let caseBFinishDeadline = ContinuousClock.now + .seconds(2)
        while backoffListener.playback.busy && ContinuousClock.now < caseBFinishDeadline {
            try await Task.sleep(for: .milliseconds(5))
        }
        XCTAssertFalse(backoffListener.playback.busy)
    }

    @MainActor func testDirectivePollTimeoutDuringUnarmedActivePlaybackContinuesAndPollsAgain() async throws {
        let player = HoldSpeechPlayer()
        let attemptLock = NSLock()
        var pollAttempts = 0
        let (daemon, token) = try makeStubDaemon { request in
            if request.url?.path.hasSuffix("/events") == true {
                return (200, [:], Data(#"{"ok":true}"#.utf8))
            }
            let attempt = attemptLock.withLock { pollAttempts += 1; return pollAttempts }
            if attempt == 1 {
                throw URLError(.timedOut)
            }
            if attempt == 2 {
                let body = #"{"revision":"rev-after-timeout","capture":false,"inputDevice":"default","roster":[],"speak":{"id":"poll-timeout-job","kind":"system","voiceId":"voice","text":"Active reply"}}"#
                return (200, [:], Data(body.utf8))
            }
            throw URLError(.timedOut)
        }
        defer {
            StubHTTPProtocol.lock.withLock {
                StubHTTPProtocol.handler = nil
                StubHTTPProtocol.delaySeconds = nil
                StubHTTPProtocol.onStart = nil
            }
            try? FileManager.default.removeItem(at: token)
        }
        let listener = Listener(daemon: daemon, microphonePermission: { "granted" }, player: player)
        try await listener.playback.apply(.system(id: "poll-timeout-job", voiceId: "voice", text: "Active reply"))
        XCTAssertNil(listener.armedHold, "playback must be unarmed to exercise the playback.busy branch")
        XCTAssertTrue(listener.playback.busy)

        var revision: String? = "rev-initial"
        let (data, http) = try await listener.nextDirective(revision: &revision, formStream: nil)
        XCTAssertEqual(http.statusCode, 200)
        XCTAssertEqual(attemptLock.withLock { pollAttempts }, 2,
            "first directive poll timeout during unarmed active playback must retry and succeed on next poll")
        let decoded = try JSONDecoder().decode(Directive.self, from: data)
        XCTAssertEqual(decoded.revision, "rev-after-timeout")
        XCTAssertTrue(listener.playback.busy, "active playback must remain running across directive poll timeout")
        XCTAssertFalse(player.stopped)
        XCTAssertNil(listener.armedHold)

        // Once playback finishes and the listener is unarmed and idle, a directive poll timeout propagates.
        player.ended?("finished")
        let finishDeadline = ContinuousClock.now + .seconds(2)
        while listener.playback.busy && ContinuousClock.now < finishDeadline {
            try await Task.sleep(for: .milliseconds(5))
        }
        XCTAssertFalse(listener.playback.busy)
        do {
            _ = try await listener.nextDirective(revision: &revision, formStream: nil)
            XCTFail("directive poll timeout while unarmed and idle must propagate")
        } catch let error as URLError {
            XCTAssertEqual(error.code, .timedOut)
        }
        XCTAssertEqual(attemptLock.withLock { pollAttempts }, 3)
    }

    func testSpeechBoundaryRetriesTransientFailuresBeforeLoggingDiagnostic() async throws {
        let diag = LockedDiagnostics()
        let attemptLock = NSLock()
        var attempts = 0
        let (daemon, token) = try makeStubDaemon(logDiagnostic: { line in
            diag.append(line)
        }) { _ in
            let current = attemptLock.withLock { attempts += 1; return attempts }
            if current == 1 { throw URLError(.timedOut) }
            if current == 2 { return (503, [:], Data()) }
            return (200, ["x-voice-dictation": "1"], Data(#"{"accepted":true}"#.utf8))
        }
        defer {
            StubHTTPProtocol.lock.withLock { StubHTTPProtocol.handler = nil; StubHTTPProtocol.delaySeconds = nil }
            try? FileManager.default.removeItem(at: token)
        }
        let recovered = await daemon.sendSpeech(Daemon.SpeechKey(revision: "rev-1", onset: 42), phase: "start")
        XCTAssertTrue(recovered)
        XCTAssertEqual(attemptLock.withLock { attempts }, 3)
        XCTAssertTrue(diag.snapshot.isEmpty, "recovered transient boundary failures must not log errors")

        // When all retries fail, log the diagnostic exactly once.
        var failAttempts = 0
        StubHTTPProtocol.lock.withLock {
            StubHTTPProtocol.handler = { _ in
                attemptLock.withLock { failAttempts += 1 }
                return (503, [:], Data())
            }
        }
        let exhausted = await daemon.sendSpeech(Daemon.SpeechKey(revision: "rev-2", onset: 99), phase: "finish")
        XCTAssertFalse(exhausted)
        XCTAssertEqual(attemptLock.withLock { failAttempts }, 4, "1 initial attempt plus 3 retries")
        XCTAssertEqual(diag.snapshot, ["Voice listener could not report a speech boundary."])
    }

    func testSpeechBoundaryCancellationDuringBackoffAndNonRetryableRejection() async throws {
        let diag = LockedDiagnostics()
        let attemptLock = NSLock()
        var cancelAttempts = 0
        let (cancelDaemon, token1) = try makeStubDaemon(
            speechBoundaryRetryDelays: [.seconds(5), .seconds(5)],
            logDiagnostic: { line in diag.append(line) }
        ) { _ in
            attemptLock.withLock { cancelAttempts += 1 }
            return (503, [:], Data())
        }
        defer {
            StubHTTPProtocol.lock.withLock { StubHTTPProtocol.handler = nil; StubHTTPProtocol.delaySeconds = nil }
            try? FileManager.default.removeItem(at: token1)
        }
        let task = Task {
            await cancelDaemon.sendSpeech(Daemon.SpeechKey(revision: "rev-cancel", onset: 100), phase: "start")
        }
        let waitDeadline = ContinuousClock.now + .seconds(2)
        while attemptLock.withLock({ cancelAttempts }) == 0 && ContinuousClock.now < waitDeadline {
            try await Task.sleep(for: .milliseconds(5))
        }
        XCTAssertEqual(attemptLock.withLock { cancelAttempts }, 1)
        task.cancel()
        let cancelledResult = await task.value
        XCTAssertFalse(cancelledResult)
        try await Task.sleep(for: .milliseconds(30))
        XCTAssertEqual(attemptLock.withLock { cancelAttempts }, 1, "cancelled boundary must not make further requests")
        XCTAssertTrue(diag.snapshot.isEmpty, "cancelled boundary must not log a diagnostic")

        // Non-retryable HTTP 401 stops on the first attempt and logs one diagnostic.
        var rejectedAttempts = 0
        let (rejectDaemon, token2) = try makeStubDaemon(
            speechBoundaryRetryDelays: [.milliseconds(5), .milliseconds(5)],
            logDiagnostic: { line in diag.append(line) }
        ) { _ in
            attemptLock.withLock { rejectedAttempts += 1 }
            return (401, [:], Data())
        }
        defer { try? FileManager.default.removeItem(at: token2) }
        let rejected = await rejectDaemon.sendSpeech(Daemon.SpeechKey(revision: "rev-401", onset: 200), phase: "finish")
        XCTAssertFalse(rejected)
        XCTAssertEqual(attemptLock.withLock { rejectedAttempts }, 1, "HTTP 401 must not retry")
        XCTAssertEqual(diag.snapshot, ["Voice listener could not report a speech boundary."])
    }

    @MainActor func testStartupHelloRetriesTransientFailuresAndRejectsNonRetryableErrors() async throws {
        let stateLock = NSLock()
        var attempts = 0
        let (daemon, token) = try makeStubDaemon { _ in
            let current = stateLock.withLock { attempts += 1; return attempts }
            if current == 1 { throw URLError(.timedOut) }
            if current == 2 { return (503, [:], Data()) }
            return (200, [:], Data(#"{"accepted":true,"protocol":"4.5"}"#.utf8))
        }
        defer {
            StubHTTPProtocol.lock.withLock { StubHTTPProtocol.handler = nil; StubHTTPProtocol.delaySeconds = nil }
            try? FileManager.default.removeItem(at: token)
        }
        let policy = HelloRetryPolicy(
            timeout: 15,
            heartbeatInterval: .milliseconds(5),
            maxConsecutiveFailures: 4,
            initialBackoff: .milliseconds(10),
            maxBackoff: .milliseconds(30),
            playbackDeferCap: .seconds(5)
        )
        let listener = Listener(daemon: daemon, microphonePermission: { "granted" }, helloPolicy: policy)
        var recordedSleeps: [Duration] = []
        try await listener.helloWithRetry(sleep: { duration in
            recordedSleeps.append(duration)
        })
        XCTAssertEqual(stateLock.withLock { attempts }, 3, "initial hello must recover after transient timeout and HTTP 503")
        XCTAssertEqual(recordedSleeps, [.milliseconds(10), .milliseconds(20)], "startup retries must use exponential backoff")

        // Persistent transient failures exhaust at maxConsecutiveFailures with capped backoff and throw.
        var failAttempts = 0
        StubHTTPProtocol.lock.withLock {
            StubHTTPProtocol.handler = { _ in
                stateLock.withLock { failAttempts += 1 }
                return (503, [:], Data())
            }
        }
        var exhaustedSleeps: [Duration] = []
        do {
            try await listener.helloWithRetry(sleep: { duration in
                exhaustedSleeps.append(duration)
            })
            XCTFail("persistent transient startup hello failures must eventually throw")
        } catch Daemon.ServiceError.http(503) {
            // Expected terminal error after maxConsecutiveFailures attempts.
        }
        XCTAssertEqual(stateLock.withLock { failAttempts }, 4)
        XCTAssertEqual(exhaustedSleeps, [.milliseconds(10), .milliseconds(20), .milliseconds(30)])

        // Non-retryable rejections (HTTP 401 and 409) propagate immediately on the first attempt.
        for status in [401, 409] {
            var rejectedAttempts = 0
            StubHTTPProtocol.lock.withLock {
                StubHTTPProtocol.handler = { _ in
                    stateLock.withLock { rejectedAttempts += 1 }
                    return (status, [:], Data())
                }
            }
            var rejectedSleeps: [Duration] = []
            do {
                try await listener.helloWithRetry(sleep: { duration in
                    rejectedSleeps.append(duration)
                })
                XCTFail("HTTP \(status) must fail startup hello immediately")
            } catch Daemon.ServiceError.http(let code) {
                XCTAssertEqual(code, status)
            }
            XCTAssertEqual(stateLock.withLock { rejectedAttempts }, 1, "HTTP \(status) must not retry")
            XCTAssertTrue(rejectedSleeps.isEmpty, "HTTP \(status) must not sleep before failing")
        }

        // Cancellation during backoff exits immediately without issuing further startup requests.
        var cancelAttempts = 0
        StubHTTPProtocol.lock.withLock {
            StubHTTPProtocol.handler = { _ in
                stateLock.withLock { cancelAttempts += 1 }
                return (503, [:], Data())
            }
        }
        let cancelTask = Task { @MainActor in
            try await listener.helloWithRetry(sleep: { _ in
                try await Task.sleep(for: .seconds(5))
            })
        }
        let waitDeadline = ContinuousClock.now + .seconds(2)
        while stateLock.withLock({ cancelAttempts }) == 0 && ContinuousClock.now < waitDeadline {
            try await Task.sleep(for: .milliseconds(5))
        }
        XCTAssertEqual(stateLock.withLock { cancelAttempts }, 1)
        cancelTask.cancel()
        do {
            try await cancelTask.value
            XCTFail("cancelled startup hello must throw CancellationError")
        } catch where Daemon.isCancellation(error) {
            // Expected cancellation.
        }
        XCTAssertEqual(stateLock.withLock { cancelAttempts }, 1, "cancelled startup hello must not retry")
    }

    private func makeDirectiveResponse(_ headers: [String: String] = [:]) -> HTTPURLResponse {
        HTTPURLResponse(
            url: URL(string: "http://127.0.0.1/voice/listener/directive")!,
            statusCode: 200,
            httpVersion: nil,
            headerFields: headers
        )!
    }

    private func decodeDirective(_ json: String) throws -> Directive {
        try JSONDecoder().decode(Directive.self, from: Data(json.utf8))
    }

    @MainActor private func makeOfflineMicrophone(
        held: Bool,
        delay: Int,
        limit: CaptureLimit,
        conversation: ConversationDirective?,
        onSpeechStart: @escaping (Int64) -> Void,
        onSegmentDropped: @escaping SegmentDropped,
        onStopped: @escaping @MainActor (Microphone) -> Void
    ) throws -> Microphone {
        let format = AVAudioFormat(standardFormatWithSampleRate: 16_000, channels: 1)!
        let engine = TapFixtureEngine()
        try engine.enableManualRenderingMode(.offline, format: format, maximumFrameCount: 1024)
        XCTAssertTrue(engine.inputNode.setManualRenderingInputPCMFormat(format) { _ in nil })
        engine.connect(engine.inputNode, to: engine.mainMixerNode, format: format)
        return try Microphone(
            selection: "system-default", held: held, endOfSpeechMs: delay, limit: limit,
            conversation: conversation, devices: [], engine: engine,
            onSpeechStart: onSpeechStart, onSegmentDropped: onSegmentDropped, onStopped: onStopped
        )
    }

    @MainActor func testDirectPipeHoldReopensAfterPrePlaybackSpeakerRevocationWithoutOverlappingPlayback() async throws {
        let player = HoldSpeechPlayer()
        let requestLock = NSLock()
        var drops: [[String: Any]] = []
        let (daemon, token) = try makeStubDaemon(speechInstance: "shell_test-instance") { request in
            if request.url?.path.hasSuffix("/dropped") == true {
                var body = request.httpBody ?? Data()
                if let stream = request.httpBodyStream {
                    stream.open()
                    defer { stream.close() }
                    var buf = [UInt8](repeating: 0, count: 1024)
                    while true {
                        let n = stream.read(&buf, maxLength: buf.count)
                        guard n > 0 else { break }
                        body.append(contentsOf: buf.prefix(n))
                    }
                }
                if let json = (try? JSONSerialization.jsonObject(with: body)) as? [String: Any] {
                    requestLock.withLock { drops.append(json) }
                }
            }
            return (200, [:], Data(#"{"ok":true,"accepted":true}"#.utf8))
        }
        defer {
            StubHTTPProtocol.lock.withLock { StubHTTPProtocol.handler = nil }
            try? FileManager.default.removeItem(at: token)
        }

        var openedCount = 0
        var logs: [(event: String, reason: String, revision: String?)] = []
        let listener = Listener(
            daemon: daemon,
            microphonePermission: { "granted" },
            player: player,
            holdPipeEnabled: true,
            assumeRecognizerReady: true,
            openInput: { _, held, delay, limit, conversation, start, drop, stop in
                openedCount += 1
                return try self.makeOfflineMicrophone(
                    held: held, delay: delay, limit: limit, conversation: conversation,
                    onSpeechStart: start, onSegmentDropped: drop, onStopped: stop
                )
            }
        )
        listener.logDictationEvent = { event, reason, revision, _, _, _ in
            logs.append((event, reason, revision))
        }
        defer { listener.close() }

        let session = UUID().uuidString
        let grant1 = UUID().uuidString
        let grant2 = UUID().uuidString
        var revision: String?
        var formStream: String?

        // 1) Arm direct hold grant1.
        try await listener.applyDirective(
            try decodeDirective(#"{"revision":"rev-armed-1","capture":false,"inputDevice":"built-in","roster":[],"localHold":{"session":"\#(session)","grant":"\#(grant1)"}}"#),
            http: makeDirectiveResponse(),
            revision: &revision,
            formStream: &formStream
        )
        XCTAssertEqual(listener.armedHold?.grant, grant1)

        // 2) Key-down arrives over pipe and opens mic locally before shell-report/dictation reaches daemon.
        let press = hostTimeUs() - 10_000
        listener.handle(HoldEdge(action: .start, session: session, press: press, release: nil))
        XCTAssertEqual(openedCount, 1)
        XCTAssertEqual(listener.current?.revision, "\(grant1):\(press)")
        XCTAssertTrue(listener.current?.mic?.isRunning == true)

        // 3) Pre-playback speaker revocation arrives while capturePausePending withholds `speak: null`.
        try await listener.applyDirective(
            try decodeDirective(#"{"revision":"rev-pause","capture":false,"inputDevice":"built-in","roster":[]}"#),
            http: makeDirectiveResponse(["x-voice-revoke-reason": "speaker"]),
            revision: &revision,
            formStream: &formStream
        )
        XCTAssertNil(listener.armedHold, "localHold must be disarmed before speaker playback")
        XCTAssertNil(listener.current, "mic must be closed before speaker playback")
        XCTAssertTrue(logs.contains { $0.event == "hold-cancelled" && $0.reason == "speech-to-play" && $0.revision == "\(grant1):\(press)" },
            "speaker revoke-reason header must map to speech-to-play, got \(logs)")
        XCTAssertFalse(logs.contains { $0.reason == "directive-change" },
            "speaker revocation must not log directive-change: \(logs)")

        // 4) Reply starts playing, then stops after late shell-report interrupts it. Mic stays closed throughout playback.
        try await listener.applyDirective(
            try decodeDirective(#"{"revision":"rev-speak","capture":false,"inputDevice":"built-in","roster":[],"speak":{"id":"reply-1","kind":"system","voiceId":"v","text":"Hello"}}"#),
            http: makeDirectiveResponse(["x-voice-revoke-reason": "speaker"]),
            revision: &revision,
            formStream: &formStream
        )
        XCTAssertTrue(listener.playing)
        XCTAssertNil(listener.current, "capture must never overlap active speaker playback")
        XCTAssertEqual(openedCount, 1)

        try await listener.applyDirective(
            try decodeDirective(#"{"revision":"rev-stop","capture":false,"inputDevice":"built-in","roster":[],"speak":{"id":"reply-1","stop":true}}"#),
            http: makeDirectiveResponse(["x-voice-revoke-reason": "speaker"]),
            revision: &revision,
            formStream: &formStream
        )
        let stopDeadline = ContinuousClock.now + .seconds(2)
        while listener.playing && ContinuousClock.now < stopDeadline {
            try await Task.sleep(for: .milliseconds(5))
        }
        XCTAssertFalse(listener.playing)
        XCTAssertNil(listener.current)

        // 5) Daemon re-arms with replacement grant2 for the interrupted press -> listener reopens mic cleanly without .stalePress.
        try await listener.applyDirective(
            try decodeDirective(#"{"revision":"rev-armed-2","capture":false,"inputDevice":"built-in","roster":[],"localHold":{"session":"\#(session)","grant":"\#(grant2)"}}"#),
            http: makeDirectiveResponse(),
            revision: &revision,
            formStream: &formStream
        )
        XCTAssertEqual(listener.armedHold?.grant, grant2)
        XCTAssertEqual(openedCount, 2, "promoted hold must reopen once the interrupted reply stops and re-arms")
        XCTAssertEqual(listener.current?.revision, "\(grant2):\(press)")
        XCTAssertTrue(listener.current?.mic?.isRunning == true)
        XCTAssertFalse(logs.contains { $0.reason == "stale-press" }, "reopened press must not be rejected as stale-press")

        // 6) Releasing the held key ends the reopened capture cleanly under grant2:press.
        let release = hostTimeUs()
        listener.handle(HoldEdge(action: .release, session: session, press: press, release: release))
        XCTAssertNil(listener.current)
        XCTAssertEqual(requestLock.withLock { drops.count }, 0)

        // 7) If a promoted hold is released BEFORE re-arming, it does not reopen when grant3 arrives.
        let grant3 = UUID().uuidString
        let press2 = hostTimeUs()
        listener.handle(HoldEdge(action: .start, session: session, press: press2, release: nil))
        XCTAssertEqual(openedCount, 3)
        try await listener.applyDirective(
            try decodeDirective(#"{"revision":"rev-pause-2","capture":false,"inputDevice":"built-in","roster":[]}"#),
            http: makeDirectiveResponse(["x-voice-revoke-reason": "speaker"]),
            revision: &revision,
            formStream: &formStream
        )
        XCTAssertNil(listener.current)
        listener.handle(HoldEdge(action: .release, session: session, press: press2, release: hostTimeUs()))
        try await listener.applyDirective(
            try decodeDirective(#"{"revision":"rev-armed-3","capture":false,"inputDevice":"built-in","roster":[],"localHold":{"session":"\#(session)","grant":"\#(grant3)"}}"#),
            http: makeDirectiveResponse(),
            revision: &revision,
            formStream: &formStream
        )
        XCTAssertEqual(openedCount, 3, "a promoted hold released before re-arming must not reopen")
        XCTAssertNil(listener.current)

        // 8) A promoted hold cancelled over the pipe before re-arming is cleared and never reopens,
        //    and an unrelated stale press (older than latestPress) is still rejected as stale-press.
        let grant4 = UUID().uuidString
        let press3 = hostTimeUs()
        listener.handle(HoldEdge(action: .start, session: session, press: press3, release: nil))
        XCTAssertEqual(openedCount, 4)
        try await listener.applyDirective(
            try decodeDirective(#"{"revision":"rev-pause-3","capture":false,"inputDevice":"built-in","roster":[]}"#),
            http: makeDirectiveResponse(["x-voice-revoke-reason": "speaker"]),
            revision: &revision,
            formStream: &formStream
        )
        XCTAssertNil(listener.current)
        listener.handle(HoldEdge(action: .cancel, session: session, press: press3, release: nil))
        try await listener.applyDirective(
            try decodeDirective(#"{"revision":"rev-armed-4","capture":false,"inputDevice":"built-in","roster":[],"localHold":{"session":"\#(session)","grant":"\#(grant4)"}}"#),
            http: makeDirectiveResponse(),
            revision: &revision,
            formStream: &formStream
        )
        XCTAssertEqual(openedCount, 4, "a promoted hold cancelled before re-arming must not reopen")
        XCTAssertNil(listener.current)

        let stalePress = press3 - 5_000
        listener.handle(HoldEdge(action: .start, session: session, press: stalePress, release: nil))
        XCTAssertEqual(openedCount, 4, "unrelated stale press must not open capture")
        XCTAssertNil(listener.current)
        XCTAssertTrue(logs.contains { $0.event == "press-ignored" && $0.reason == "stale-press" && $0.revision == "\(grant4):\(stalePress)" },
            "unrelated stale press must still be rejected as stale-press: \(logs)")

        listener.close()
        await daemon.drainDictationReports()
        await daemon.drainSpeechFinishes()
    }

    @MainActor func testSpeakerRevokeReasonMapsToSpeechToPlayAndGrantMapsToDirectiveChange() async throws {
        let (daemon, token) = try makeStubDaemon { _ in
            return (200, [:], Data(#"{"accepted":true}"#.utf8))
        }
        defer {
            StubHTTPProtocol.lock.withLock { StubHTTPProtocol.handler = nil }
            try? FileManager.default.removeItem(at: token)
        }

        var logs: [(event: String, reason: String, revision: String?)] = []
        let listener = Listener(
            daemon: daemon,
            microphonePermission: { "granted" },
            holdPipeEnabled: true,
            assumeRecognizerReady: true,
            openInput: { _, held, delay, limit, conversation, start, drop, stop in
                try self.makeOfflineMicrophone(
                    held: held, delay: delay, limit: limit, conversation: conversation,
                    onSpeechStart: start, onSegmentDropped: drop, onStopped: stop
                )
            }
        )
        listener.logDictationEvent = { event, reason, revision, _, _, _ in
            logs.append((event, reason, revision))
        }
        defer { listener.close() }

        let session = UUID().uuidString
        let grant = UUID().uuidString
        var revision: String?
        var formStream: String?

        // Case A: Direct hold that already heard speech receives x-voice-revoke-reason: speaker -> hold-ended reason=speech-to-play.
        try await listener.applyDirective(
            try decodeDirective(#"{"revision":"rev-1","capture":false,"inputDevice":"built-in","roster":[],"localHold":{"session":"\#(session)","grant":"\#(grant)"}}"#),
            http: makeDirectiveResponse(),
            revision: &revision,
            formStream: &formStream
        )
        let press1 = hostTimeUs() - 5_000
        listener.handle(HoldEdge(action: .start, session: session, press: press1, release: nil))
        listener.current?.speechHeard.set()
        try await listener.applyDirective(
            try decodeDirective(#"{"revision":"rev-2","capture":false,"inputDevice":"built-in","roster":[]}"#),
            http: makeDirectiveResponse(["x-voice-revoke-reason": "speaker"]),
            revision: &revision,
            formStream: &formStream
        )
        XCTAssertTrue(logs.contains { $0.event == "hold-ended" && $0.reason == "speech-to-play" && $0.revision == "\(grant):\(press1)" },
            "speaker revoke header on hold with speech must log hold-ended reason=speech-to-play: \(logs)")

        // Case B: Non-speaker revocation (x-voice-revoke-reason: grant) logs directive-change and does not promote.
        let grant2 = UUID().uuidString
        let grant3 = UUID().uuidString
        try await listener.applyDirective(
            try decodeDirective(#"{"revision":"rev-3","capture":false,"inputDevice":"built-in","roster":[],"localHold":{"session":"\#(session)","grant":"\#(grant2)"}}"#),
            http: makeDirectiveResponse(),
            revision: &revision,
            formStream: &formStream
        )
        let press2 = hostTimeUs()
        listener.handle(HoldEdge(action: .start, session: session, press: press2, release: nil))
        try await listener.applyDirective(
            try decodeDirective(#"{"revision":"rev-4","capture":false,"inputDevice":"built-in","roster":[]}"#),
            http: makeDirectiveResponse(["x-voice-revoke-reason": "grant"]),
            revision: &revision,
            formStream: &formStream
        )
        XCTAssertTrue(logs.contains { $0.event == "hold-cancelled" && $0.reason == "directive-change" && $0.revision == "\(grant2):\(press2)" },
            "grant revoke header must map to directive-change: \(logs)")
        // Re-arming after a non-speaker revocation must NOT reopen the cancelled press.
        try await listener.applyDirective(
            try decodeDirective(#"{"revision":"rev-5","capture":false,"inputDevice":"built-in","roster":[],"localHold":{"session":"\#(session)","grant":"\#(grant3)"}}"#),
            http: makeDirectiveResponse(),
            revision: &revision,
            formStream: &formStream
        )
        XCTAssertNil(listener.current, "non-speaker grant revocation must not promote or reopen the old press")
        listener.close()
        await daemon.drainDictationReports()
        await daemon.drainSpeechFinishes()
    }

    @MainActor func testReportDictationRetriesFailedPostsAndUpdatesReportedOnlyOnSuccess() async throws {
        let stateLock = NSLock()
        var attempts = 0
        var mode = "fail-twice-then-succeed"
        var receivedOpen: [Int] = []
        let diag = LockedDiagnostics()

        let (daemon, token) = try makeStubDaemon(
            dictationRetryDelays: [.milliseconds(10), .milliseconds(10)],
            logDiagnostic: { diag.append($0) }
        ) { request in
            guard request.url?.path.hasSuffix("/dictation") == true else {
                return (200, [:], Data(#"{"accepted":true}"#.utf8))
            }
            var body = request.httpBody ?? Data()
            if let stream = request.httpBodyStream {
                stream.open()
                defer { stream.close() }
                var buf = [UInt8](repeating: 0, count: 1024)
                while true {
                    let n = stream.read(&buf, maxLength: buf.count)
                    guard n > 0 else { break }
                    body.append(contentsOf: buf.prefix(n))
                }
            }
            let openVal = ((try? JSONSerialization.jsonObject(with: body)) as? [String: Any])?["open"] as? Int ?? -1
            let (attempt, currentMode) = stateLock.withLock { () -> (Int, String) in
                attempts += 1
                receivedOpen.append(openVal)
                return (attempts, mode)
            }
            switch currentMode {
            case "fail-twice-then-succeed":
                if attempt <= 2 { return (503, [:], Data()) }
                return (200, [:], Data(#"{"accepted":true}"#.utf8))
            case "always-fail":
                throw URLError(.timedOut)
            default:
                return (200, [:], Data(#"{"accepted":true}"#.utf8))
            }
        }
        defer {
            StubHTTPProtocol.lock.withLock { StubHTTPProtocol.handler = nil }
            try? FileManager.default.removeItem(at: token)
        }

        let listener = Listener(daemon: daemon, microphonePermission: { "granted" })

        // 1) Transient 503 failures retry with bounded backoff; `reported.held` flips true ONLY after HTTP 200.
        let batch1 = Capture("g:1", daemon: daemon, direct: true, held: true)
        batch1.mic = try makeOfflineMicrophone(held: true, delay: 800, limit: .oneMinute, conversation: nil,
                                               onSpeechStart: { _ in }, onSegmentDropped: { _, _ in }, onStopped: { _ in })
        listener.current = batch1
        XCTAssertFalse(listener.reported.held, "reported.held must not flip before HTTP POST succeeds")
        let retryDeadline = ContinuousClock.now + .seconds(2)
        while !listener.reported.held && ContinuousClock.now < retryDeadline {
            try await Task.sleep(for: .milliseconds(5))
        }
        XCTAssertTrue(listener.reported.held, "reported.held must flip true once retry succeeds")
        XCTAssertEqual(stateLock.withLock { attempts }, 3, "two 503 failures + one successful retry")
        XCTAssertTrue(diag.snapshot.isEmpty, "recovered retry must not log a failure diagnostic")

        // Close batch1 so reported.held returns to false cleanly.
        batch1.cancel()
        listener.current = nil
        let closeDeadline = ContinuousClock.now + .seconds(2)
        while listener.reported.held && ContinuousClock.now < closeDeadline {
            try await Task.sleep(for: .milliseconds(5))
        }
        XCTAssertFalse(listener.reported.held)

        // 2) When all bounded retries fail, `reported.held` stays false so a subsequent check retries cleanly.
        stateLock.withLock {
            mode = "always-fail"
            attempts = 0
        }
        let batch2 = Capture("g:2", daemon: daemon, direct: true, held: true)
        batch2.mic = try makeOfflineMicrophone(held: true, delay: 800, limit: .oneMinute, conversation: nil,
                                               onSpeechStart: { _ in }, onSegmentDropped: { _, _ in }, onStopped: { _ in })
        listener.current = batch2
        let exhaustDeadline = ContinuousClock.now + .seconds(2)
        while diag.snapshot.isEmpty && ContinuousClock.now < exhaustDeadline {
            try await Task.sleep(for: .milliseconds(5))
        }
        XCTAssertEqual(stateLock.withLock { attempts }, 3, "initial attempt + 2 retries")
        XCTAssertFalse(listener.reported.held, "exhausted POST failure must keep reported.held false")

        // Once the daemon recovers, a subsequent dictationChanged() retries because reported.held is still false.
        stateLock.withLock {
            mode = "succeed"
            attempts = 0
        }
        listener.dictationChanged()
        let recoverDeadline = ContinuousClock.now + .seconds(2)
        while !listener.reported.held && ContinuousClock.now < recoverDeadline {
            try await Task.sleep(for: .milliseconds(5))
        }
        XCTAssertTrue(listener.reported.held, "subsequent check must retry and confirm once daemon recovers")
        XCTAssertEqual(stateLock.withLock { attempts }, 1)
        batch2.cancel()
        listener.current = nil
        await daemon.drainDictationReports()
        await daemon.drainSpeechFinishes()
    }

    @MainActor func testPromotedDirectHoldWithSpeechReopensAndEarlyReleaseSkipsDuplicateDrop() async throws {
        let player = HoldSpeechPlayer()
        let requestLock = NSLock()
        var droppedRequests: [[String: Any]] = []
        let (daemon, token) = try makeStubDaemon(speechInstance: "shell_test-instance") { request in
            if request.url?.path.hasSuffix("/dropped") == true {
                var body = request.httpBody ?? Data()
                if let stream = request.httpBodyStream {
                    stream.open()
                    defer { stream.close() }
                    var buf = [UInt8](repeating: 0, count: 1024)
                    while true {
                        let n = stream.read(&buf, maxLength: buf.count)
                        guard n > 0 else { break }
                        body.append(contentsOf: buf.prefix(n))
                    }
                }
                if let json = (try? JSONSerialization.jsonObject(with: body)) as? [String: Any] {
                    requestLock.withLock { droppedRequests.append(json) }
                }
            }
            return (200, [:], Data(#"{"ok":true,"accepted":true}"#.utf8))
        }
        defer {
            StubHTTPProtocol.lock.withLock { StubHTTPProtocol.handler = nil }
            try? FileManager.default.removeItem(at: token)
        }

        var openedCount = 0
        var logs: [(event: String, reason: String, revision: String?)] = []
        let listener = Listener(
            daemon: daemon,
            microphonePermission: { "granted" },
            player: player,
            holdPipeEnabled: true,
            assumeRecognizerReady: true,
            openInput: { _, held, delay, limit, conversation, start, drop, stop in
                openedCount += 1
                return try self.makeOfflineMicrophone(
                    held: held, delay: delay, limit: limit, conversation: conversation,
                    onSpeechStart: start, onSegmentDropped: drop, onStopped: stop
                )
            }
        )
        listener.logDictationEvent = { event, reason, revision, _, _, _ in
            logs.append((event, reason, revision))
        }

        let session = UUID().uuidString
        let grant1 = UUID().uuidString
        let grant2 = UUID().uuidString
        let grant3 = UUID().uuidString
        var revision: String?
        var formStream: String?

        // 1) Active direct hold that already heard speech is revoked by speaker -> ends partial hold,
        //    sets promotedHoldEnded, and reopens cleanly once the reply stops and grant2 arms
        //    (even though endDirectHold advanced latestPress past press1).
        try await listener.applyDirective(
            try decodeDirective(#"{"revision":"rev-1","capture":false,"inputDevice":"built-in","roster":[],"localHold":{"session":"\#(session)","grant":"\#(grant1)"}}"#),
            http: makeDirectiveResponse(),
            revision: &revision,
            formStream: &formStream
        )
        let press1 = hostTimeUs() - 10_000
        listener.handle(HoldEdge(action: .start, session: session, press: press1, release: nil))
        listener.current?.speechHeard.set()
        XCTAssertEqual(openedCount, 1)

        try await listener.applyDirective(
            try decodeDirective(#"{"revision":"rev-pause-1","capture":false,"inputDevice":"built-in","roster":[]}"#),
            http: makeDirectiveResponse(["x-voice-revoke-reason": "speaker"]),
            revision: &revision,
            formStream: &formStream
        )
        XCTAssertNil(listener.current)
        XCTAssertTrue(logs.contains { $0.event == "hold-ended" && $0.reason == "speech-to-play" && $0.revision == "\(grant1):\(press1)" },
            "active hold with speech must log hold-ended reason=speech-to-play: \(logs)")

        try await listener.applyDirective(
            try decodeDirective(#"{"revision":"rev-speak-1","capture":false,"inputDevice":"built-in","roster":[],"speak":{"id":"reply-s1","kind":"system","voiceId":"v","text":"Hello"}}"#),
            http: makeDirectiveResponse(["x-voice-revoke-reason": "speaker"]),
            revision: &revision,
            formStream: &formStream
        )
        try await listener.applyDirective(
            try decodeDirective(#"{"revision":"rev-stop-1","capture":false,"inputDevice":"built-in","roster":[],"speak":{"id":"reply-s1","stop":true}}"#),
            http: makeDirectiveResponse(["x-voice-revoke-reason": "speaker"]),
            revision: &revision,
            formStream: &formStream
        )
        let stopDeadline = ContinuousClock.now + .seconds(2)
        while listener.playing && ContinuousClock.now < stopDeadline {
            try await Task.sleep(for: .milliseconds(5))
        }
        try await listener.applyDirective(
            try decodeDirective(#"{"revision":"rev-arm-2","capture":false,"inputDevice":"built-in","roster":[],"localHold":{"session":"\#(session)","grant":"\#(grant2)"}}"#),
            http: makeDirectiveResponse(),
            revision: &revision,
            formStream: &formStream
        )
        XCTAssertEqual(openedCount, 2, "promoted hold that already heard speech must reopen under replacement grant")
        XCTAssertEqual(listener.current?.revision, "\(grant2):\(press1)")
        XCTAssertFalse(logs.contains { $0.reason == "stale-press" }, "reopened press must not be rejected as stale-press: \(logs)")
        listener.handle(HoldEdge(action: .release, session: session, press: press1, release: hostTimeUs()))
        XCTAssertNil(listener.current)

        // 2) Active direct hold that already heard speech is revoked by speaker, then key-up arrives
        //    BEFORE grant3 arms -> clears pending reopen without emitting a duplicate drop notice.
        let press2 = hostTimeUs()
        listener.handle(HoldEdge(action: .start, session: session, press: press2, release: nil))
        listener.current?.speechHeard.set()
        XCTAssertEqual(openedCount, 3)

        try await listener.applyDirective(
            try decodeDirective(#"{"revision":"rev-pause-2","capture":false,"inputDevice":"built-in","roster":[]}"#),
            http: makeDirectiveResponse(["x-voice-revoke-reason": "speaker"]),
            revision: &revision,
            formStream: &formStream
        )
        XCTAssertNil(listener.current)
        listener.handle(HoldEdge(action: .release, session: session, press: press2, release: hostTimeUs()))

        try await listener.applyDirective(
            try decodeDirective(#"{"revision":"rev-arm-3","capture":false,"inputDevice":"built-in","roster":[],"localHold":{"session":"\#(session)","grant":"\#(grant3)"}}"#),
            http: makeDirectiveResponse(),
            revision: &revision,
            formStream: &formStream
        )
        XCTAssertEqual(openedCount, 3, "early key-up before re-arming must prevent reopen")
        XCTAssertNil(listener.current)
        XCTAssertFalse(logs.contains { $0.event == "press-ignored" },
            "early key-up after hold-ended must not emit a duplicate press-ignored log: \(logs)")
        try await Task.sleep(for: .milliseconds(30))
        XCTAssertEqual(requestLock.withLock { droppedRequests.count }, 0,
            "early key-up after hold-ended must not post a duplicate /dropped notice")

        listener.close()
        await daemon.drainDictationReports()
        await daemon.drainSpeechFinishes()
    }

    @MainActor func testReportDictationNonRetryableSupersededRetryAndNoDuplicateAcrossDraining() async throws {
        let stateLock = NSLock()
        var sent: [(open: Int, seq: Int)] = []
        var statusForOpen1 = 400
        let diag = LockedDiagnostics()

        let (daemon, token) = try makeStubDaemon(
            dictationRetryDelays: [.seconds(5), .seconds(5)],
            logDiagnostic: { diag.append($0) }
        ) { request in
            guard request.url?.path.hasSuffix("/dictation") == true else {
                return (200, [:], Data(#"{"accepted":true}"#.utf8))
            }
            var body = request.httpBody ?? Data()
            if let stream = request.httpBodyStream {
                stream.open()
                defer { stream.close() }
                var buf = [UInt8](repeating: 0, count: 1024)
                while true {
                    let n = stream.read(&buf, maxLength: buf.count)
                    guard n > 0 else { break }
                    body.append(contentsOf: buf.prefix(n))
                }
            }
            let json = (try? JSONSerialization.jsonObject(with: body)) as? [String: Any] ?? [:]
            let openVal = json["open"] as? Int ?? -1
            let seqVal = json["seq"] as? Int ?? -1
            let status = stateLock.withLock { () -> Int in
                sent.append((open: openVal, seq: seqVal))
                return openVal > 0 ? statusForOpen1 : 200
            }
            return (status, [:], Data(#"{"accepted":true}"#.utf8))
        }
        defer {
            StubHTTPProtocol.lock.withLock { StubHTTPProtocol.handler = nil }
            try? FileManager.default.removeItem(at: token)
        }

        let listener = Listener(
            daemon: daemon,
            microphonePermission: { "granted" },
            holdPipeEnabled: true,
            assumeRecognizerReady: true,
            openInput: { _, held, delay, limit, conversation, start, drop, stop in
                try self.makeOfflineMicrophone(
                    held: held, delay: delay, limit: limit, conversation: conversation,
                    onSpeechStart: start, onSegmentDropped: drop, onStopped: stop
                )
            }
        )

        // 1) Non-retryable HTTP 400 fails immediately on attempt 1 without waiting on the 5 s backoff.
        let batch1 = Capture("g:1", daemon: daemon, direct: true, held: true)
        batch1.mic = try makeOfflineMicrophone(held: true, delay: 800, limit: .oneMinute, conversation: nil,
                                               onSpeechStart: { _ in }, onSegmentDropped: { _, _ in }, onStopped: { _ in })
        let nonRetryStart = ContinuousClock.now
        listener.current = batch1
        await daemon.drainDictationReports()
        XCTAssertLessThan(nonRetryStart.duration(to: ContinuousClock.now), .seconds(2),
            "HTTP 400 must break immediately without sleeping on retry backoff")
        XCTAssertEqual(stateLock.withLock { sent.count }, 1, "HTTP 400 must not retry")
        XCTAssertFalse(listener.reported.held, "failed non-retryable POST must leave reported.held false")
        XCTAssertEqual(diag.snapshot.count, 1)
        batch1.cancel()
        listener.current = nil
        await daemon.drainDictationReports()

        // 2) A newer seq cancels a superseded in-flight retry backoff immediately and delivers open=0.
        stateLock.withLock {
            sent.removeAll()
            statusForOpen1 = 503
        }
        diag.reset()
        let batch2 = Capture("g:2", daemon: daemon, direct: true, held: true)
        batch2.mic = try makeOfflineMicrophone(held: true, delay: 800, limit: .oneMinute, conversation: nil,
                                               onSpeechStart: { _ in }, onSegmentDropped: { _, _ in }, onStopped: { _ in })
        listener.current = batch2
        let firstAttemptDeadline = ContinuousClock.now + .seconds(2)
        while stateLock.withLock({ sent.isEmpty }) && ContinuousClock.now < firstAttemptDeadline {
            try await Task.sleep(for: .milliseconds(5))
        }
        XCTAssertEqual(stateLock.withLock { sent.map(\.open) }, [1], "first attempt for open=1 entered 5 s retry backoff")

        let supersedeStart = ContinuousClock.now
        batch2.cancel()
        listener.current = nil
        await daemon.drainDictationReports()
        XCTAssertLessThan(supersedeStart.duration(to: ContinuousClock.now), .seconds(2),
            "newer seq must cancel superseded 5 s backoff immediately")
        let supersededSent = stateLock.withLock { sent }
        XCTAssertEqual(supersededSent.map(\.open), [1, 0], "stale open=1 retry must not run after open=0 supersedes it")
        XCTAssertGreaterThan(supersededSent[1].seq, supersededSent[0].seq)
        XCTAssertFalse(listener.reported.held)
        XCTAssertTrue(diag.snapshot.isEmpty, "superseded retry must not log a failure diagnostic")

        // 3) Moving an active direct hold from `current` into `draining` (key-up via endDirectHold)
        //    emits only a single open=1 POST (no duplicate POST across the transition).
        stateLock.withLock {
            sent.removeAll()
            statusForOpen1 = 200
        }
        let session = UUID().uuidString
        let grant = UUID().uuidString
        var revision: String?
        var formStream: String?
        try await listener.applyDirective(
            try decodeDirective(#"{"revision":"rev-drain","capture":false,"inputDevice":"built-in","roster":[],"localHold":{"session":"\#(session)","grant":"\#(grant)"}}"#),
            http: makeDirectiveResponse(),
            revision: &revision,
            formStream: &formStream
        )
        let press = hostTimeUs() - 5_000
        listener.handle(HoldEdge(action: .start, session: session, press: press, release: nil))
        // Immediately release while open=1 POST is still in flight -> draining.append + current = nil.
        listener.handle(HoldEdge(action: .release, session: session, press: press, release: hostTimeUs()))
        await daemon.drainDictationReports()
        XCTAssertEqual(stateLock.withLock { sent.map(\.open) }, [1],
            "current-to-draining transition must not emit a duplicate open=1 dictation POST")
        XCTAssertTrue(listener.reported.held)

        listener.close()
        await daemon.drainDictationReports()
        await daemon.drainSpeechFinishes()
    }
}
