import AVFoundation
import XCTest
@testable import VoiceListener

/// With a wake word required, a misheard agent name is corrected after the word, and the word itself
/// is never rewritten (docs/voice.md, "Wake word").
final class WakeWordTests: XCTestCase {
    private func timed(_ text: String) -> [TimedWord] {
        text.split(whereSeparator: { $0.isWhitespace }).enumerated().map {
            TimedWord(text: String($1), startMs: Double($0) * 300, endMs: Double($0) * 300 + 250)
        }
    }

    private func corrected(_ original: String, _ name: String, in range: Range<Int>, roster: [String] = ["Quinn", "Release Captain"],
                           separator: String? = "bagel", wakeWord: String? = "Houston",
                           check: Recognizer.InboxRewriteCheck? = nil) async -> (text: String, words: [TimedWord]) {
        var text = original
        var words = timed(original)
        await Recognizer.applyAddressCorrection(name, in: range, roster: roster, separator: separator, wakeWord: wakeWord,
                                                checkInboxRewrite: check, text: &text, words: &words)
        XCTAssertEqual(words.map(\.text).joined(separator: " "), text.split(whereSeparator: { $0.isWhitespace }).joined(separator: " "), original)
        return (text, words)
    }

    func testCorrectsTheNameAfterTheWakeWordAtEachOfItsThreePositions() async {
        for (original, at, expected) in [
            ("Houston, Queen, check the build", 1, "Houston, Quinn, check the build"),
            ("Um, HOUSTON. Queen check the build", 2, "Um, HOUSTON. Quinn check the build"),
            ("um  okay, Houston,  Queen, check  the build", 3, "um  okay, Houston,  Quinn, check  the build"),
        ] {
            let result = await corrected(original, "Quinn", in: at..<at + 1)
            XCTAssertEqual(result.text, expected)
            XCTAssertEqual(result.words.map(\.startMs), timed(original).map(\.startMs))
            XCTAssertEqual(result.words.map(\.endMs), timed(original).map(\.endMs))
        }
        // The fourth word is past where the daemon looks for the wake word.
        let late = "we said to Houston, Queen, check it"
        let result = await corrected(late, "Quinn", in: 4..<5)
        XCTAssertEqual(result.text, late)
    }

    func testALongerNameAfterTheWakeWordKeepsTheTimingsAroundIt() async {
        let result = await corrected("Houston, relief capped in, check it", "Release Captain", in: 1..<4)
        XCTAssertEqual(result.text, "Houston, Release Captain, check it")
        XCTAssertEqual(result.words.map(\.text), ["Houston,", "Release", "Captain,", "check", "it"])
        XCTAssertEqual(result.words.map(\.startMs), [0, 300, 725, 1200, 1500])
    }

    func testNothingButTheWordAfterTheWakeWordIsTakenForAName() async {
        // Over the wake word itself, over the word and the name together, and past the name.
        for range in [0..<1, 0..<2, 2..<3] {
            let original = "Houston, Queen, check the build"
            let result = await corrected(original, "Dustin", in: range, roster: ["Dustin"])
            XCTAssertEqual(result.text, original, "\(range)")
        }
        // Without its exact spelling the daemon may still hear the word by its sound, so nothing is rewritten.
        for original in ["Hewston, Queen, check the build", "Queen, check the build"] {
            for at in 0..<2 {
                let result = await corrected(original, "Dustin", in: at..<at + 1, roster: ["Dustin"])
                XCTAssertEqual(result.text, original)
            }
        }
    }

    func testWithoutAWakeWordOnlyTheFirstWordIsCorrected() async {
        let first = await corrected("Queen, check the build", "Quinn", in: 0..<1, wakeWord: nil)
        XCTAssertEqual(first.text, "Quinn, check the build")
        let second = await corrected("Houston, Queen, check the build", "Quinn", in: 1..<2, wakeWord: nil)
        XCTAssertEqual(second.text, "Houston, Queen, check the build")
    }

