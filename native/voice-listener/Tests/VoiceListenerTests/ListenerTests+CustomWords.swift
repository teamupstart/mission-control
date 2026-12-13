import AVFoundation
import FluidAudio
import XCTest
@testable import VoiceListener

/// Custom words: the directive's vocabulary, the boost thresholds, whole-phrase windows and the
/// guarded replacement the rescorer's proposals go through.
extension ListenerTests {
    private func timed(_ text: String) -> [TimedWord] {
        text.split(separator: " ").enumerated().map {
            TimedWord(text: String($1), startMs: Double($0) * 400, endMs: Double($0) * 400 + 300)
        }
    }

    func testCustomWordGuardsAreCancelAndTheFocusVerbs() {
        XCTAssertEqual(Recognizer.guardWords, ["cancel", "focus", "switch", "swap"])
    }

    func testCustomWordBoostMapsToDictationSafeThresholds() {
        let normal = Recognizer.thresholds(for: "normal")
        XCTAssertEqual(normal.cbw, 0)
        XCTAssertEqual(normal.minSimilarity, 0.7)
        let gentle = Recognizer.thresholds(for: "gentle"), strong = Recognizer.thresholds(for: "strong")
        // Gentle asks for more acoustic evidence and a closer spelling than Normal, Strong for less,
        // and even Strong stays well below FluidAudio's recall-first default bias of 4.5.
        XCTAssertLessThan(try XCTUnwrap(gentle.cbw), 0)
        XCTAssertGreaterThan(try XCTUnwrap(gentle.minSimilarity), 0.7)
        XCTAssertLessThanOrEqual(try XCTUnwrap(strong.cbw), 1)
        XCTAssertLessThan(try XCTUnwrap(strong.minSimilarity), 0.7)
        XCTAssertEqual(Recognizer.thresholds(for: "unknown"), normal)
    }

