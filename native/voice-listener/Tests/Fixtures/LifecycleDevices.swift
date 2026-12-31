// Compiled alongside the production Listener.swift for the subprocess lifecycle
// tests. The parent drives its real long poll and receives its real HTTP posts.
import Foundation

#if FIXTURE_SPEECH_OUTPUT
// The subprocess drives the real Playback coordinator. Its output device starts
// immediately and stays playing until the daemon sends a stop directive.
extension Listener {
    @MainActor final class FixtureSpeechPlayer: SpeechPlayer {
        private var ended: ((String) -> Void)?
        private var finishTask: Task<Void, Never>?

        func play(_ content: SpeechContent, started: @escaping () -> Void, ended: @escaping (String) -> Void) throws {
            finishTask?.cancel()
            self.ended = ended
            started()
            if let ms = ProcessInfo.processInfo.environment["VOICE_FIXTURE_PLAYBACK_MS"].flatMap(Int.init), ms > 0 {
                finishTask = Task { @MainActor [weak self] in
                    try? await Task.sleep(for: .milliseconds(ms))
                    guard !Task.isCancelled, let finish = self?.ended else { return }
                    self?.ended = nil
                    finish("finished")
                }
            }
        }

        func stop() {
            finishTask?.cancel()
            finishTask = nil
            let finish = ended
            ended = nil
            finish?("stopped")
        }
    }
    typealias MacSpeechPlayer = FixtureSpeechPlayer
}
#endif

private func observe(_ event: String) {
    FileHandle.standardOutput.write(Data((event + "\n").utf8))
}

func permission() -> String {
    let env = ProcessInfo.processInfo.environment
    guard let path = env["VOICE_FIXTURE_PERMISSION_FILE"] else { return env["VOICE_FIXTURE_PERMISSION"] ?? "granted" }
    let status = (try? String(contentsOfFile: path, encoding: .utf8)) ?? "denied"
    observe("read permission " + status)
    return status
}

func hostTimeUs() -> Int64 {
    if let fixed = ProcessInfo.processInfo.environment["VOICE_FIXTURE_HOST_US"].flatMap(Int64.init) {
        observe("read start clock")
        return fixed
    }
    return Int64(clock_gettime_nsec_np(CLOCK_UPTIME_RAW) / 1000)
}

struct Device: Encodable {
    static func inputs() -> [Device] { [] }
}

final class Segment {
    let label: String
    let endedAt: Int64
    let endedAtHostUs: Int64
    let startedAtHostUs: Int64
    let speechStartHostUs: Int64
    /// The lifecycle fixture's phrases count as fully voiced: the first-preview hold never holds them.
    let voicedSamples = Int.max
    private let words: [(text: String, endMs: Int64)]
    init(_ label: String, endedAt: Int64 = 1, endedAtHostUs: Int64? = nil, startedAtHostUs: Int64 = 125, onset: Int64 = 625,
         words: [(text: String, endMs: Int64)] = []) {
        self.label = label
        self.endedAt = endedAt
        self.endedAtHostUs = endedAtHostUs ?? endedAt * 1000
        self.startedAtHostUs = startedAtHostUs
        self.words = words
        speechStartHostUs = onset
    }
    func through(_ release: Int64) -> Segment? {
        guard endedAt > release else { return self }
        if words.isEmpty {
            return Segment(label + "-clipped", endedAt: release, startedAtHostUs: startedAtHostUs, onset: speechStartHostUs)
        }
        let kept = words.filter { $0.endMs <= release }
        guard !kept.isEmpty else { return nil }
        return Segment(kept.map(\.text).joined(separator: " "), endedAt: release, startedAtHostUs: startedAtHostUs,
                       onset: speechStartHostUs, words: kept)
    }
    deinit { observe("released " + label) }
}

@MainActor final class Microphone {
    private let selection: String
    private let held: Bool
    private let onSpeechStart: (Int64) -> Void
    private var formFrames: Task<Void, Never>?