    func testCommandsTheSeparatorAndExactNamesAfterTheWakeWordAreKept() async {
        for original in ["Houston, cancel", "Houston, “Cancel.”", "Houston, focus Steve", "Houston, switch to Steve",
                         "Houston, bagel Carol, check the build", "Houston, Quinn, check the build"] {
            let result = await corrected(original, "Quint", in: 1..<2, roster: ["Quint", "Quinn"])
            XCTAssertEqual(result.text, original)
            XCTAssertEqual(result.words.map(\.text), timed(original).map(\.text))
        }
    }

    func testTheInboxCheckSeesOnlyTheWordsAfterTheWakeWord() async {
        // The daemon drops the wake word before it looks for an Inbox command, so the check must too.
        var asked: [[String]] = []
        let refused = await corrected("Houston, inbox", "Quinn", in: 1..<2) { asked.append([$0, $1]); return false }
        XCTAssertEqual(refused.text, "Houston, inbox")
        XCTAssertEqual(asked, [["inbox", "Quinn"]])
    }

    func testACustomWordNeverReplacesTheWakeWord() async {
        for (original, range) in [("Houston, Quinn, open it", 0..<1), ("Quinn, ask Houston, please", 2..<3), ("Houston, open it", 0..<2)] {
            var text = original
            var words = timed(original)
            let proposal = Recognizer.WordReplacement(range: range, original: words[range].map(\.text).joined(separator: " "), word: "Hudson")
            await Recognizer.applyCustomWords([proposal], roster: [], separator: "bagel", wakeWord: "Houston", protecting: nil, text: &text, words: &words)
            XCTAssertEqual(text, original)
            await Recognizer.applyCustomWords([proposal], roster: [], separator: "bagel", protecting: nil, text: &text, words: &words)
            XCTAssertTrue(text.contains("Hudson"), "without a wake word the same proposal applies")
        }
        // A custom word may still write a misheard wake word the way it is spelled.
        var text = "Hugh stun, open it"
        var words = timed(text)
        await Recognizer.applyCustomWords([.init(range: 0..<2, original: "Hugh stun,", word: "Houston")], roster: [], separator: nil,
                                          wakeWord: "Houston", protecting: nil, text: &text, words: &words)
        XCTAssertEqual(text, "Houston, open it")
    }