    func testDirectiveCarriesTheVocabularyAndHelloSaysItIsRescored() throws {
        let base = #"{"revision":"r","capture":true,"inputDevice":"system-default","roster":[]"#
        XCTAssertNil(try JSONDecoder().decode(Directive.self, from: Data((base + "}").utf8)).vocabulary)
        let directive = try JSONDecoder().decode(Directive.self, from: Data((base +
            #","vocabulary":[{"word":"kubectl","heardAs":["cube control"],"boost":"strong"}]}"#).utf8))
        XCTAssertEqual(directive.vocabulary, [VocabularyWord(word: "kubectl", heardAs: ["cube control"], boost: "strong")])
        let hello = try JSONSerialization.jsonObject(with: JSONEncoder().encode(
            Hello(modelLoaded: true, primingAvailable: true, microphone: "granted"))) as? [String: Any]
        XCTAssertEqual(hello?["boostsVocabulary"] as? Bool, true)
    }

    func testRescoreWindowsCoverALongPhraseWordAligned() {
        // Forty seconds of two-token words, one per second.
        var tokens: [TokenTiming] = []
        for second in 0..<40 {
            let start = Double(second)
            tokens.append(TokenTiming(token: "▁wo", tokenId: 1, startTime: start, endTime: start + 0.3, confidence: 1))
            tokens.append(TokenTiming(token: "rd", tokenId: 2, startTime: start + 0.3, endTime: start + 0.6, confidence: 1))
        }
        let windows = Recognizer.rescoreWindows(tokens)
        XCTAssertGreaterThan(windows.count, 2)
        XCTAssertEqual(windows.first?.lowerBound, 0)
        XCTAssertEqual(windows.last?.upperBound, tokens.count)
        for (window, next) in zip(windows, windows.dropFirst()) { XCTAssertEqual(window.upperBound, next.lowerBound) }
        for window in windows {
            XCTAssertTrue(tokens[window.lowerBound].token.hasPrefix("▁"))
            XCTAssertLessThanOrEqual(tokens[window.upperBound - 1].endTime - tokens[window.lowerBound].startTime,
                                     ASRConstants.maxDurationSeconds)
        }
        XCTAssertEqual(Recognizer.rescoreWindows([]), [])

        // A word longer than the window stands alone, and the words after it start a window of their own.
        var long = [TokenTiming(token: "▁lo", tokenId: 1, startTime: 0, endTime: 0.5, confidence: 1)]
        for piece in 1...20 {
            let start = Double(piece)
            long.append(TokenTiming(token: "ng", tokenId: 2, startTime: start, endTime: start + 0.5, confidence: 1))
        }
        long.append(TokenTiming(token: "▁after", tokenId: 3, startTime: 21, endTime: 21.5, confidence: 1))
        long.append(TokenTiming(token: "▁that", tokenId: 4, startTime: 22, endTime: 22.5, confidence: 1))
        XCTAssertEqual(Recognizer.rescoreWindows(long), [0..<21, 21..<23])
    }

    func testCustomWordReplacesAHeardSpanAnywhereInThePhrase() async {
        var text = "Please run cube control, then check."
        var words = timed(text)
        await Recognizer.applyCustomWords([.init(range: 2..<4, original: "cube control", word: "kubectl")], roster: [],
                                    separator: nil, protecting: nil, text: &text, words: &words)
        XCTAssertEqual(text, "Please run kubectl, then check.")
        XCTAssertEqual(words.map(\.text), ["Please", "run", "kubectl,", "then", "check."])
        // The merged word keeps the heard span's first start and last end.
        XCTAssertEqual(words[2].startMs, 800)
        XCTAssertEqual(words[2].endMs, 1500)

        // A word with a capital is written as spelled wherever it is heard; an all-lowercase one
        // takes a capital only where the heard word had one, as the daemon's replacement does it.
        text = "My sequel is down"
        words = timed(text)
        await Recognizer.applyCustomWords([.init(range: 0..<2, original: "my sequel", word: "MySQL")], roster: [],
                                    separator: nil, protecting: nil, text: &text, words: &words)
        XCTAssertEqual(text, "MySQL is down")
        text = "restart my sequel"
        words = timed(text)
        await Recognizer.applyCustomWords([.init(range: 1..<3, original: "my sequel", word: "MySQL")], roster: [],
                                    separator: nil, protecting: nil, text: &text, words: &words)
        XCTAssertEqual(text, "restart MySQL")
        text = "Cube control get pods"
        words = timed(text)
        await Recognizer.applyCustomWords([.init(range: 0..<2, original: "cube control", word: "kubectl")], roster: [],
                                    separator: nil, protecting: nil, text: &text, words: &words)
        XCTAssertEqual(text, "Kubectl get pods")

        // A two-word custom word splits the heard word's time evenly.
        text = "ask seastar now"
        words = timed(text)
        await Recognizer.applyCustomWords([.init(range: 1..<2, original: "seastar", word: "Sea Star")], roster: [],
                                    separator: nil, protecting: nil, text: &text, words: &words)
        XCTAssertEqual(text, "ask Sea Star now")
        XCTAssertEqual(words[1].startMs, 400)
        XCTAssertEqual(words[2].endMs, 700)
    }

    func testCustomWordNeverRewritesInboxWithinAProposedSpan() async {
        var text = "Um, INBOX!"
        var words = timed(text)
        await Recognizer.applyCustomWords([.init(range: 0..<2, original: "um inbox", word: "Index")],
                                    roster: [], separator: nil, protecting: nil, text: &text, words: &words)
        XCTAssertEqual(text, "Um, INBOX!")
        XCTAssertEqual(words.map(\.text), ["Um,", "INBOX!"])
    }

    func testCustomWordsApplyInboxFormsInOrdinaryAddresses() async {
        let cases: [(text: String, heard: String, replacement: String, range: Range<Int>, expected: String)] = [
            ("Inbox, check the build", "inbox", "Atlas", 0..<1, "Atlas, check the build"),
            ("Inbox Moniter, check the build", "inbox moniter", "Inbox Monitor", 0..<2, "Inbox Monitor, check the build"),
            ("Check the Index", "index", "Inbox", 2..<3, "Check the Inbox"),
        ]
        for item in cases {
            var text = item.text
            var words = timed(text)
            await Recognizer.applyCustomWords([.init(range: item.range, original: item.heard, word: item.replacement)],
                                        roster: [], separator: nil, protecting: nil, text: &text, words: &words)
            XCTAssertEqual(text, item.expected)
            XCTAssertEqual(words.map(\.text), item.expected.split(separator: " ").map(String.init))
        }
    }

    func testCustomWordNeverChangesInboxCommandByReplacingOnlyItsPrefix() async {
        let cases: [(original: String, heard: String, replacement: String, expected: String)] = [
            ("Buzz inbox", "buzz", "Bzz", "Buzz inbox"),
            ("Bzz inbox", "bzz", "Buzz", "Bzz inbox"),
            ("Buzz inbox is noisy", "buzz", "Bzz", "Bzz inbox is noisy"),
        ]
        for item in cases {
            var text = item.original
            var words = timed(text)
            await Recognizer.applyCustomWords([.init(range: 0..<1, original: item.heard, word: item.replacement)],
                                        roster: [], separator: nil, protecting: nil, text: &text, words: &words)
            XCTAssertEqual(text, item.expected)
            XCTAssertEqual(words.map(\.text), item.expected.split(separator: " ").map(String.init))
        }
    }

    func testCustomWordUsesTheDaemonInboxRewriteDecision() async {
        for accepted in [false, true] {
            var text = "Um, Buzz inbox"
            var words = timed(text)
            var checked = false
            await Recognizer.applyCustomWords([.init(range: 1..<2, original: "buzz", word: "Bzz")],
                                              roster: ["Bzz"], separator: nil, protecting: nil,
                                              checkInboxRewrite: { original, corrected in
                                                  checked = true
                                                  XCTAssertEqual(original, "Um, Buzz inbox")
                                                  XCTAssertEqual(corrected, "Um, Bzz inbox")
                                                  return accepted
                                              }, text: &text, words: &words)
            XCTAssertTrue(checked)
            XCTAssertEqual(text, accepted ? "Um, Bzz inbox" : "Um, Buzz inbox")
            XCTAssertEqual(words.map(\.text), ["Um,", accepted ? "Bzz" : "Buzz", "inbox"])
        }
    }

    func testMalformedInboxRewriteAcknowledgementPreservesTranscriptAndTimings() async throws {
        final class MalformedAcknowledgementProtocol: URLProtocol {
            override class func canInit(with request: URLRequest) -> Bool { true }
            override class func canonicalRequest(for request: URLRequest) -> URLRequest { request }
            override func startLoading() {
                XCTAssertEqual(request.url?.path, "/voice/listener/inbox-rewrite")
                XCTAssertEqual(request.httpMethod, "POST")
                let response = HTTPURLResponse(url: request.url!, statusCode: 200, httpVersion: nil,
                                               headerFields: ["Content-Type": "application/json"])!
                client?.urlProtocol(self, didReceive: response, cacheStoragePolicy: .notAllowed)
                client?.urlProtocol(self, didLoad: Data(#"{"accepted":"true"}"#.utf8))
                client?.urlProtocolDidFinishLoading(self)
            }
            override func stopLoading() {}
        }
        let token = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        try Data("test".utf8).write(to: token)
        defer { try? FileManager.default.removeItem(at: token) }
        let configuration = URLSessionConfiguration.ephemeral
        configuration.protocolClasses = [MalformedAcknowledgementProtocol.self]
        let daemon = Daemon(environment: ["MISSION_VOICE_DAEMON_URL": "http://127.0.0.1",
                                          "MISSION_VOICE_TOKEN_FILE": token.path, "MISSION_VOICE_MODEL_DIR": token.deletingLastPathComponent().path],
                            configuration: configuration)

        let heard = "Um, INBOX!"
        let heardWords = timed(heard)
        var text = heard
        var words = heardWords
        var allowed: Bool?
        await Recognizer.applyCustomWords([.init(range: 0..<2, original: "um inbox", word: "Index")],
                                          roster: [], separator: nil, protecting: nil,
                                          checkInboxRewrite: { original, corrected in
                                              let decision = await daemon.permitsInboxRewrite(original: original, corrected: corrected)
                                              allowed = decision
                                              return decision
                                          }, text: &text, words: &words)

        XCTAssertEqual(allowed, false)
        XCTAssertEqual(text, heard)
        XCTAssertEqual(words.map(\.text), heardWords.map(\.text))
        XCTAssertEqual(words.map(\.startMs), heardWords.map(\.startMs))
        XCTAssertEqual(words.map(\.endMs), heardWords.map(\.endMs))
    }

    func testCustomWordNeverRewritesControlsNamesOrTheAddress() async {
        let cases: [(text: String, proposal: Recognizer.WordReplacement, roster: [String], separator: String?, protected: Range<Int>?)] = [
            ("Cancel.", .init(range: 0..<1, original: "cancel", word: "Kansas"), [], nil, nil),
            ("focus Steve", .init(range: 0..<1, original: "focus", word: "Fokus"), [], nil, nil),
            ("switch to Steve", .init(range: 0..<1, original: "switch", word: "Swytch"), [], nil, nil),
            ("Steve check the build", .init(range: 0..<1, original: "steve", word: "Stevia"), ["Steve"], nil, nil),
            ("bagel send it", .init(range: 0..<1, original: "bagel", word: "Bagle"), [], "bagel", nil),
            ("Will check it", .init(range: 0..<1, original: "will", word: "Wil"), [], nil, 0..<1),
            // A proposal whose words are not the ones at its range is never applied.
            ("deploy it now", .init(range: 1..<2, original: "deploy", word: "Deplois"), [], nil, nil),
            // Nor one that only changes case.
            ("deploy kubernetes", .init(range: 1..<2, original: "kubernetes", word: "Kubernetes"), [], nil, nil),
        ]
        for item in cases {
            var text = item.text
            var words = timed(text)
            let before = words.map(\.text)
            await Recognizer.applyCustomWords([item.proposal], roster: item.roster, separator: item.separator,
                                        protecting: item.protected, text: &text, words: &words)
            XCTAssertEqual(text, item.text, item.text)
            XCTAssertEqual(words.map(\.text), before, item.text)
        }
        // Overlapping proposals: the first, from the strongest boost, is kept.
        var text = "run cube control"
        var words = timed(text)
        await Recognizer.applyCustomWords([.init(range: 1..<3, original: "cube control", word: "kubectl"),
                                     .init(range: 2..<3, original: "control", word: "Kontrol")], roster: [], separator: nil,
                                    protecting: nil, text: &text, words: &words)
        XCTAssertEqual(text, "run kubectl")
    }

    /// Opt-in measurement on real speech: every clip is decoded plainly and with the custom words
    /// primed at each boost, and the changed words are counted. A clip whose text names no custom
    /// word must come out unchanged (`falseReplacements`); one that does should gain it and change
    /// nothing else (`otherChanges`). Writes the counts as JSON.
    func testCustomWordFalseReplacementsOnRecordedSpeech() async throws {
        let env = ProcessInfo.processInfo.environment
        guard let models = env["MISSION_VOICE_MODEL_DIR"], let corpus = env["MISSION_CUSTOM_WORDS_CORPUS"] else {
            throw XCTSkip("Supply the downloaded model revision and a custom-words corpus directory.")
        }
        struct Clip: Decodable { let id: String; let text: String; let word: String? }
        struct Entry: Decodable { let word: String; let heardAs: [String] }
        struct Corpus: Decodable { let words: [Entry]; let clips: [Clip] }
        let root = URL(fileURLWithPath: corpus)
        let spec = try JSONDecoder().decode(Corpus.self, from: Data(contentsOf: root.appending(path: "corpus.json")))
        let recognizer = try await Recognizer(directory: URL(fileURLWithPath: models))
        func bare(_ text: String) -> [String] { text.lowercased().split(whereSeparator: { !$0.isLetter && !$0.isNumber }).map(String.init) }
        /// Whether every word the boosted decode changed lies inside one written `target`: the
        /// words before and after the changed span must match the plain decode.
        func onlyWrote(_ target: [String], plain: [String], boosted: [String]) -> Bool {
            if plain == boosted { return true }
            var head = 0
            while head < min(plain.count, boosted.count), plain[head] == boosted[head] { head += 1 }
            var tail = 0
            while tail < min(plain.count, boosted.count) - head, plain[plain.count - 1 - tail] == boosted[boosted.count - 1 - tail] { tail += 1 }
            guard boosted.count >= target.count else { return false }
            return (0...(boosted.count - target.count)).contains { at in
                Array(boosted[at..<(at + target.count)]) == target && at <= head && at + target.count >= boosted.count - tail
            }
        }
        var report: [String: Any] = ["clips": spec.clips.count, "words": spec.words.count]
        var rows: [[String: Any]] = []
        for boost in Recognizer.boostLevels {
            let vocabulary = spec.words.map { VocabularyWord(word: $0.word, heardAs: $0.heardAs, boost: boost) }
            let primed = try await recognizer.prime([], words: vocabulary)
            var falseReplacements = 0, otherChanges = 0, hits = 0, misses = 0, plainHits = 0
            for clip in spec.clips {
                let file = try AVAudioFile(forReading: root.appending(path: clip.id + ".wav"))
                let buffer = try XCTUnwrap(AVAudioPCMBuffer(pcmFormat: file.processingFormat, frameCapacity: AVAudioFrameCount(file.length)))
                try file.read(into: buffer)
                let samples = Array(UnsafeBufferPointer(start: buffer.floatChannelData![0], count: Int(buffer.frameLength)))
                let segment = Segment(samples: samples, startNs: 1_000_000_000, capturedAt: 1000, firstVoicedSample: 0)
                let plain = try await recognizer.transcribe(segment, boosting: nil)?.text ?? ""
                let boosted = try await recognizer.transcribe(segment, boosting: primed)?.text ?? ""
                let changed = bare(plain) != bare(boosted)
                if let word = clip.word {
                    let target = bare(word)
                    let contains = { (text: String) in
                        let heard = bare(text)
                        return heard.indices.contains { heard[$0...].starts(with: target) }
                    }
                    if contains(plain) { plainHits += 1 }
                    if contains(boosted) { hits += 1 } else { misses += 1 }
                    // Changing anything besides writing the custom word is still a false replacement.
                    if changed && !onlyWrote(target, plain: bare(plain), boosted: bare(boosted)) { otherChanges += 1 }
                } else if changed {
                    falseReplacements += 1
                }
                rows.append(["boost": boost, "id": clip.id, "plain": plain, "boosted": boosted])
            }
            report[boost] = ["falseReplacements": falseReplacements, "otherChanges": otherChanges, "hits": hits, "misses": misses,
                             "plainHits": plainHits]
        }
        report["rows"] = rows
        if let out = env["MISSION_CUSTOM_WORDS_REPORT"] {
            try JSONSerialization.data(withJSONObject: report, options: [.prettyPrinted, .sortedKeys])
                .write(to: URL(fileURLWithPath: out))
        }
    }
}