    func installFormFeed(_ feed: FormAudioFeed?) {
        if selection == "form-drain-hold" {
            guard let feed, heldPhrases.isEmpty else { return }
            let phrase = Segment("completed hold")
            heldPhrases = [phrase]
            onSpeechStart(phrase.speechStartHostUs)
            let onset = phrase.speechStartHostUs
            feed.frame(from: onset, through: onset + 20_000, voiceUs: onset, newOnsetUs: onset)
            return
        }
        guard selection == "form-review" else { return }
        formFrames?.cancel()
        guard let feed, let directory = ProcessInfo.processInfo.environment["MISSION_VOICE_MODEL_DIR"] else { return }
        let controls = URL(fileURLWithPath: directory)
        formFrames = Task { [weak self] in
            // Every frame ends between millisecond boundaries, as real microphone frames can.
            var start = hostTimeUs() / 1000 * 1000 + 137
            var onset = start + 1000
            var firstFrame = true
            var firstFinished = false
            var second = false
            while !Task.isCancelled, let self {
                let end = start + 20_000
                try? await Task.sleep(for: .microseconds(max(0, end - hostTimeUs())))
                guard !Task.isCancelled else { return }
                if firstFinished && !second {
                    if !FileManager.default.fileExists(atPath: controls.appending(path: "resume-form-review").path) {
                        feed.frame(from: start, through: end, voiceUs: nil, newOnsetUs: nil)
                        start = end
                        continue
                    }
                    second = true
                    firstFrame = true
                    onset = start + 1000
                }
                let endedAt = (end + 999) / 1000
                let suffix = second ? "-second" : ""
                if FileManager.default.fileExists(atPath: controls.appending(path: "finish-form-review" + suffix).path) {
                    self.preview = nil
                    feed.endPhrase()
                    feed.frame(from: start, through: end, voiceUs: nil, newOnsetUs: nil)
                    let fails = !second && FileManager.default.fileExists(atPath: controls.appending(path: "fail-form-review-final").path)
                    self.source.yield(Segment(fails ? "undecodable" : "Steve ordinary final", endedAt: endedAt,
                                              endedAtHostUs: end, onset: onset))
                    if second { return }
                    firstFinished = true
                } else if (second || self.held) && FileManager.default.fileExists(atPath: controls.appending(path: "pause-form-review").path) {
                    self.preview = nil
                    feed.frame(from: start, through: end, voiceUs: nil, newOnsetUs: nil)
                } else {
                    if firstFrame { self.onSpeechStart(onset) }
                    feed.frame(from: start, through: end, voiceUs: firstFrame ? onset : start, newOnsetUs: firstFrame ? onset : nil)
                    firstFrame = false
                    let corrected = FileManager.default.fileExists(atPath: controls.appending(path: "correct-form-review").path)
                    let stalled = !second && FileManager.default.fileExists(atPath: controls.appending(path: "stall-form-review").path)
                    let text = corrected ? "Steve corrected draft" : "Steve first draft"
                    self.preview = Segment(stalled ? "Steve stalled draft" : text, endedAt: endedAt, endedAtHostUs: end,
                                           startedAtHostUs: onset, onset: onset)
                    if self.held {
                        self.finalPhrase = Segment("Steve ordinary final", endedAt: endedAt, endedAtHostUs: end,
                                                   startedAtHostUs: onset, onset: onset)
                    }
                }
                start = end
            }
        }
    }
    static var openings = 0
    private static weak var exclusiveOwner: Microphone?
    private let exclusive: Bool
    let opening: Int
    private let openedAtUs = clock_gettime_nsec_np(CLOCK_UPTIME_RAW) / 1000
    let segments: AsyncStream<Segment>
    private(set) var preview: Segment?
    private(set) var isRunning = true
    private var disruption: DispatchSourceSignal?
    private var heldPhrases: [Segment] = []
    private var finalPhrase: Segment?
    /// Like the real microphone, a hold that lost speech delivers none of it at release.
    private var heldLost = false
    /// A hold whose microphone never detected speech: no onset and no phrase at release.
    private var nothingHeard = false
    private let source: AsyncStream<Segment>.Continuation