    func testTheDirectiveCarriesAnOptionalWakeWord() throws {
        func directive(_ extra: String) throws -> Directive {
            try JSONDecoder().decode(Directive.self, from: Data(
                #"{"revision":"r","capture":true,"inputDevice":"built-in","roster":[]\#(extra)}"#.utf8))
        }
        XCTAssertNil(try directive("").wakeWord, "an older daemon sends none")
        XCTAssertEqual(try directive(#","wakeWord":"Houston""#).wakeWord, "Houston")
    }

    @MainActor func testAWakeWordEditReachesTheNextDecodeAndKeepsTheMicrophoneOpen() async throws {
        final class RecordingTranscriber: SegmentTranscriber, @unchecked Sendable {
            var wakeWords: [String?] = []
            func transcribe(_ segment: Segment, boosting: Never?, separator: String?, wakeWord: String?, deferInboxRewrite: Bool) async throws -> Utterance? {
                wakeWords.append(wakeWord)
                return nil
            }
        }
        let token = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        try Data("test".utf8).write(to: token)
        defer { try? FileManager.default.removeItem(at: token) }
        let daemon = Daemon(environment: ["MISSION_VOICE_DAEMON_URL": "http://127.0.0.1", "MISSION_VOICE_TOKEN_FILE": token.path,
                                          "MISSION_VOICE_MODEL_DIR": token.deletingLastPathComponent().path])
        let format = try XCTUnwrap(AVAudioFormat(standardFormatWithSampleRate: 16_000, channels: 1))
        let engine = TapFixtureEngine()
        try engine.enableManualRenderingMode(.offline, format: format, maximumFrameCount: 1024)
        XCTAssertTrue(engine.inputNode.setManualRenderingInputPCMFormat(format) { _ in nil })
        engine.connect(engine.inputNode, to: engine.mainMixerNode, format: format)
        let mic = try Microphone(selection: "system-default", endOfSpeechMs: 500, devices: [], engine: engine)
        defer { mic.stop() }
        let capture = Capture("capture-1", daemon: daemon)
        capture.mic = mic
        let recognizer = RecordingTranscriber()
        let segment = Segment(samples: [Float](repeating: 0, count: 160), startNs: 0, capturedAt: 0, firstVoicedSample: 0)
        // Turned on, changed, then turned off, all in one open capture.
        for wakeWord in ["Houston", "Pineapple", nil] {
            XCTAssertTrue(capture.applyLiveEdit(captureRevision: "capture-1", held: false, endOfSpeechMs: 800, separator: "bagel",
                                                wakeWord: wakeWord, firstPreviewVoicedMs: nil))
            _ = try await capture.transcribe(segment, using: recognizer, boosting: nil)
        }
        XCTAssertEqual(recognizer.wakeWords, ["Houston", "Pineapple", nil])
        XCTAssertTrue(mic.isRunning && capture.mic === mic, "a live edit keeps the same open input")
        XCTAssertFalse(capture.applyLiveEdit(captureRevision: "capture-1", held: true, endOfSpeechMs: 800, separator: nil,
                                             wakeWord: "Houston", firstPreviewVoicedMs: nil))
        XCTAssertNil(capture.wakeWord)
    }

    /// Opt-in measurement: each synthesized clip is decoded without and with the wake word in the directive.
    /// Without it a name after the word stays as heard; with it the name is corrected and nothing else changes.
    func testCorrectsNamesAfterTheWakeWordInSynthesizedSpeech() async throws {
        let env = ProcessInfo.processInfo.environment
        guard let models = env["MISSION_VOICE_MODEL_DIR"], env["MISSION_WAKE_WORD_SPEECH"] == "1" else {
            throw XCTSkip("Supply the downloaded model revision and MISSION_WAKE_WORD_SPEECH=1.")
        }
        let directory = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(at: directory) }
        let recognizer = try await Recognizer(directory: URL(fileURLWithPath: models))
        let names = ["Steve", "Carol", "Quinn", "Luna", "Rowan", "Atlas", "Nova", "Sage"]
        let boosting = try await recognizer.prime(names)
        XCTAssertNotNil(boosting)
        var clips = 0, before = 0, after = 0
        for voice in ["Samantha", "Daniel", "Karen", "Moira", "Rishi"] {
            for name in names {
                let url = directory.appendingPathComponent("\(voice)-\(name).wav")
                let say = try Process.run(URL(fileURLWithPath: "/usr/bin/say"), arguments: ["-v", voice, "-o", url.path, "--file-format=WAVE",
                    "--data-format=LEF32@16000", "Houston, \(name), check the build."])
                say.waitUntilExit()
                let file = try AVAudioFile(forReading: url)
                let buffer = try XCTUnwrap(AVAudioPCMBuffer(pcmFormat: file.processingFormat, frameCapacity: AVAudioFrameCount(file.length)))
                try file.read(into: buffer)
                let segment = Segment(samples: Array(UnsafeBufferPointer(start: buffer.floatChannelData![0], count: Int(buffer.frameLength))),
                                      startNs: 1_000_000_000, capturedAt: 1000, firstVoicedSample: 0)
                func heard(_ boosting: Recognizer.Boosting?, _ wakeWord: String?) async throws -> [String] {
                    let utterance = try await recognizer.transcribe(segment, boosting: boosting, separator: "bagel", wakeWord: wakeWord)
                    return try XCTUnwrap(utterance).words.map { $0.text.trimmingCharacters(in: .punctuationCharacters) }
                }
                let plain = try await heard(nil, nil)
                let without = try await heard(boosting, nil)
                let with = try await heard(boosting, "Houston")
                clips += 1
                let named = { (words: [String]) in words.count > 1 && words[0] == "Houston" && words[1] == name }
                if named(without) { before += 1 }
                if named(with) { after += 1 }
                if with != without { print("\(voice): \(without.joined(separator: " ")) -> \(with.joined(separator: " "))") }
                else if !named(with) { print("\(voice): \(with.joined(separator: " ")) (\(name)) not corrected") }
                // The word itself is never rewritten, and a correction writes only the name that was said.
                XCTAssertEqual(with.first, plain.first)
                if with != without { XCTAssertTrue(named(with), with.joined(separator: " ")) }
            }
        }
        print("Names after the wake word: \(before) of \(clips) as spoken without the correction, \(after) with it")
        XCTAssertGreaterThan(after, before)
    }
}