    static func qualifiedRoute() -> ConversationCapability? { nil }
    func pauseForPlayback(pending: () -> Bool) -> ConversationPause { .paused(nil) }
    func restoreOpening(_ opening: ConversationLeadIn) {}
    var lastVoiceUs: Int64? { nil }
    func playback(_ samples: [Float], startedUs: Int64) {}
    func stopped(at time: Int64) {}
    func complete(lastVoiceUs: Int64) {}
    init(selection: String, held: Bool, endOfSpeechMs: Int, limit: CaptureLimit, conversation: ConversationDirective?, onSpeechStart: @escaping (Int64) -> Void,
         onSegmentDropped: @escaping SegmentDropped, onStopped: @escaping @MainActor (Microphone) -> Void) throws {
        self.selection = selection
        self.held = held
        self.onSpeechStart = onSpeechStart
        exclusive = selection == "exclusive" || selection == "direct-exclusive"
        if exclusive, Self.exclusiveOwner?.isRunning == true {
            observe("overlapping microphones")
            throw CaptureError.device
        }
        Self.openings += 1
        opening = Self.openings
        if selection == "fail-first-open" && opening == 1 {
            observe("input open failed")
            throw CaptureError.device
        }
        if selection == "unplugged" && opening > 1 { throw CaptureError.device }
        (segments, source) = AsyncStream.makeStream()
        if exclusive { Self.exclusiveOwner = self }
        observe("silence interval \(endOfSpeechMs) ms")
        observe("capture limit \(limit.seconds) s")
        observe("opened \(opening)")
        if ["reconfigured", "unplugged"].contains(selection) && opening == 1 {
            signal(SIGUSR1, SIG_IGN)
            let source = DispatchSource.makeSignalSource(signal: SIGUSR1, queue: .main)
            source.setEventHandler { [weak self] in
                guard let self else { return }
                self.isRunning = false
                onStopped(self)
            }
            disruption = source
            source.resume()
        }
        if selection == "form-review" {
            // The form directive starts classified frames for this tap.
        } else if held {
            if selection == "key-up-cutoff" {
                let words: [(text: String, endMs: Int64)] = [("keep", 900), ("this", 1000), ("tail", 1001)]
                finalPhrase = Segment(words.map(\.text).joined(separator: " "), endedAt: 1001, words: words)
            } else if selection == "blocked-decoder" || (selection == "direct-exclusive" && opening == 1) {
                heldPhrases = [Segment("queued hold")]
            } else if selection == "held-capture-limit" {
                // A first phrase, then a later phrase of the same hold runs past the capture limit.
                heldPhrases = [Segment("first phrase")]
                onSpeechStart(625)
                heldLost = true
                onSegmentDropped(625, .captureLimit)
            } else if selection == "undecodable-hold" {
                // A hold that heard speech whose phrase the recognizer cannot decode.
                finalPhrase = Segment("undecodable")
                onSpeechStart(625)
            } else if selection == "mixed-hold" {
                heldPhrases = [Segment("first phrase"), Segment("undecodable", endedAt: 400, startedAtHostUs: 300_000)]
                finalPhrase = Segment("final phrase", endedAt: 800, startedAtHostUs: 500_000)
                onSpeechStart(625)
            } else if selection == "silent-hold" {
                // A hold that heard speech but whose every phrase decodes to no words.
                heldPhrases = [Segment("silent")]
                finalPhrase = Segment("silent")
                onSpeechStart(625)
            } else if selection == "no-speech-hold" {
                nothingHeard = true
            } else if selection == "form-drain-hold" {
                // Speech starts when the private feed is installed.
            } else if selection == "partial-hold" {
                let complete = Segment("completed hold")
                heldPhrases = [complete]
                onSpeechStart(complete.speechStartHostUs)
                onSpeechStart(complete.speechStartHostUs + 1)
            } else if selection == "reopened-hold" {
                // A hold that a directive change ends and reopens: each opening hears its own phrase.
                let phrase = Segment(opening == 1 ? "first part" : "rest of the hold")
                heldPhrases = [phrase]
                onSpeechStart(phrase.speechStartHostUs)
            } else if (selection == "rapid-press" || selection == "exclusive") && opening == 1 {
                heldPhrases = [Segment("first hold")]
            } else {
                heldPhrases = (1...4).map { Segment("phrase \($0)") }
            }
            if opening > 1 {
                Recognizer.pendingDecode?.resume()
                Recognizer.pendingDecode = nil
            }
            observe("holding audio")
        } else if selection == "capture-during-alignment" {
            Recognizer.pendingDecode?.resume()
            Recognizer.pendingDecode = nil
            source.yield(Segment("fresh"))
        } else if selection == "hands-free-dictation" {
            let partial = Segment("Steve, check")
            preview = partial
            onSpeechStart(partial.speechStartHostUs)
            signal(SIGUSR1, SIG_IGN)
            let endpoint = DispatchSource.makeSignalSource(signal: SIGUSR1, queue: .main)
            endpoint.setEventHandler { [weak self] in
                self?.preview = nil
                self?.source.yield(Segment("Steve, check the build"))
            }
            disruption = endpoint
            endpoint.resume()
        } else if selection == "stalled-onset" {
            for segment in [Segment("Cancel."), Segment("next", endedAt: 2, onset: 1625)] {
                onSpeechStart(segment.speechStartHostUs)
                source.yield(segment)
            }
        } else if selection == "dropped-segment" || selection == "capture-limit" {
            onSpeechStart(123_456)
            onSegmentDropped(123_456, selection == "capture-limit" ? .captureLimit : .interrupted)
        } else if selection == "voiced-phrases" {
            // Two finished phrases, the first still decoding, and a third that has not reached its pause.
            let finished = opening == 1 ? [Segment("in-flight", endedAt: 2000), Segment("buffered", endedAt: 2100, onset: 1625)]
                : [Segment("fresh", onset: 3625)]
            for segment in finished {
                onSpeechStart(segment.speechStartHostUs)
                source.yield(segment)
            }
            if opening == 1 {
                let unfinished = Segment("half a sentence", endedAt: 2200, onset: 2625)
                onSpeechStart(unfinished.speechStartHostUs)
                preview = unfinished
                heldPhrases = [unfinished]
            }
        } else if selection == "unfinished-segment" {
            onSpeechStart(123_456)
        } else if selection == "two-segments" {
            source.yield(Segment("undecodable"))
            source.yield(Segment("next"))
        } else if selection == "two-utterances" {
            source.yield(Segment("first", endedAt: 2000))
            source.yield(Segment("second"))
        } else if opening == 1 {
            source.yield(Segment("in-flight", endedAt: 2000))
            source.yield(Segment("buffered"))
        } else {
            source.yield(Segment("fresh"))
            Recognizer.pendingDecode?.resume()
            Recognizer.pendingDecode = nil
        }
    }

    func updateEndOfSpeechMs(_ duration: Int) {
        observe("silence interval \(duration) ms")
        Recognizer.pendingDecode?.resume()
        Recognizer.pendingDecode = nil
    }

    func whenCaptured(through release: Int64, finish: @escaping @MainActor () -> Void) {
        guard exclusive && opening == 1 else { finish(); return }
        signal(SIGUSR2, SIG_IGN)
        let source = DispatchSource.makeSignalSource(signal: SIGUSR2, queue: .main)
        source.setEventHandler { finish() }
        disruption = source
        source.resume()
        observe("waiting for final input")
    }

    var heldPreview: HeldPreview? {
        guard held, selection == "form-review", let preview else { return nil }
        return HeldPreview(onset: preview.speechStartHostUs, completed: [], open: preview)
    }

    @discardableResult func stop(releasedAt: Int64? = nil, handoff: Bool = false) -> [Segment] {
        disruption?.cancel()
        formFrames?.cancel()
        let stoppedAtUs = clock_gettime_nsec_np(CLOCK_UPTIME_RAW) / 1000
        isRunning = false
        observe("microphone interval us \(openedAtUs) \(stoppedAtUs)")
        observe("stopped \(opening)")
        source.finish()
        if releasedAt != nil {
            Recognizer.pendingDecode?.resume()
            Recognizer.pendingDecode = nil
            if heldLost || nothingHeard { return [] }
            if handoff { return heldPhrases }
            return heldPhrases + [finalPhrase ?? Segment("final phrase")]
        }
        return []
    }

    deinit { observe("released microphone \(opening)") }
}

struct FixtureUtterance: HoldTranscript {
    let id = UUID().uuidString
    let backend = "fluidaudio"
    let capturedAt = Int64(Date().timeIntervalSince1970 * 1000)
    let text: String

    static func message(_ phrases: [(segment: Segment, transcript: FixtureUtterance?)]) -> FixtureUtterance? {
        let text = phrases.compactMap { $0.transcript?.text }
        return text.isEmpty ? nil : FixtureUtterance(text: text.joined(separator: " "))
    }
}

@MainActor struct Recognizer: SegmentTranscriber {
    let cpuOnly = ProcessInfo.processInfo.environment["VOICE_FIXTURE_ALIGNMENT"] == "cpu-only"
    static func playbackReference(_ wav: Data) throws -> [Float] { [] }
    func playbackWords(_ wav: Data, recovery: Bool, alignment: inout PlaybackAlignment) async throws -> [PlaybackWord] {
        observe("alignment \(recovery ? "recovery" : "first") \(wav.count)")
        if recovery {
            if ProcessInfo.processInfo.environment["VOICE_FIXTURE_ALIGNMENT"] == "lost" && alignment.reference != ["steve", "check"] {
                throw CaptureError.format
            }
            return [PlaybackWord(text: "Steve", startMs: 220), PlaybackWord(text: "check", startMs: 1050)]
        }
        switch ProcessInfo.processInfo.environment["VOICE_FIXTURE_ALIGNMENT"] {
        case "busy":
            // Complete the first pass only once the new microphone has opened.
            // An empty result normally goes straight into the recovery pass.
            await withCheckedContinuation { Self.pendingDecode = $0 }
            observe("empty alignment returned")
            return []
        case "empty": return []
        case "error": throw CaptureError.format
        default: return [PlaybackWord(text: "Steve.", startMs: 200)]
        }
    }

    struct Boosting {
        var withoutAddress: Self? { nil }
    }

    static var pendingDecode: CheckedContinuation<Void, Never>?
    let ctc: Bool? = nil

    let directory: URL
    init(directory: URL, permitsInboxRewrite: ((String, String) async -> Bool)? = nil) async throws {
        self.directory = directory
        if directory.lastPathComponent == "slow-load" {
            while !FileManager.default.fileExists(atPath: directory.appending(path: "ready").path) {
                try await Task.sleep(for: .milliseconds(10))
            }
            observe("model loaded")
        }
    }
    func prime(_ roster: [String], words: [VocabularyWord]) async throws -> Boosting? {
        let names = try JSONEncoder().encode(roster)
        observe("prime " + String(decoding: names, as: UTF8.self))
        return nil
    }

    func transcribe(_ segment: Segment, boosting: Boosting?, separator: String?, wakeWord: String?, deferInboxRewrite: Bool) async throws -> FixtureUtterance? {
        try await transcribe(segment, boosting: boosting)
    }

    func transcribe(_ segment: Segment, boosting: Boosting?) async throws -> FixtureUtterance? {
        observe("decode " + segment.label)
        observe("decode-priority \(Task.currentPriority.rawValue) " + segment.label)
        if segment.label == "Steve stalled draft" {
            try Data().write(to: directory.appending(path: "stalled-preview-started"))
            // Simulate native inference returning even when its caller was cancelled.
            try await Task {
                while !FileManager.default.fileExists(atPath: directory.appending(path: "release-stalled-preview").path) {
                    try await Task.sleep(for: .milliseconds(10))
                }
            }.value
            try Data().write(to: directory.appending(path: "stalled-preview-finished"))
        }
        if segment.label == "queued hold" {
            let gate = directory.appending(path: "decode-" + String(getpid()))
            // In-flight model inference can return a transcript after the capture task is cancelled.
            try await Task {
                while !FileManager.default.fileExists(atPath: gate.path) {
                    try await Task.sleep(for: .milliseconds(10))
                }
            }.value
        }
        if segment.label == "undecodable" { throw CocoaError(.coderReadCorrupt) }
        if segment.label == "silent" { return nil }
        if segment.label == "in-flight" || segment.label == "first hold" {
            // Model inference can complete after its task is cancelled. Return
            // the old result only once the second capture is already active.
            await withCheckedContinuation { Self.pendingDecode = $0 }
        }
        return FixtureUtterance(text: segment.label)
    }
}
