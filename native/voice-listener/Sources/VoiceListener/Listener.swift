import Darwin
import Foundation
import Security

enum CaptureError: Error { case device, format, listenerInUse }

struct PlaybackWord: Encodable {
    let text: String
    let startMs: Double
    var key: String { text.lowercased().filter { $0.isLetter || $0.isNumber } }
}

// Scoped to one WAV. The second pass can use a full-word alternative from
// the first pass only when the holder receives the synthesis reference.
struct PlaybackAlignment {
    // Numbered parts can overlap synthesis of the next part. Reserve CPU-only
    // inference and any busy recognizer for the microphone.
    static func allowed(cpuOnly: Bool, part: Int?, busy: Bool) -> Bool {
        !cpuOnly && part == nil && !busy
    }

    var alternatives: [[PlaybackWord]] = []
    var reference: [String] = []
    var firstTokens: [PlaybackWord] = []

    // The daemon already accepted these words and onsets. Discard a conflicting
    // recovery pass rather than moving its tail forward to an invented time.
    static func extending(_ prefix: [PlaybackWord], with decoded: [PlaybackWord]) -> [PlaybackWord]? {
        guard decoded.count > prefix.count,
              zip(prefix, decoded).allSatisfy({ $0.key == $1.key }) else { return nil }
        let words = prefix + decoded.dropFirst(prefix.count)
        guard zip(words, words.dropFirst()).allSatisfy({ $0.startMs <= $1.startMs }) else { return nil }
        return words
    }
}

private struct PlaybackTimings: Encodable {
    let type = "timings"
    let includeReference = true
    let part: Int
    let words: [PlaybackWord]
}

private struct TimingMatch: Decodable {
    let matchedWords: Int
    let complete: Bool
    let reference: [String]?
}

private let hasHoldPipe = ProcessInfo.processInfo.environment["MISSION_VOICE_HOLD_PIPE"] == "1"

enum SpeechDrop { case interrupted, queueFull, captureLimit }
typealias SegmentDropped = (Int64, SpeechDrop) -> Void

struct CaptureLimit: Equatable {
    let seconds: Int
    let spansHold: Bool
    static let legacy = Self(seconds: 30, spansHold: false)
    static let oneMinute = Self(seconds: 60, spansHold: false)
    static let twoMinutes = Self(seconds: 120, spansHold: true)
    static let fiveMinutes = Self(seconds: 300, spansHold: true)

    private init(seconds: Int, spansHold: Bool) {
        self.seconds = seconds
        self.spansHold = spansHold
    }

    init?(configuredSeconds: Int) {
        guard [60, 120, 300].contains(configuredSeconds) else { return nil }
        self.init(seconds: configuredSeconds, spansHold: true)
    }

    var samples: Int { seconds * 16_000 }

    init(daemonProtocol: String?) {
        let version = daemonProtocol?.components(separatedBy: ".") ?? []
        self = version.count >= 2 && version[0] == "4" && (Int(version[1]) ?? 0) >= 2 ? .oneMinute : .legacy
    }
}

/// What the listener still holds that the daemon has not received. `held` counts push-to-talk holds and
/// `speech` counts Always-on phrases. `seq` orders the observations.
struct DictationCount: Equatable {
    var held = 0
    var speech = 0
    var seq = 0
}

/// Bounds how long one unbroken stretch of Always-on speech is reported as open, so noise that never
/// pauses, or a phrase whose settling was missed, cannot mark speech open for good. The daemon bounds
/// each waiting reply separately and sooner, so a long message is not reported as over while it is spoken.
struct SpeechLease {
    /// Time to decode and post a phrase of the longest length the capture allows.
    static let graceUs: Int64 = 30_000_000
    private(set) var openedUs: Int64?

    static func limitUs(_ limit: CaptureLimit) -> Int64 { Int64(limit.seconds) * 1_000_000 + graceUs }

    /// The count to report now for `open` phrases. The lease restarts only once none is open.
    mutating func count(_ open: Int, at now: Int64, limitUs: Int64) -> Int {
        guard open > 0 else { openedUs = nil; return 0 }
        let opened = openedUs ?? now
        openedUs = opened
        return now - opened < limitUs ? open : 0
    }
}

struct LocalHoldGrant: Decodable, Equatable {
    let session: String
    let grant: String
    var holdLimitMs: Int32?
}

struct HoldEdge: Codable {
    enum Action: String, Codable { case start, release, cancel }
    let action: Action
    let session: String
    let press: Int64
    let release: Int64?
}

struct ConversationCapability: Encodable {
    let method = "near-end-v1"
    let inputDevice: String
    let route: String
}

struct ConversationDirective: Decodable {
    struct LeadIn: Decodable, Equatable {
        let job, from: String
    }
    struct Overlap: Decodable {
        let job, grant: String
        let part: Int
    }
    let generation: String
    let overlap: Overlap?
    var leadIn: LeadIn?
}

struct ConversationLeadIn {
    let samples: [Float]
    let startNs: Int64
    let activeFrames: Int
}

enum ConversationPause {
    case draining
    case paused(ConversationLeadIn?)
}

/// One silence policy for the preview loop, the tap and the capture directive.
enum ConversationTiming {
    static let leadInUs: Int64 = 480_000
    static let clearMs = 1_000
    static let graceMs = 2_500
    static let clearUs = Int64(clearMs) * 1_000
    static let graceUs = Int64(graceMs) * 1_000
    static let previewUs = clearUs - 250_000
    static let checkTimeout = TimeInterval(graceMs - clearMs - 100) / 1_000
}

enum ConversationEnding {
    /// Use only a short tail for timing. A recognizer's punctuation alone cannot finish a dangling clause.
    static func clear(_ text: String) -> Bool {
        let words = text.lowercased().split { !$0.isLetter }
        guard let last = words.last else { return false }
        if words.count == 1 && ["yes", "no", "okay", "stop", "thanks", "cancel"].contains(last) { return true }
        if ["and", "or", "but", "because", "if", "the", "a", "an", "to", "for", "with", "that", "then", "um"].contains(last) {
            return false
        }
        return text.last.map { ".?!".contains($0) } == true && !text.hasSuffix("...")
    }
}

/// Recognition can run during the first pause. The tap owns the absolute cutoff and
/// checks the last voiced sample again under its lock, even after a late network answer.
@MainActor func runConversationEndpoint(microphone: Microphone, decode: @escaping (Segment) async throws -> String?,
    check: @escaping (String, Int64, Int64) async throws -> Bool) async {
    var checked: Int64?
    var work: Task<Void, Never>?
    defer { work?.cancel() }
    while !Task.isCancelled && microphone.isRunning {
        try? await Task.sleep(for: .milliseconds(30))
        let voice = microphone.lastVoiceUs
        if voice != checked { work?.cancel(); checked = nil }
        guard let last = voice, checked == nil, uptimeUs() >= last + ConversationTiming.previewUs,
              let phrase = microphone.preview else { continue }
        checked = last
        work = Task {
            guard let text = try? await decode(phrase), !Task.isCancelled,
                  microphone.lastVoiceUs == last, uptimeUs() < last + ConversationTiming.graceUs else { return }
            if ConversationEnding.clear(text) { microphone.complete(lastVoiceUs: last); return }
            let remaining = last + ConversationTiming.clearUs - uptimeUs()
            if remaining > 0 { try? await Task.sleep(for: .microseconds(remaining)) }
            guard !Task.isCancelled, microphone.lastVoiceUs == last, uptimeUs() < last + ConversationTiming.graceUs,
                  (try? await check(String(text.suffix(120)), phrase.speechStartHostUs, last)) == true,
                  !Task.isCancelled, uptimeUs() < last + ConversationTiming.graceUs else { return }
            microphone.complete(lastVoiceUs: last)
        }
    }
}

struct Directive: Decodable {
    var conversation: ConversationDirective?
    var localHold: LocalHoldGrant?
    static let defaultEndOfSpeechMs = 2000
    func limit(fallback: CaptureLimit) throws -> CaptureLimit {
        guard let captureSeconds else { return fallback }
        guard let limit = CaptureLimit(configuredSeconds: captureSeconds) else { throw CaptureError.format }
        return limit
    }

    let revision: String
    let captureRevision: String?
    let capture: Bool
    var captureSeconds: Int?
    let endOfSpeechMs: Int?
    let inputDevice: String
    let speak: Speak?
    let roster: [String]
    /// The Always-on separator word. Absent for held capture and from older daemons.
    let separator: String?
    /// The wake word Always-on speech needs. Absent while none is required, for held capture and from older daemons.
    let wakeWord: String?
    /// The voiced audio, in milliseconds, an Always-on phrase must hold before its first live preview
    /// is shown. Present only while the daemon's first-preview hold preview is on; absent, every
    /// preview shows as it always has. It never changes what is decoded or delivered as the final.
    let firstPreviewVoicedMs: Int?
    /// The operator's custom words, present only while the daemon's preview is on and the list has
    /// words. Every phrase is rescored for them, dictation included; absent, decoding is unchanged.
    var vocabulary: [VocabularyWord]?
    var formCapture: FormCaptureDirective?
}

struct FormCaptureDirective: Decodable {
    let stream: String
    let check: FormCaptureCheck?
}

struct FormCaptureCheck: Codable {
    let id: String
    let revision: String
    let openedUs: Int64
    let deadlineUs: Int64
}

struct FormAudioCoverage: Codable, Equatable {
    let fromUs: Int64
    let throughUs: Int64
}

/// The tap publishes classified frames. Network and recognition run independently of the tap.
final class FormAudioFeed {
    struct Sample: Encodable {
        let stream: String
        let onsetUs: Int64
        let atUs: Int64
        let sequence: Int
        let phase: String
        let text: String?
    }

    let stream: String
    private let held: Bool
    private let lock = NSLock()
    private var fromUs: Int64?
    private var throughUs: Int64?
    private var onsetUs: Int64?
    private var sequence = 0
    private var lastVoiceEndUs: Int64?
    private var paused = false
    private var heldCaptureInterrupted = false
    private var droppedReport: Sample?
    private var onsetOverflowed = false
    private var refusedOnsetUs: Int64?
    private var unprovenThroughUs: Int64?
    private var failedInvalidations: [Int64: Sample] = [:]
    private var retryingInvalidation = false
    private var awaitingBoundary = false
    private var enqueued = 0
    private var completed = 0
    private let continuation: AsyncStream<Sample>.Continuation
    let samples: AsyncStream<Sample>

    init(stream: String, held: Bool) {
        self.stream = stream
        self.held = held
        (samples, continuation) = AsyncStream.makeStream(bufferingPolicy: .bufferingOldest(64))
    }

    deinit { continuation.finish() }

    private func send(_ phase: String, atUs: Int64, text: String? = nil) {
        guard let onsetUs, !onsetOverflowed, onsetUs != refusedOnsetUs else { return }
        if droppedReport != nil || (sequence == 0 && failedInvalidations.count >= 64) {
            // Another phrase may begin before the backlog clears. Its start
            // cannot be reconstructed, so skip its reports through settlement.
            onsetOverflowed = true
            return
        }
        sequence += 1
        switch continuation.yield(Sample(stream: stream, onsetUs: onsetUs, atUs: atUs,
            sequence: sequence, phase: phase, text: text)) {
        case .enqueued: enqueued += 1
        case .dropped(let sample):
            droppedReport = sample
            onsetOverflowed = true
            loseCoverage(through: throughUs ?? atUs)
        case .terminated: break
        @unknown default: break
        }
    }

    private func loseCoverage(through atUs: Int64) {
        unprovenThroughUs = max(unprovenThroughUs ?? atUs, atUs)
        fromUs = nil
    }

    // The same VAD classification used by ordinary capture, before recognition or preview.
    func frame(from startUs: Int64, through endUs: Int64, voiceUs: Int64?, newOnsetUs: Int64?) {
        lock.withLock {
            if let throughUs, abs(throughUs - startUs) > 1 { interruptLocked() }
            guard !heldCaptureInterrupted else { return }
            if !awaitingBoundary && droppedReport == nil && !onsetOverflowed &&
                (refusedOnsetUs == nil || onsetUs != refusedOnsetUs) {
                fromUs = fromUs ?? startUs
            }
            throughUs = endUs
            if let voiceUs {
                if let newOnsetUs, !held || onsetUs == nil {
                    if awaitingBoundary { fromUs = startUs; awaitingBoundary = false }
                    onsetUs = newOnsetUs
                    onsetOverflowed = false
                    sequence = 0
                    paused = false
                    send("start", atUs: newOnsetUs)
                } else if paused {
                    paused = false
                    send("start", atUs: voiceUs)
                } else if onsetUs == nil {
                    // The ordinary gate may be suppressing audio after a discontinuity.
                    // Until a new onset is known, this unreported activity prevents coverage.
                    awaitingBoundary = true
                    fromUs = nil
                }
                lastVoiceEndUs = endUs
            } else if !paused, let lastVoiceEndUs, endUs - lastVoiceEndUs >= 750_000 {
                paused = true
                send("pause", atUs: lastVoiceEndUs + 750_000)
            }
            if droppedReport != nil || onsetOverflowed { loseCoverage(through: endUs) }
        }
    }

    func words(_ text: String, onset: Int64, atUs: Int64) {
        lock.withLock {
            guard onsetUs == onset, !text.isEmpty, text.utf16.count <= 16_384 else { return }
            send("words", atUs: atUs, text: text)
        }
    }

    private func interruptLocked() {
        if let throughUs { send("invalidated", atUs: throughUs) }
        if held && onsetUs != nil { heldCaptureInterrupted = true }
        fromUs = nil
        throughUs = nil
        onsetUs = nil
        onsetOverflowed = false
        lastVoiceEndUs = nil
        paused = false
    }

    func interrupt() { lock.withLock { interruptLocked() } }

    func attachedDuringSpeech() { lock.withLock { awaitingBoundary = true } }

    func endPhrase() {
        guard !held else { return }
        // The ordinary gate can close at 500 ms while the form pause still needs
        // 750 ms of quiet. Keep counting classified frames during the final decode.
        lock.withLock { awaitingBoundary = false }
    }

    func settled(onset: Int64) {
        lock.withLock {
            guard onsetUs == onset else { return }
            onsetUs = nil
            onsetOverflowed = false
            lastVoiceEndUs = nil
            paused = false
        }
    }

    private func saveInvalidationResult(_ sample: Sample, accepted: Bool) {
        lock.withLock {
            if accepted { failedInvalidations.removeValue(forKey: sample.onsetUs) }
            else {
                failedInvalidations[sample.onsetUs] = sample
                loseCoverage(through: max(hostTimeUs(), throughUs ?? sample.atUs))
            }
        }
    }

    func retryInvalidation(for check: FormCaptureCheck, using post: (Sample) async -> Bool) async {
        let sample = lock.withLock { () -> Sample? in
            guard !retryingInvalidation, unprovenThroughUs.map({ check.openedUs > $0 }) ?? true,
                  let next = failedInvalidations.values.min(by: { $0.onsetUs < $1.onsetUs }) else { return nil }
            retryingInvalidation = true
            return next
        }
        guard let sample else { return }
        saveInvalidationResult(sample, accepted: await post(sample))
        lock.withLock {
            // The window that prompted the retry began before cleanup was proven.
            loseCoverage(through: max(hostTimeUs(), throughUs ?? sample.atUs))
            retryingInvalidation = false
        }
    }

    // Reports are sent in tap order. A refusal retires that capture's queued
    // samples while leaving later onsets on the same subscription reportable.
    func report(_ sample: Sample, using post: (Sample) async -> Bool) async {
        if lock.withLock({ refusedOnsetUs != sample.onsetUs }), await !post(sample) {
            lock.withLock {
                refusedOnsetUs = sample.onsetUs
                loseCoverage(through: max(hostTimeUs(), throughUs ?? sample.atUs))
            }
            if sample.phase == "invalidated" {
                saveInvalidationResult(sample, accepted: false)
            } else {
                // A lost acknowledgement may have reached the daemon. The next
                // sequence either invalidates directly or invalidates on a gap.
                let invalidated = Sample(stream: stream, onsetUs: sample.onsetUs, atUs: sample.atUs,
                                         sequence: sample.sequence + 1, phase: "invalidated", text: nil)
                saveInvalidationResult(invalidated, accepted: await post(invalidated))
            }
        }
        let dropped = lock.withLock {
            completed += 1
            return completed == enqueued ? droppedReport : nil
        }
        if let dropped {
            // A dropped sequence-1 start never reached the daemon. Otherwise
            // use the first missing sequence to retire the partial capture.
            if dropped.sequence > 1, lock.withLock({ refusedOnsetUs != dropped.onsetUs }) {
                let invalidated = Sample(stream: stream, onsetUs: dropped.onsetUs, atUs: dropped.atUs,
                                         sequence: dropped.sequence, phase: "invalidated", text: nil)
                saveInvalidationResult(invalidated, accepted: await post(invalidated))
            }
            lock.withLock { droppedReport = nil }
        }
    }

    private func hasReportGap(openedUs: Int64) -> Bool {
        droppedReport != nil || onsetOverflowed || retryingInvalidation || !failedInvalidations.isEmpty ||
            (unprovenThroughUs.map { openedUs <= $0 } ?? false) ||
            (refusedOnsetUs != nil && onsetUs == refusedOnsetUs)
    }

    func reportingFailed(for check: FormCaptureCheck) -> Bool {
        lock.withLock { hasReportGap(openedUs: check.openedUs) || (fromUs.map { $0 > check.openedUs } ?? false) }
    }

    func drain() async {
        let target = lock.withLock { enqueued }
        let until = ContinuousClock.now + .seconds(1)
        while lock.withLock({ completed < target && droppedReport == nil }) && !Task.isCancelled && ContinuousClock.now < until {
            try? await Task.sleep(for: .milliseconds(10))
        }
    }

    // Only classified, contiguous PCM advances this watermark. A partial frame cannot confirm a deadline.
    func coverage(for check: FormCaptureCheck) -> FormAudioCoverage? {
        lock.withLock {
            guard !hasReportGap(openedUs: check.openedUs), completed == enqueued, let fromUs, let throughUs,
                  fromUs <= check.openedUs, throughUs >= check.deadlineUs else { return nil }
            return FormAudioCoverage(fromUs: fromUs, throughUs: throughUs)
        }
    }

    func finish() { continuation.finish() }
}

/// One custom word as the directive carries it: the spelling to write, the forms it is misheard
/// as, and how strongly to favor it.
struct VocabularyWord: Decodable, Equatable {
    let word: String
    let heardAs: [String]
    let boost: String
}

struct Hello: Encodable {
    var interruption: ConversationCapability?
    var speech: SpeechHello?
    let version = hasHoldPipe ? "4.3" : "4.2"
    let configurableCapture = true
    let reportsSpeechOnset = true
    let reconcilesDirectOnsets: Bool? = hasHoldPipe ? true : nil
    /// Protocol 4.4: the directive's custom `vocabulary` is rescored. The version above keeps
    /// naming the hold pipe, so this capability says it instead of a minor bump.
    let boostsVocabulary = true
    let backend = "fluidaudio"
    let devices = Array(Device.inputs().prefix(64))
    let modelLoaded: Bool
    let primingAvailable: Bool
    let microphone: String
}

/// Why the listener discarded or ignored dictation. The raw value is the reason the log line and the
/// daemon's Recently heard notice both name.
enum DictationLoss: String, Encodable {
    case playbackBusy = "playback-busy", microphonePermission = "microphone-permission", stalePress = "stale-press"
    case noRecognizer = "no-recognizer", holdLimit = "hold-limit", speechToPlay = "speech-to-play"
    case directiveChange = "directive-change", desktopCancel = "desktop-cancel", protocolChange = "protocol-change"
    case decodeFailed = "decode-failed", postFailed = "post-failed", noWords = "no-words", queueFull = "queue-full"
    case inputStopped = "input-stopped", interrupted, captureLimit = "capture-limit", shutdown
    case noSpeech = "no-speech"
}

/// A released hold this long or longer that held no phrase is reported: shorter is a tap, not a message.
let noSpeechNoticeMs: Int64 = 500

/// The host clock for log timings only. Capture decisions read `hostTimeUs()`.
func uptimeUs() -> Int64 { Int64(clock_gettime_nsec_np(CLOCK_UPTIME_RAW) / 1000) }

/// A flag the audio tap sets and the main actor reads, under its own lock.
final class SpeechFlag: @unchecked Sendable {
    private let lock = NSLock()
    private var value = false
    func set() { lock.withLock { value = true } }
    var isSet: Bool { lock.withLock { value } }
}

/// What a discarded push-to-talk hold reports to the daemon.
struct DictationDrop: Encodable {
    let reason: DictationLoss
    let released: Bool
    let holdMs: Int64
    let phrases: Int
}

/// One structured stderr line for each path that discards, ignores or posts dictation. The desktop
/// forwards it to daemon.log. It carries counts and timings, never transcript text.
func logDictation(_ event: String, reason: String, revision: String?, holdMs: Int64?, phrases: Int?, released: Bool?) {
    var line = "Voice listener dictation event=\(event) reason=\(reason) revision=\(revision ?? "none")"
    if let holdMs { line += " holdMs=\(max(0, holdMs))" }
    if let phrases { line += " phrases=\(phrases)" }
    if let released { line += " released=\(released)" }
    fputs(line + "\n", stderr)
}

/// Recognition runs at user-interactive QoS (TaskPriority has no case for it; its raw value is 33).
/// The confined listener decodes on the CPU, and on macOS managed agent sessions and their builds run at
/// utility priority, which can also use the performance cores. A held capture's tasks otherwise carry
/// user-initiated (25), which did not keep dictation prompt on a loaded machine.
let speechDecodePriority = TaskPriority(rawValue: 33)

/// Runs one recognizer call at `speechDecodePriority`. Only an unstructured task moves the decode onto
/// threads at that QoS; a task-group child keeps running at its parent's. Cancelling the caller cancels it.
func atSpeechDecodePriority<T: Sendable>(_ decode: @escaping @Sendable () async throws -> T) async throws -> T {
    let task = Task.detached(priority: speechDecodePriority, operation: decode)
    return try await withTaskCancellationHandler { try await task.value } onCancel: { task.cancel() }
}

final class Daemon: NSObject, URLSessionTaskDelegate {
    typealias Response = (data: Data, http: HTTPURLResponse)
    typealias CaptureTimes = (startUs: Int64, speechStartUs: Int64, endMs: Int64)
    struct Acknowledgement: Decodable { let accepted: Bool }
    let base: URL
    let pinnedCertificate: Data?
    let token: String
    let directory: URL
    private let listenerID: String
    let speechInstance: String?
    private let captureLockPath: String
    private var captureOffset: Int64?
    private var captureLock: Int32 = -1
    private let speechBoundaryRetryDelays: [Duration]
    private let dictationRetryDelays: [Duration]
    private let logDiagnostic: @Sendable (String) -> Void
    private let configuration: URLSessionConfiguration
    private lazy var session = URLSession(configuration: configuration, delegate: self, delegateQueue: nil)

    init(environment env: [String: String] = ProcessInfo.processInfo.environment,
         configuration: URLSessionConfiguration = .ephemeral,
         speechBoundaryRetryDelays: [Duration] = [.milliseconds(150), .milliseconds(300), .milliseconds(600)],
         dictationRetryDelays: [Duration] = [.milliseconds(150), .milliseconds(300), .milliseconds(600)],
         logDiagnostic: @escaping @Sendable (String) -> Void = { fputs($0 + "\n", stderr) }) {
        self.configuration = configuration
        self.speechBoundaryRetryDelays = speechBoundaryRetryDelays
        self.dictationRetryDelays = dictationRetryDelays
        self.logDiagnostic = logDiagnostic
        let pin = env["MISSION_VOICE_DAEMON_CERT"]
        let owner = pin == nil ? nil : env["MISSION_VOICE_SUPERVISOR_ID"].flatMap(UUID.init(uuidString:))
        listenerID = (owner ?? UUID()).uuidString
        pinnedCertificate = pin.flatMap { Data(base64Encoded: $0) }
        guard let base = env["MISSION_VOICE_DAEMON_URL"].flatMap(URL.init(string:)),
              (pin == nil && base.scheme == "http") || (pinnedCertificate?.isEmpty == false && base.scheme == "https"),
              ["localhost", "127.0.0.1", "[::1]"].contains(base.host?.lowercased() ?? ""),
              let file = env["MISSION_VOICE_TOKEN_FILE"], let token = try? String(contentsOfFile: file, encoding: .utf8),
              let models = env["MISSION_VOICE_MODEL_DIR"] else {
            fputs("Expected a loopback daemon URL, readable token file and model directory.\n", stderr)
            exit(1)
        }
        speechInstance = env["MISSION_VOICE_LISTENER_INSTANCE"]
        captureLockPath = URL(fileURLWithPath: file).deletingLastPathComponent().appendingPathComponent("voice-capture.lock").path
        self.base = base
        self.token = token.trimmingCharacters(in: .whitespacesAndNewlines)
        directory = URL(fileURLWithPath: models)
    }

    func applyCaptureChallenge(_ challenge: String?) throws {
        guard speechInstance == nil, let challenge else { return }
        guard let offset = Int64(challenge), offset > 0, offset < (1 << 48) else { throw CaptureError.format }
        if offset == captureOffset { return }
        if captureLock >= 0 { Darwin.close(captureLock) }
        captureOffset = nil
        captureLock = open(captureLockPath, O_RDWR | O_CREAT | O_CLOEXEC | O_NOFOLLOW | O_NONBLOCK, 0o600)
        var info = stat()
        var lock = flock()
        lock.l_type = Int16(F_WRLCK)
        lock.l_whence = Int16(SEEK_SET)
        lock.l_start = offset
        lock.l_len = 1
        guard captureLock >= 0, fstat(captureLock, &info) == 0,
              info.st_mode & S_IFMT == S_IFREG, fcntl(captureLock, F_SETLK, &lock) == 0 else {
            throw CaptureError.device
        }
        captureOffset = offset
    }

    deinit { if captureLock >= 0 { Darwin.close(captureLock) } }

    func urlSession(_ session: URLSession, didReceive challenge: URLAuthenticationChallenge,
                    completionHandler: @escaping (URLSession.AuthChallengeDisposition, URLCredential?) -> Void) {
        guard let pin = pinnedCertificate,
              challenge.protectionSpace.authenticationMethod == NSURLAuthenticationMethodServerTrust,
              let trust = challenge.protectionSpace.serverTrust,
              let certificates = SecTrustCopyCertificateChain(trust) as? [SecCertificate],
              let leaf = certificates.first, SecCertificateCopyData(leaf) as Data == pin else {
            completionHandler(.cancelAuthenticationChallenge, nil)
            return
        }
        completionHandler(.useCredential, URLCredential(trust: trust))
    }

    func urlSession(_ session: URLSession, task: URLSessionTask, willPerformHTTPRedirection response: HTTPURLResponse,
                    newRequest request: URLRequest, completionHandler: @escaping (URLRequest?) -> Void) {
        completionHandler(nil)
    }

    enum ServiceError: Error { case http(Int) }

    static func isCancellation(_ error: Error) -> Bool {
        error is CancellationError || (error as? URLError)?.code == .cancelled
    }

    static func isRetryableTransportError(_ error: Error) -> Bool {
        if isCancellation(error) { return false }
        switch error {
        case ServiceError.http(500...599), ServiceError.http(408), ServiceError.http(429):
            return true
        case let url as URLError:
            switch url.code {
            case .timedOut, .cannotConnectToHost, .networkConnectionLost, .notConnectedToInternet,
                 .cannotFindHost, .dnsLookupFailed:
                return true
            default:
                return false
            }
        default:
            return false
        }
    }

    func request(_ route: String, query: [URLQueryItem] = [], revision: String? = nil, capture: CaptureTimes? = nil, body: Data? = nil, timeout: TimeInterval? = nil, localReleaseUs: Int64? = nil, cutOff: Bool = false, dictation: DictationCount? = nil, allowObsolete: Bool = false) async throws -> Response {
        var url = base.appending(path: route)
        if !query.isEmpty { url.append(queryItems: query) }
        if let revision { url.append(queryItems: [URLQueryItem(name: "revision", value: revision)]) }
        var req = URLRequest(url: url, cachePolicy: .reloadIgnoringLocalCacheData, timeoutInterval: timeout ?? (body == nil || capture != nil ? 30 : 5))
        req.setValue(token, forHTTPHeaderField: "x-harness-token")
        req.setValue(listenerID, forHTTPHeaderField: "x-voice-listener-id")
        if route == "voice/listener/hello" { req.setValue("1", forHTTPHeaderField: "x-voice-form-capture") }
        if let speechInstance {
            req.setValue(speechInstance, forHTTPHeaderField: "x-mission-voice-instance")
        } else {
            req.setValue(String(getpid()), forHTTPHeaderField: "x-voice-capture-pid")
        }
        if let localReleaseUs { req.setValue(String(localReleaseUs), forHTTPHeaderField: "x-voice-local-release-us") }
        if cutOff { req.setValue("1", forHTTPHeaderField: "x-voice-cut-off") }
        if let dictation {
            req.setValue(String(dictation.held), forHTTPHeaderField: "x-voice-dictation-open")
            req.setValue(String(dictation.speech), forHTTPHeaderField: "x-voice-speech-open")
            req.setValue(String(dictation.seq), forHTTPHeaderField: "x-voice-dictation-seq")
        }
        if let capture {
            req.setValue(String(capture.startUs), forHTTPHeaderField: "x-voice-capture-start-host-us")
            req.setValue(String(capture.speechStartUs), forHTTPHeaderField: "x-voice-speech-start-host-us")
            req.setValue(String(capture.endMs), forHTTPHeaderField: "x-voice-capture-end-host-ms")
        }
        if let body {
            req.httpMethod = "POST"
            req.setValue("application/json", forHTTPHeaderField: "Content-Type")
            req.httpBody = body
        }
        let (data, response) = try await session.data(for: req)
        guard let http = response as? HTTPURLResponse else { throw URLError(.badServerResponse) }
        if http.statusCode == 409,
           (try? JSONDecoder().decode([String: String].self, from: data))?["error"] == "listener_in_use" {
            throw CaptureError.listenerInUse
        }
        guard http.statusCode == 200 || (allowObsolete && http.statusCode == 409) else {
            throw ServiceError.http(http.statusCode)
        }
        return (data, http)
    }

    struct SpeechKey: Hashable {
        let revision: String
        let onset: Int64
    }
    private let speechLock = NSLock()
    private var starts: [SpeechKey: Task<Bool, Never>] = [:]
    private var dictating = Set<SpeechKey>()

    func isDictating(_ onset: Int64, revision: String) -> Bool {
        speechLock.withLock { dictating.contains(SpeechKey(revision: revision, onset: onset)) }
    }

    func shouldPreview(_ onset: Int64, revision: String) async -> Bool {
        let key = SpeechKey(revision: revision, onset: onset)
        if isDictating(onset, revision: revision) { return true }
        guard speechLock.withLock({ starts[key] != nil }) else { return false }
        await sendSpeech(key, phase: "focus")
        return isDictating(onset, revision: revision)
    }

    func preview(_ text: String, onset: Int64, revision: String) async throws {
        struct Preview: Encodable { let phase = "preview"; let text: String; let speechStartUs: Int64 }
        let body = try JSONEncoder().encode(Preview(text: text, speechStartUs: onset))
        let (_, response) = try await request("voice/listener/speech", revision: revision, body: body)
        if response.value(forHTTPHeaderField: "x-voice-dictation") != "1" {
            let key = SpeechKey(revision: revision, onset: onset)
            _ = speechLock.withLock { dictating.remove(key) }
        }
    }

    private var finishes: [SpeechKey: Task<Bool, Never>] = [:]

    @discardableResult func sendSpeech(_ key: SpeechKey, phase: String, timeout: TimeInterval? = nil) async -> Bool {
        struct Event: Encodable { let speechStartUs: Int64; let phase: String }
        guard let body = try? JSONEncoder().encode(Event(speechStartUs: key.onset, phase: phase)) else {
            logDiagnostic("Voice listener could not report a speech boundary.")
            return false
        }
        for attempt in 0...speechBoundaryRetryDelays.count {
            if Task.isCancelled { return false }
            do {
                let (data, response) = try await request("voice/listener/speech", revision: key.revision, body: body, timeout: timeout)
                if response.value(forHTTPHeaderField: "x-voice-dictation") == "1" {
                    speechLock.withLock { if starts[key] != nil { dictating.insert(key) } }
                }
                return (try? JSONDecoder().decode(Acknowledgement.self, from: data))?.accepted == true
            } catch where Self.isCancellation(error) {
                return false
            } catch where Self.isRetryableTransportError(error) && attempt < speechBoundaryRetryDelays.count {
                do { try await Task.sleep(for: speechBoundaryRetryDelays[attempt]) }
                catch { return false }
            } catch {
                break
            }
        }
        logDiagnostic("Voice listener could not report a speech boundary.")
        return false
    }

    func reportPreview(_ phase: String, revision: String, onset: Int64? = nil, text: String? = nil) async -> Bool {
        struct Sample: Encodable { let phase: String; let onset: Int64?; let text: String? }
        do {
            let body = try JSONEncoder().encode(Sample(phase: phase, onset: onset, text: text))
            let (data, _) = try await request("voice/listener/transcript", revision: revision, body: body)
            return try JSONDecoder().decode(Acknowledgement.self, from: data).accepted
        } catch { return false }
    }

    func reportFormActivity(_ sample: FormAudioFeed.Sample, revision: String) async -> Bool {
        do {
            let (data, _) = try await request("voice/listener/form-activity", revision: revision,
                body: JSONEncoder().encode(sample), timeout: 1)
            return try JSONDecoder().decode(Acknowledgement.self, from: data).accepted
        } catch { return false }
    }

    func reportFormCoverage(_ check: FormCaptureCheck, stream: String, coverage: FormAudioCoverage?) async {
        struct Report: Encodable {
            let check: FormCaptureCheck
            let stream: String
            let coverage: FormAudioCoverage?
            enum CodingKeys: String, CodingKey { case id, revision, openedUs, deadlineUs, stream, coverage }
            func encode(to encoder: Encoder) throws {
                var fields = encoder.container(keyedBy: CodingKeys.self)
                try fields.encode(check.id, forKey: .id)
                try fields.encode(check.revision, forKey: .revision)
                try fields.encode(check.openedUs, forKey: .openedUs)
                try fields.encode(check.deadlineUs, forKey: .deadlineUs)
                try fields.encode(stream, forKey: .stream)
                try fields.encode(coverage, forKey: .coverage)
            }
        }
        if let body = try? JSONEncoder().encode(Report(check: check, stream: stream, coverage: coverage)) {
            _ = try? await request("voice/listener/form-coverage", body: body, timeout: 1)
        }
    }

    func permitsInboxRewrite(original: String, corrected: String) async -> Bool {
        struct Rewrite: Encodable { let original: String; let corrected: String }
        do {
            let body = try JSONEncoder().encode(Rewrite(original: original, corrected: corrected))
            let (data, _) = try await request("voice/listener/inbox-rewrite", body: body, timeout: 1)
            return try JSONDecoder().decode(Acknowledgement.self, from: data).accepted
        } catch { return false }
    }

    func reportPlayback(_ id: String, _ event: PlaybackEvent) async throws -> Response {
        try await request("voice/speech/jobs/\(id)/events", body: JSONEncoder().encode(event), allowObsolete: event.type == "ended")
    }

    func reportPart(_ id: String, _ receipt: PartEnded) async throws -> Response {
        try await request("voice/speech/jobs/\(id)/events", body: JSONEncoder().encode(receipt))
    }

    func pendingOnset(revision: String) -> Int64? {
        speechLock.withLock { starts.keys.filter { $0.revision == revision }.map(\.onset).max() }
    }

    /// Phrases begun under `revision` that are still voiced, waiting for their pause, queued, decoding or posting.
    func openSpeech(revision: String) -> Int {
        speechLock.withLock { starts.keys.count { $0.revision == revision } }
    }

    // Register synchronously on the tap. Each segment waits only for its own onset POST.
    func startSpeech(_ onset: Int64, revision: String, direct: Bool = false) {
        let key = SpeechKey(revision: revision, onset: onset)
        speechLock.withLock {
            guard starts[key] == nil, finishes[key] == nil else { return }
            // A loopback request may reach the router even if its acknowledgment stalls.
            // Cancel and join the request at the deadline before sending a result or finish.
            let deadline = ContinuousClock.now + .seconds(1)
            starts[key] = Task {
                if direct { return await self.sendSpeech(key, phase: "start", timeout: 120) }
                return await withTaskGroup(of: Bool.self) { group in
                    group.addTask { await self.sendSpeech(key, phase: "start") }
                    group.addTask { try? await Task.sleep(until: deadline, clock: .continuous); return false }
                    let reported = await group.next()
                    group.cancelAll()
                    return reported == true
                }
            }
        }
    }

    // Snapshot the tap's registered onsets before returning to the directive poll. New presses
    // can still open immediately while these older reports wait for the daemon.
    func reconcileOnsets(_ id: String, grant: String, deadlineUs: Int64) {
        struct Check: Encodable { let id: String; let reported: Bool }
        let pending = speechLock.withLock {
            (starts.filter { $0.key.onset < deadlineUs && $0.key.revision.hasPrefix(grant + ":") }.map(\.value) +
             finishes.filter { $0.key.onset < deadlineUs && $0.key.revision.hasPrefix(grant + ":") }.map(\.value))
        }
        Task {
            var reported = true
            for start in pending {
                if await !start.value { reported = false }
            }
            do {
                let body = try JSONEncoder().encode(Check(id: id, reported: reported))
                _ = try await request("voice/listener/onset-check", body: body)
            } catch {
                fputs("Voice listener could not confirm speech for the countdown.\n", stderr)
            }
        }
    }

    // The terminal acknowledgment is also this phrase's start report. Keep the normal
    // finish path for a gap, an empty decode, or a failed upload.
    func interruptedSpeech(_ onset: Int64, revision: String) {
        let key = SpeechKey(revision: revision, onset: onset)
        speechLock.withLock { starts[key] = Task { true } }
    }

    func settleSpeech(_ onset: Int64, revision: String, accepted: Bool = false, exceededLimit: Bool = false) {
        let key = SpeechKey(revision: revision, onset: onset)
        speechLock.withLock {
            dictating.remove(key)
            guard let start = starts.removeValue(forKey: key), !accepted else { return }
            finishes[key] = Task {
                _ = await start.value
                let reported = await sendSpeech(key, phase: exceededLimit ? "capture-limit" : "finish")
                speechLock.withLock { finishes[key] = nil }
                return reported
            }
        }
    }

    // stop() has synchronously closed the tap. A released hold can still yield
    // clipped segments for decoding; keep exactly those reservations alive.
    func closeSpeech(revision: String, keeping segments: [Segment] = []) {
        let keep = Set(segments.map(\.speechStartHostUs))
        let discarded = speechLock.withLock { starts.keys.filter { $0.revision == revision && !keep.contains($0.onset) } }
        for key in discarded { settleSpeech(key.onset, revision: revision) }
    }

    func drainSpeechFinishes() async {
        let pending = speechLock.withLock { Array(finishes.values) }
        for finish in pending { _ = await finish.value }
    }

    /// `dictation` tells the daemon how many captures and phrases it has not received, so it
    /// hands a spoken reply over only once they are posted. It is read again for every attempt, so a
    /// retry never repeats an observation a newer report has replaced; its sequence orders them.
    func directive(revision: String?, formStream: String? = nil, microphonePaused: Bool,
                   dictation: @escaping @MainActor () -> DictationCount = { DictationCount() }) async throws -> Response {
        var backoff = 100
        let query = revision == nil ? [] : [URLQueryItem(name: "formStream", value: formStream ?? "")]
        while true {
            try Task.checkCancellation()
            let observed = await dictation()
            do { return try await request("voice/listener/directive", query: query, revision: revision, dictation: observed) }
            catch ServiceError.http(503) where microphonePaused {
                try await Task.sleep(for: .milliseconds(backoff))
                backoff = min(2000, backoff * 2)
            }
        }
    }

    private var dictationReport: Task<Void, Never>?
    private var latestDictationSeq = 0

    /// Tells the daemon at once that dictation opened or settled, in order, without disturbing the
    /// directive long poll. Transient transport failures retry with bounded backoff; a newer
    /// observation cancels any superseded retry sleep immediately. Each poll also repeats the count,
    /// so an exhausted report heals on the next poll or transition.
    /// The Always-on count travels as a header: a daemon that predates it refuses an unknown body field.
    @MainActor func reportDictation(_ count: DictationCount, onComplete: (@MainActor (Bool) -> Void)? = nil) {
        latestDictationSeq = max(latestDictationSeq, count.seq)
        let previous = dictationReport
        previous?.cancel()
        dictationReport = Task { @MainActor in
            await previous?.value
            guard !Task.isCancelled, count.seq == self.latestDictationSeq else {
                onComplete?(false)
                return
            }
            guard let body = try? JSONEncoder().encode(["open": count.held, "seq": count.seq]) else {
                self.logDiagnostic("Voice listener could not report open dictation.")
                onComplete?(false)
                return
            }
            for attempt in 0...self.dictationRetryDelays.count {
                if Task.isCancelled || count.seq != self.latestDictationSeq {
                    onComplete?(false)
                    return
                }
                do {
                    _ = try await self.request("voice/listener/dictation", body: body, timeout: 5, dictation: count)
                    onComplete?(true)
                    return
                } catch where Self.isCancellation(error) {
                    onComplete?(false)
                    return
                } catch where Self.isRetryableTransportError(error) && attempt < self.dictationRetryDelays.count {
                    do { try await Task.sleep(for: self.dictationRetryDelays[attempt]) }
                    catch {
                        onComplete?(false)
                        return
                    }
                } catch {
                    break
                }
            }
            self.logDiagnostic("Voice listener could not report open dictation.")
            onComplete?(false)
        }
    }

    @MainActor func drainDictationReports() async {
        await dictationReport?.value
    }

    /// Tells the daemon a push-to-talk hold was discarded, so Recently heard can say why. Never the words.
    func reportDrop(_ drop: DictationDrop, revision: String?) {
        Task {
            do { _ = try await request("voice/listener/dropped", revision: revision, body: JSONEncoder().encode(drop)) }
            catch { fputs("Voice listener could not report a discarded hold.\n", stderr) }
        }
    }

    func postUtterance(revision: String, capture: CaptureTimes, body: Data, localReleaseUs: Int64? = nil, cutOff: Bool = false) async throws -> Response {
        let key = SpeechKey(revision: revision, onset: capture.speechStartUs)
        let start = speechLock.withLock { starts[key] }
        _ = await start?.value
        try Task.checkCancellation()
        return try await Self.postWithHeldRetries(revision: revision, retryTimeout: localReleaseUs != nil) {
            try await self.request("voice/utterances", revision: revision, capture: capture, body: body, localReleaseUs: localReleaseUs, cutOff: cutOff)
        }
    }

    static func postWithHeldRetries(revision: String, budget: Duration = .seconds(55), retryTimeout: Bool = false,
                                    send: @escaping @Sendable () async throws -> Response) async throws -> Response {
        // Allow two normal 25-second long polls. Bound even a stalled request
        // and pace an alternate daemon that answers immediately.
        let deadline = ContinuousClock.now + budget
        return try await withThrowingTaskGroup(of: Response.self) { group in
            group.addTask {
                try await Task.sleep(until: deadline, clock: .continuous)
                throw URLError(.timedOut)
            }
            group.addTask {
                for attempt in 1...3 {
                    try Task.checkCancellation()
                    do {
                        let response = try await send()
                        if response.http.value(forHTTPHeaderField: "x-voice-held-revision") != revision { return response }
                    } catch URLError.timedOut where retryTimeout && attempt < 3 {
                        // The POST may already have reached the daemon. Retry the identical encoded hold.
                    }
                    if attempt < 3 { try await Task.sleep(for: .milliseconds(250)) }
                }
                throw URLError(.timedOut)
            }
            defer { group.cancelAll() }
            guard let response = try await group.next() else { throw CancellationError() }
            return response
        }
    }
}

/// What one preview pass decodes: an unfinished phrase, or a whole hold so far.
protocol PreviewSnapshot {
    var onset: Int64 { get }
    var previewEndHostUs: Int64 { get }
}
extension Segment: PreviewSnapshot {
    var onset: Int64 { speechStartHostUs }
    var previewEndHostUs: Int64 { endedAtHostUs }
}

/// A hold's live preview: the phrases it has completed, then the one still open, under the hold's onset.
struct HeldPreview: PreviewSnapshot {
    let onset: Int64
    let completed: [Segment]
    let open: Segment?
    var previewEndHostUs: Int64 { (open ?? completed.last)?.previewEndHostUs ?? onset }
}

/// Decodes a hold for its live preview: each completed phrase once, and the open phrase on every
/// pass, so the words before a pause stay on screen and in the editor until the key is released.
@MainActor final class HeldPreviewText {
    // A hold only appends completed phrases, so each one keeps its position.
    private var completed: [String] = []

    func text(_ hold: HeldPreview, decode: (Segment) async throws -> String?) async throws -> String? {
        for phrase in hold.completed.dropFirst(completed.count) { completed.append(try await decode(phrase) ?? "") }
        var parts = Array(completed.prefix(hold.completed.count))
        if let open = hold.open { parts.append(try await decode(open) ?? "") }
        let text = parts.filter { !$0.isEmpty }.joined(separator: " ")
        return text.isEmpty ? nil : text
    }
}

/// Publishes live words for the phrase a snapshot holds. `firstPreviewReady` holds back an
/// utterance's first words, in the overlay and in a focused editor, until it returns true for that
/// utterance's snapshot; after that every later pass of the same utterance shows as before. The
/// audio heartbeat, the focus check and every final decode are unaffected by it.
@MainActor func runTranscriptPreview<Snapshot: PreviewSnapshot>(
    isRunning: @escaping () -> Bool, snapshot: @escaping () -> Snapshot?, pendingOnset: () -> Int64?,
    decode: @escaping (Snapshot) async throws -> String?,
    report: @escaping (String, Int64?, String?) async -> Bool,
    editorFocused: @escaping (Int64) async -> Bool = { _ in false },
    updateEditor: @escaping (Int64, String) async throws -> Void = { _, _ in },
    firstPreviewReady: @escaping (Snapshot) -> Bool = { _ in true },
    formFeed: @escaping () -> FormAudioFeed? = { nil },
    pause: () async -> Void = { try? await Task.sleep(for: .milliseconds(800)) }
) async {
    var decoding: (id: UUID, onset: Int64, task: Task<Void, Never>)?
    // The utterance whose first preview has passed the hold. A new onset is a new utterance.
    var released: Int64?
    defer { decoding?.task.cancel() }
    while !Task.isCancelled && isRunning() {
        if let segment = snapshot() {
            let onset = segment.onset
            // Renew capture independently of recognition, even while a slow decode is in flight.
            let overlay = await report("audio", onset, nil)
            let feed = formFeed()
            if feed != nil, let previous = decoding, previous.onset != onset {
                // Native inference can finish after cancellation. Give the new
                // capture a slot now and let the old task discard its result.
                previous.task.cancel()
                decoding = nil
            }
            if decoding == nil, !Task.isCancelled {
                let id = UUID()
                let task = Task { @MainActor in
                    defer { if decoding?.id == id { decoding = nil } }
                    let editor = await editorFocused(onset)
                    guard (editor || overlay || feed != nil), !Task.isCancelled else { return }
                    let displayReady = released == onset || firstPreviewReady(segment)
                    guard displayReady || feed != nil else { return }
                    guard let words = try? await decode(segment), !Task.isCancelled, isRunning(),
                          snapshot()?.onset == onset else { return }
                    // Released only once words reach a surface: a pass that decoded none, failed, or whose words
                    // neither the editor nor the overlay took leaves the utterance held, so a hold turned on
                    // later still waits for its voiced audio.
                    let hasWords = !words.allSatisfy(\.isWhitespace)
                    if hasWords, formFeed() === feed { feed?.words(words, onset: onset, atUs: segment.previewEndHostUs) }
                    guard displayReady else { return }
                    if editor {
                        do {
                            try await updateEditor(onset, words)
                            if hasWords && !Task.isCancelled { released = onset }
                        } catch {
                            guard !Task.isCancelled, !(error is CancellationError), (error as? URLError)?.code != .cancelled else { return }
                            fputs("Voice listener could not deliver a dictation preview.\n", stderr)
                        }
                    }
                    guard overlay, !Task.isCancelled else { return }
                    let tail = words.split(whereSeparator: { $0.isWhitespace }).suffix(100).joined(separator: " ")
                    if !tail.isEmpty, await report("words", onset, tail), !Task.isCancelled { released = onset }
                }
                decoding = (id, onset, task)
            }
        } else if let onset = pendingOnset() {
            _ = await report("audio", onset, nil)
        } else {
            _ = await report("ready", nil, nil)
        }
        await pause()
    }
}

/// A transcript that can stand for a whole capture. A hold's phrases decode separately and join into
/// one message, in spoken order; a phrase that decoded to nothing contributes no words.
protocol HoldTranscript: Encodable, Sendable {
    static func message(_ phrases: [(segment: Segment, transcript: Self?)]) -> Self?
}

/// Key-up can shorten the tail while recognition or the POST is in flight.
/// Keep each unchanged result, including failures, at its original audio offset.
@MainActor struct PhraseDecodes<Transcript: HoldTranscript> {
    private var results: [(endedAt: Int64, transcript: Transcript?, failed: Bool)] = []
    var hadFailure: Bool { results.contains { $0.failed } }

    mutating func message(_ phrases: [Segment], revision: String,
                          log: (String) -> Void = { fputs($0 + "\n", stderr) },
                          decode: (Int, Segment) async throws -> Transcript?) async throws -> Transcript? {
        results.removeLast(max(0, results.count - phrases.count))
        for (index, phrase) in phrases.enumerated() {
            try Task.checkCancellation()
            if index < results.count, results[index].endedAt == phrase.endedAt { continue }
            results.removeLast(results.count - index)
            do {
                let started = DispatchTime.now().uptimeNanoseconds
                let words = try await decode(index, phrase)
                // Inference can return normally after cancellation; a cancelled decode logs nothing.
                try Task.checkCancellation()
                let decodeMs = (DispatchTime.now().uptimeNanoseconds - started + 500_000) / 1_000_000
                let audioMs = max(0, (phrase.endedAtHostUs - phrase.startedAtHostUs + 500) / 1000)
                // Timing only, never words, so slow recognition under load shows in daemon.log apart
                // from a slow POST or daemon.
                log("Voice listener dictation event=phrase-decoded reason=decoded revision=\(revision)" +
                    " phraseIndex=\(index + 1) phrases=\(phrases.count) priority=\(speechDecodePriority.rawValue)" +
                    " audioMs=\(audioMs) decodeMs=\(decodeMs)")
                results.append((phrase.endedAt, words, false))
            } catch {
                try Task.checkCancellation()
                // Descriptions and userInfo can contain recognized words. Keep only identifiers.
                let nsError = error as NSError
                let domain = nsError.domain.wholeMatch(of: #/[A-Za-z0-9._-]{1,128}/#) == nil ? "unknown" : nsError.domain
                let duration = max(0, (phrase.endedAtHostUs - phrase.startedAtHostUs + 500) / 1000)
                log("Voice listener dictation event=phrase-failed reason=decode-failed revision=\(revision)" +
                    " phraseIndex=\(index + 1) phrases=\(phrases.count) audioMs=\(duration)" +
                    " errorDomain=\(domain) errorCode=\(nsError.code) errorType=\(type(of: error))")
                results.append((phrase.endedAt, nil, true))
            }
        }
        try Task.checkCancellation()
        return Transcript.message(zip(phrases, results).map { ($0, $1.transcript) })
    }
}

/// The one recognizer call a capture's decode makes, so a test can observe what each decode is
/// given. Its types are associated so this file builds without the speech model's module: the
/// lifecycle tests compile it against a stub recognizer.
protocol SegmentTranscriber {
    associatedtype Boosting
    associatedtype Transcript: HoldTranscript
    func transcribe(_ segment: Segment, boosting: Boosting?, separator: String?, wakeWord: String?, deferInboxRewrite: Bool) async throws -> Transcript?
}

@MainActor final class Capture {
    let revision: String
    var mic: Microphone?
    var conversation: ConversationDirective?
    var reference: [Float]?
    private(set) var jobEnded = false
    // Endpointing moves audio from the preview to the bounded segment stream. Keep
    // its starts until the grant returns, even if the decoder has already dequeued it.
    private var deferredOnsets: [Int64] = []
    private var pendingInterruption: Int64?
    private var waitingForGrant: CheckedContinuation<Bool, Never>?

    func dropOnset(_ onset: Int64, exceededLimit: Bool) {
        if pendingInterruption == onset { pendingInterruption = nil }
        deferredOnsets.removeAll { $0 == onset }
        daemon.settleSpeech(onset, revision: revision, exceededLimit: exceededLimit)
    }

    func consumeSegments(_ segments: AsyncStream<Segment>, deliver: (Segment) async -> Void) async {
        for await segment in segments {
            if Task.isCancelled { return }
            if conversation?.overlap != nil {
                // Both a local stop and a natural finish need an issued capture grant.
                // The single consumer holds the original segment without copying it.
                let resumed = await withCheckedContinuation { waitingForGrant = $0 }
                guard resumed, !Task.isCancelled else { return }
            }
            await deliver(segment)
        }
    }

    // A silent multipart directive can preserve an existing tap, never open one.
    func holdsBetweenParts(_ next: Directive, player: Playback) -> Bool {
        guard !next.capture, next.speak == nil, let call = next.conversation, let overlap = call.overlap,
              let current = conversation, current.generation == call.generation,
              current.overlap?.job == overlap.job, current.overlap?.part == overlap.part,
              revision == overlap.grant, mic?.isRunning == true else { return false }
        return player.waitingForPart(job: overlap.job, after: overlap.part) || jobEnded
    }

    // Keep the same tap, detector history and pending decode across one job's parts.
    func continuePlayback(_ next: ConversationDirective) -> Bool {
        guard let current = conversation, current.generation == next.generation,
              let old = current.overlap, let overlap = next.overlap, overlap.grant == revision,
              old.job == overlap.job, overlap.part == old.part || overlap.part == old.part + 1 else { return false }
        conversation = next
        return true
    }

    func playbackBegan(job: String, receipt: PhysicalPlayback) {
        guard let call = conversation, call.generation == receipt.generation,
              let overlap = call.overlap, overlap.job == job, overlap.part == receipt.part,
              overlap.grant == revision, receipt.grant == revision, let samples = reference else { return }
        mic?.playback(samples, startedUs: receipt.startedUs)
        reference = nil
    }

    func playbackFinished(_ receipt: PhysicalPlayback, boundary: PlaybackBoundary) {
        guard receipt.grant == revision, receipt.generation == conversation?.generation else { return }
        switch boundary {
        case .awaitingPart, .jobEnded:
            guard let finish = receipt.finishedUs else { return }
            mic?.stopped(at: finish)
            if case .jobEnded = boundary { jobEnded = true }
        case .interrupted(let stop):
            // In a gap the audible finish was already delivered by awaitingPart.
            if let stopped = receipt.stoppedUs { mic?.stopped(at: stopped) }
            jobEnded = true
            if stop.onsetUs == pendingInterruption {
                pendingInterruption = nil
                daemon.interruptedSpeech(stop.onsetUs, revision: revision)
            }
        }
    }

    // Speech can start on the last syllable but be confirmed after the player ends.
    // Keep the tap and defer this start until the daemon returns the same grant.
    func overlapOnset(_ onset: Int64, player: Playback) -> Bool {
        guard let permit = conversation?.overlap else {
            daemon.startSpeech(onset, revision: revision)
            return true
        }
        if pendingInterruption != nil || jobEnded {
            deferredOnsets.append(onset)
            return true
        }
        guard permit.grant == revision else { return false }
        // The player can confirm synchronously inside interrupt or on a later callback.
        pendingInterruption = onset
        guard player.interrupt(permit.job, grant: permit.grant, onsetUs: onset) else {
            pendingInterruption = nil
            return false
        }
        return true
    }

    var previewTask: Task<Void, Never>?
    private(set) var formFeed: FormAudioFeed?
    let direct: Bool
    var decoding: Task<Void, Never>?
    var localReleaseUs: Int64?
    var releasedAt: Int64?
    /// A hold the daemon stopped authorizing while its key was down, ended there so that what it heard
    /// still posts. The daemon refuses it and keeps the words in Recently heard.
    var endedByChange = false
    var releasedSegments: [Segment] = []
    /// The Always-on phrase a spoken reply ended before its pause. Its words may be half a sentence, so
    /// the daemon keeps them in Recently heard and never routes them.
    private(set) var cutOffOnset: Int64?
    var onInputClosed: (() -> Void)?
    /// Follows live directive edits, like the end-of-speech delay.
    var separator: String?
    /// The wake word in force, or nil while none is required. Follows live edits.
    var wakeWord: String?
    /// The first-preview hold in force for this Always-on capture, or nil for none. Follows live edits.
    var firstPreviewVoicedMs: Int?
    /// The custom words in force. Follows live edits: the next decode primes the new list.
    var vocabulary: [VocabularyWord] = []

    func updateFormFeed(_ stream: String?) {
        if formFeed?.stream == stream { return }
        formFeed?.finish()
        formFeed = nil
        guard let stream else { mic?.installFormFeed(nil); return }
        let feed = FormAudioFeed(stream: stream, held: held)
        formFeed = feed
        mic?.installFormFeed(feed)
        Task { [daemon, revision, samples = feed.samples, weak feed] in
            for await sample in samples {
                await feed?.report(sample) { await daemon.reportFormActivity($0, revision: revision) }
            }
        }
    }

    let daemon: Daemon
    /// A push-to-talk hold: one message, which a discard reports to Recently heard.
    let held: Bool
    /// The direct pipe edge that opened this hold, kept so a pre-playback speaker revocation can
    /// promote it into pending-reopen while the key remains physically held.
    let holdEdge: HoldEdge?
    /// The key press for a direct hold, or when the microphone opened for any other capture.
    let openedAtUs: Int64
    /// Whether the microphone reported any speech onset in this capture. The audio tap sets it, inside
    /// the microphone's lock, and a discard reads it on the main actor, so one lock guards both.
    let speechHeard = SpeechFlag()
    var heardSpeech: Bool { speechHeard.isSet }
    /// The phrases a released capture still holds for decoding or posting.
    var pendingPhrases = 0
    /// An upload of this capture is in flight: it may already have reached the daemon.
    var posting = false

    init(_ revision: String, daemon: Daemon, direct: Bool = false, held: Bool = false, openedAtUs: Int64 = uptimeUs(),
         holdEdge: HoldEdge? = nil) {
        self.direct = direct
        self.revision = revision
        self.daemon = daemon
        self.held = held
        self.holdEdge = holdEdge
        self.openedAtUs = openedAtUs
    }

    /// The phrases this capture holds now: those the open hold has completed or started, or a
    /// released capture's buffered ones.
    var phrases: Int {
        if let hold = mic?.heldPreview { return hold.completed.count + (hold.open == nil ? 0 : 1) }
        return max(pendingPhrases, releasedSegments.count)
    }

    /// Whether the key went up for this capture, including a key-up past the hold limit.
    var keyReleased: Bool { releasedAt != nil || localReleaseUs != nil }

    /// How long the key was held, or has been held so far.
    var holdMs: Int64 {
        ((localReleaseUs ?? releasedAt.map { $0 * 1000 } ?? uptimeUs()) - openedAtUs) / 1000
    }

    /// Applies a directive edit to this open Always-on capture without closing the microphone, when
    /// the directive still authorizes it: the new end-of-speech delay, separator word and wake word take
    /// effect for speech that has not been decoded yet, and the first-preview hold from the next
    /// preview pass. Returns false when the capture must reopen.
    func applyLiveEdit(captureRevision: String?, held: Bool, endOfSpeechMs: Int, separator: String?,
                       wakeWord: String? = nil, firstPreviewVoicedMs: Int?, vocabulary: [VocabularyWord]? = nil, conversation next: ConversationDirective? = nil) -> Bool {
        guard !held, let captureRevision, captureRevision == revision, let mic, mic.isRunning,
              next?.overlap == nil, conversation?.generation == next?.generation else { return false }
        conversation = next
        for onset in deferredOnsets { daemon.startSpeech(onset, revision: revision) }
        deferredOnsets.removeAll()
        waitingForGrant?.resume(returning: true)
        waitingForGrant = nil
        mic.updateEndOfSpeechMs(endOfSpeechMs)
        self.separator = separator
        self.wakeWord = wakeWord
        self.firstPreviewVoicedMs = firstPreviewVoicedMs
        self.vocabulary = vocabulary ?? []
        return true
    }

    /// Whether an Always-on phrase holds enough voiced audio for its first preview under the hold in force now.
    func firstPreviewReady(_ phrase: Segment) -> Bool {
        guard let hold = firstPreviewVoicedMs, hold > 0 else { return true }
        return phrase.voicedSamples >= hold * 16
    }

    /// Decodes with the current separator and wake word. A hold keeps both versions for the daemon's check on the joined text.
    func transcribe<T: SegmentTranscriber>(_ segment: Segment, using recognizer: T,
                                           boosting: T.Boosting?) async throws -> T.Transcript? {
        let (separator, wakeWord, held) = (separator, wakeWord, held)
        return try await atSpeechDecodePriority {
            try await recognizer.transcribe(segment, boosting: boosting, separator: separator, wakeWord: wakeWord, deferInboxRewrite: held)
        }
    }

    private func stopPreview() {
        guard let previewTask else { return }
        previewTask.cancel()
        self.previewTask = nil
        if direct {
            Task { [daemon, revision] in _ = await daemon.reportPreview("closed", revision: revision) }
        }
    }

    func release(at time: Int64) {
        guard releasedAt == nil else { return }
        stopPreview()
        releasedAt = time
        mic?.whenCaptured(through: time) { [weak self] in
            self?.finishReleasedInput()
        }
    }

    func finishReleasedInput(handoff: Bool = false) {
        guard let releasedAt, let mic else { return }
        releasedSegments = mic.stop(releasedAt: releasedAt, handoff: handoff)
        formFeed?.finish()
        daemon.closeSpeech(revision: revision, keeping: releasedSegments)
        self.mic = nil
        onInputClosed?()
        onInputClosed = nil
    }

    /// Whether this is an ordinary Always-on capture holding speech the daemon has not received. A
    /// conversation capture drains its own turns (`pauseForPlayback`), so it is never counted.
    var openSpeech: Int { held || conversation != nil ? 0 : daemon.openSpeech(revision: revision) }

    /// Closes the microphone of an Always-on capture for a spoken reply, keeping what was already said:
    /// the phrases that ended still decode and post, and the one the reply cut off posts marked as such.
    /// The tap is closed when this returns, so nothing captured here can hear the reply.
    func finishSpeech(at timeUs: Int64) {
        guard let mic, releasedAt == nil else { return }
        stopPreview()
        let end = timeUs / 1000
        releasedAt = end
        // Phrases that already ended stay in the microphone's stream. This is only the open one. Without
        // enough audio to make a segment, its onset settles once the stream has been decoded.
        releasedSegments = mic.stop(releasedAt: end, handoff: true)
        cutOffOnset = releasedSegments.last?.speechStartHostUs
        // A form answer that ended keeps its place until its words arrive. An unfinished one is retired.
        if cutOffOnset != nil { formFeed?.interrupt() }
        formFeed?.finish()
        self.mic = nil
    }

    func cancel() {
        onInputClosed = nil
        stopPreview()
        decoding?.cancel()
        pendingInterruption = nil
        deferredOnsets.removeAll()
        waitingForGrant?.resume(returning: false)
        waitingForGrant = nil
        mic?.stop()
        formFeed?.interrupt()
        formFeed?.finish()
        daemon.closeSpeech(revision: revision)
        mic = nil
        releasedSegments.removeAll()
    }
}

struct HelloRetryPolicy {
    var timeout: TimeInterval = 15
    var heartbeatInterval: Duration = .seconds(10)
    var maxConsecutiveFailures: Int = 4
    var initialBackoff: Duration = .milliseconds(500)
    var maxBackoff: Duration = .seconds(4)
    var playbackDeferCap: Duration = .seconds(30)
}

@MainActor final class Listener {
    typealias OpenInput = @MainActor (String, Bool, Int, CaptureLimit, ConversationDirective?, @escaping (Int64) -> Void, @escaping SegmentDropped,
                           @escaping @MainActor (Microphone) -> Void) throws -> Microphone
    let daemon: Daemon
    private let microphonePermission: () -> String
    private let qualifiedRoute: () -> ConversationCapability?
    private let player: SpeechPlayer?
    private let helloPolicy: HelloRetryPolicy
    private let speechLeaseLimitUs: (CaptureLimit) -> Int64
    private let holdPipeEnabled: Bool
    private let assumeRecognizerReady: Bool
    private let openInput: OpenInput
    var logDictationEvent: @MainActor (String, String, String?, Int64?, Int?, Bool?) -> Void = {
        logDictation($0, reason: $1, revision: $2, holdMs: $3, phrases: $4, released: $5)
    }

    init(daemon: Daemon = Daemon(), qualifiedRoute: @escaping () -> ConversationCapability? = Microphone.qualifiedRoute,
         microphonePermission: @escaping () -> String = permission,
         player: SpeechPlayer? = nil,
         helloPolicy: HelloRetryPolicy = HelloRetryPolicy(),
         speechLeaseLimitUs: @escaping (CaptureLimit) -> Int64 = SpeechLease.limitUs,
         holdPipeEnabled: Bool = hasHoldPipe,
         assumeRecognizerReady: Bool = false,
         openInput: @escaping OpenInput = { selection, held, delay, limit, conversation, start, drop, stop in
             try Microphone(selection: selection, held: held, endOfSpeechMs: delay, limit: limit, conversation: conversation, onSpeechStart: start,
                            onSegmentDropped: drop, onStopped: stop)
         }) {
        self.daemon = daemon
        self.microphonePermission = microphonePermission
        self.qualifiedRoute = qualifiedRoute
        self.player = player
        self.helloPolicy = helloPolicy
        self.speechLeaseLimitUs = speechLeaseLimitUs
        self.holdPipeEnabled = holdPipeEnabled
        self.assumeRecognizerReady = assumeRecognizerReady
        self.openInput = openInput
    }
    var recognizer: Recognizer?
    /// Not private so a test can put a capture in place without the run loop, which needs a recognizer.
    var current: Capture? { didSet { dictationChanged() } }
    private var draining: [Capture] = [] { didSet { dictationChanged() } }
    /// Whether the daemon was last confirmed to have received that dictation, and Always-on speech, was open.
    private(set) var reported = (held: false, speech: false)
    /// The observation currently in flight to `/voice/listener/dictation`, preventing duplicate POSTs
    /// across immediate `current`/`draining` transitions while still updating `reported` only on HTTP 200.
    private var pendingDictationReport: (seq: Int, held: Bool, speech: Bool)?
    private var speechLease = SpeechLease()
    private var speechLeaseEnd: Task<Void, Never>?

    private func wakeDirectivePoll() { directivePoll?.cancel() }

    /// The daemon defers a spoken reply while dictation or Always-on speech is open. Tell it at once
    /// when either changes.
    func dictationChanged() {
        let opened = speechLease.openedUs
        var count = DictationCount(held: heldDictation, speech: speechLease.count(openSpeech, at: uptimeUs(), limitUs: speechLeaseUs),
                                   seq: dictationSeq)
        if speechLease.openedUs != opened {
            speechLeaseEnd?.cancel()
            // Nothing else runs when the lease ends: speech that never settles changes no count.
            speechLeaseEnd = speechLease.openedUs == nil ? nil : Task { [weak self, limit = speechLeaseUs] in
                try? await Task.sleep(for: .microseconds(limit))
                guard !Task.isCancelled else { return }
                self?.dictationChanged()
            }
        }
        let desired = (held: count.held > 0, speech: count.speech > 0)
        let target = pendingDictationReport.map { (held: $0.held, speech: $0.speech) } ?? reported
        guard desired.held != target.held || desired.speech != target.speech else { return }
        dictationSeq += 1
        let seq = dictationSeq
        count.seq = seq
        pendingDictationReport = (seq: seq, held: desired.held, speech: desired.speech)
        daemon.reportDictation(count) { [weak self] succeeded in
            guard let self else { return }
            if succeeded {
                self.reported = desired
            }
            if self.pendingDictationReport?.seq == seq {
                self.pendingDictationReport = nil
            }
        }
    }

    private var speechLeaseUs: Int64 { speechLeaseLimitUs(activeLimit ?? captureLimit) }

    /// Always-on phrases begun and not settled, those a spoken reply left decoding or posting included.
    private var openSpeech: Int {
        (current?.openSpeech ?? 0) + draining.reduce(0) { $0 + ($1 === current ? 0 : $1.openSpeech) }
    }

    /// Counts the open-to-settled changes reported, so the daemon can drop an older observation.
    private var dictationSeq = 0
    private var directivePoll: Task<Daemon.Response, Error>?
    private var pendingHello: Task<Void, Error>?
    private var hasAttemptedInitialHello = false
    private var captureLimit = CaptureLimit.legacy
    /// The limit the newest capture opened with, when its directive set one.
    private var activeLimit: CaptureLimit?

    private var alignment: Task<Void, Never>?
    private var unalignedAudio: (id: String, part: Int, wav: Data)?

    private func alignmentRecognizer(part: Int?) -> Recognizer? {
        guard let recognizer, PlaybackAlignment.allowed(cpuOnly: recognizer.cpuOnly, part: part,
                                                        busy: current != nil || !draining.isEmpty) else { return nil }
        return recognizer
    }

    // Both recognition passes share one WAV and one job. A later fetch
    // cancels this task, including a pending upload or recovery pass.
    private func alignPlayback(id: String, part: Int) {
        guard let audio = unalignedAudio, audio.id == id, audio.part == part else { return }
        unalignedAudio = nil
        guard alignmentRecognizer(part: nil) != nil else { return }
        alignment = Task { [weak self, daemon] in
            var prefix: [PlaybackWord] = []
            var alignment = PlaybackAlignment()
            for recovery in [false, true] {
                guard !Task.isCancelled, let recognizer = self?.alignmentRecognizer(part: nil) else { return }
                guard let decoded = try? await recognizer.playbackWords(audio.wav, recovery: recovery, alignment: &alignment),
                      let words = PlaybackAlignment.extending(prefix, with: decoded) else { continue }
                let timings = PlaybackTimings(part: part, words: words)
                guard let match = await Self.sendTimings(timings, id: id, daemon: daemon),
                      (0...words.count).contains(match.matchedWords) else { return }
                prefix = Array(words.prefix(match.matchedWords))
                alignment.reference = match.reference ?? []
            }
        }
    }

    // A transport retry resends the same report. Only a confirmed partial
    // match requests a fresh decode of an already uploaded result.
    private static func sendTimings(_ timings: PlaybackTimings, id: String, daemon: Daemon) async -> TimingMatch? {
        guard let body = try? JSONEncoder().encode(timings) else { return nil }
        for attempt in 0...1 {
            guard !Task.isCancelled else { return nil }
            do {
                let response = try await daemon.request("voice/speech/jobs/\(id)/events", body: body, timeout: 0.4, allowObsolete: true)
                guard response.http.statusCode == 200,
                      let match = try? JSONDecoder().decode(TimingMatch.self, from: response.data), !match.complete else { return nil }
                return match
            } catch Daemon.ServiceError.http(let status) where status < 500 {
                return nil
            } catch {
                if attempt == 0 { try? await Task.sleep(for: .milliseconds(50)) }
            }
        }
        return nil
    }

    lazy var playback = Playback(player: player ?? MacSpeechPlayer(), fetchPart: { [weak self, daemon] id, part in
        var query = part.map { [URLQueryItem(name: "part", value: String($0))] } ?? []
        let requestTimings = self?.alignmentRecognizer(part: part) != nil
        if requestTimings { query.append(URLQueryItem(name: "timings", value: "1")) }
        let audio = try await daemon.request("voice/speech/jobs/\(id)/audio", query: query)
        try Task.checkCancellation()
        if let batch = self?.current, batch.conversation?.overlap?.job == id {
            batch.reference = try Recognizer.playbackReference(audio.data)
        }
        self?.alignment?.cancel()
        self?.unalignedAudio = nil
        if requestTimings {
            self?.unalignedAudio = (id, part ?? 1, audio.data)
            if audio.http.value(forHTTPHeaderField: "X-Mission-Caption-Timing") == "1" {
                self?.alignPlayback(id: id, part: part ?? 1)
            }
        }
        return audio.data
    }, report: { [weak self, daemon] id, event in
        if event.type == "ended", self?.unalignedAudio?.id == id { self?.unalignedAudio = nil }
        // Report the stop immediately. Alignment can still correct the fading
        // caption until the next fetch cancels it or the daemon expires it.
        _ = try await daemon.reportPlayback(id, event)
    }, reportPart: { [weak self, daemon] id, receipt in
        if self?.unalignedAudio?.id == id, self?.unalignedAudio?.part == receipt.part { self?.unalignedAudio = nil }
        _ = try await daemon.reportPart(id, receipt)
    })
    private var speech: SpeechHello? { daemon.speechInstance.map { _ in SpeechHello() } }

    func hello(timeout: TimeInterval? = nil) async throws {
        let previous = pendingHello
        let send = Task {
            _ = await previous?.result
            try Task.checkCancellation()
            let isFirst = !self.hasAttemptedInitialHello
            self.hasAttemptedInitialHello = true
            try await sendHello(first: isFirst, timeout: timeout)
        }
        pendingHello = send
        try await withTaskCancellationHandler {
            try await send.value
        } onCancel: {
            send.cancel()
        }
    }

    /// Sends `hello()` using `helloPolicy`'s bounded exponential backoff on transient transport
    /// failures. Non-retryable rejections (HTTP 401/404/409, TLS/decode errors) and cancellation
    /// propagate immediately without retrying.
    func helloWithRetry(
        sleep: @escaping @MainActor (Duration) async throws -> Void = { try await Task.sleep(for: $0) }
    ) async throws {
        var consecutiveFailures = 0
        var backoff = helloPolicy.initialBackoff
        while true {
            try Task.checkCancellation()
            do {
                try await hello(timeout: helloPolicy.timeout)
                return
            } catch where Daemon.isCancellation(error) {
                throw error
            } catch where Daemon.isRetryableTransportError(error) {
                consecutiveFailures += 1
                if consecutiveFailures >= helloPolicy.maxConsecutiveFailures {
                    throw error
                }
                if consecutiveFailures > 1 {
                    backoff = min(helloPolicy.maxBackoff, backoff * 2)
                }
                try await sleep(backoff)
            }
        }
    }

    private func runHelloWithinDeadline(timeout: TimeInterval, deadline: ContinuousClock.Instant) async throws {
        let remaining = ContinuousClock.now.duration(to: deadline)
        guard remaining > .zero else { throw URLError(.timedOut) }
        try await withThrowingTaskGroup(of: Void.self) { group in
            group.addTask { @MainActor in
                try await self.hello(timeout: timeout)
            }
            group.addTask {
                try await Task.sleep(for: remaining)
                throw URLError(.timedOut)
            }
            defer { group.cancelAll() }
            try await group.next()
        }
    }

    /// Runs the periodic `hello()` heartbeat with bounded exponential backoff on transient daemon
    /// stalls and defers fatal exit while audio playback is active, strictly bounded by
    /// `helloPolicy.playbackDeferCap`.
    func runHeartbeat(
        sleep: @escaping @MainActor (Duration) async throws -> Void = { try await Task.sleep(for: $0) },
        onFatalFailure: @escaping @MainActor (Error) async -> Void
    ) async {
        var consecutiveFailures = 0
        var backoff = helloPolicy.initialBackoff
        var playbackDeferDeadline: ContinuousClock.Instant?
        var deferredError: Error?
        while !Task.isCancelled {
            var wait = consecutiveFailures == 0 ? helloPolicy.heartbeatInterval : backoff
            if let deadline = playbackDeferDeadline {
                let remaining = ContinuousClock.now.duration(to: deadline)
                if remaining <= .zero {
                    await onFatalFailure(deferredError ?? URLError(.timedOut))
                    return
                }
                wait = min(wait, remaining)
            }
            do { try await sleep(wait) }
            catch { return }
            if Task.isCancelled { return }
            let requestTimeout: TimeInterval
            if let deadline = playbackDeferDeadline {
                let remaining = ContinuousClock.now.duration(to: deadline)
                if remaining <= .zero {
                    await onFatalFailure(deferredError ?? URLError(.timedOut))
                    return
                }
                let seconds = Double(remaining.components.seconds) + Double(remaining.components.attoseconds) / 1e18
                requestTimeout = min(helloPolicy.timeout, max(0.01, seconds))
            } else {
                requestTimeout = helloPolicy.timeout
            }
            do {
                if let deadline = playbackDeferDeadline {
                    try await runHelloWithinDeadline(timeout: requestTimeout, deadline: deadline)
                } else {
                    try await hello(timeout: requestTimeout)
                }
                consecutiveFailures = 0
                backoff = helloPolicy.initialBackoff
                playbackDeferDeadline = nil
                deferredError = nil
            } catch where Daemon.isCancellation(error) {
                return
            } catch where Daemon.isRetryableTransportError(error) {
                consecutiveFailures += 1
                if consecutiveFailures < helloPolicy.maxConsecutiveFailures {
                    if consecutiveFailures > 1 {
                        backoff = min(helloPolicy.maxBackoff, backoff * 2)
                    }
                    continue
                }
                if playing {
                    let deadline = playbackDeferDeadline ?? (ContinuousClock.now + helloPolicy.playbackDeferCap)
                    playbackDeferDeadline = deadline
                    deferredError = error
                    if ContinuousClock.now.duration(to: deadline) > .zero {
                        backoff = min(helloPolicy.maxBackoff, backoff * 2)
                        continue
                    }
                }
                await onFatalFailure(error)
                return
            } catch {
                await onFatalFailure(error)
                return
            }
        }
    }

    private func sendHello(first: Bool, timeout: TimeInterval? = nil) async throws {
        let status = microphonePermission()
        if status != "granted" { close(.microphonePermission); await daemon.drainSpeechFinishes() }
        if first && status == "not-determined" {
            fputs("Microphone access is undetermined for the launching app. Run the listener from a terminal app that already has microphone access.\n", stderr)
        }
        if capability != nil && qualifiedRoute()?.route != capability?.route {
            capability = nil
            close(.inputStopped)
        }
        let body = Hello(interruption: capability, speech: speech, modelLoaded: recognizer != nil, primingAvailable: recognizer?.ctc != nil, microphone: status)
        defer {
            if status == "denied" {
                fputs("Microphone access denied by macOS.\n", stderr)
                exit(2)
            }
        }
        struct Welcome: Decodable { let `protocol`: String? }
        let (data, response): Daemon.Response
        do {
            (data, response) = try await daemon.request("voice/listener/hello", body: JSONEncoder().encode(body), timeout: timeout ?? helloPolicy.timeout)
        } catch URLError.timedOut where armed != nil {
            // Keep the pipe grant and let the next scheduled heartbeat renew it.
            return
        }
        try daemon.applyCaptureChallenge(response.value(forHTTPHeaderField: "x-voice-capture-lock"))
        let version = try JSONDecoder().decode(Welcome.self, from: data).protocol
        let limit = CaptureLimit(daemonProtocol: version)
        // Wait for the peer's minor before sending new fields to an older, strict hello parser.
        if let version, version.hasPrefix("4."), (Int(version.dropFirst(2)) ?? 0) >= 5,
           status == "granted", daemon.speechInstance != nil {
            capability = qualifiedRoute()
        } else {
            capability = nil
        }
        if captureLimit != limit {
            close(.protocolChange)
            wakeDirectivePoll()
            captureLimit = limit
        }
        if first && limit == .legacy {
            fputs("This daemon supports 30-second voice capture. Update the daemon for longer messages and capture-limit notices.\n", stderr)
        }
    }

    private var capability: ConversationCapability?
    private var armed: Directive?
    /// The hold grant armed now, if any.
    var armedHold: LocalHoldGrant? { armed?.localHold }
    /// Whether a spoken reply holds the speaker.
    var playing: Bool { playback.busy }
    /// Push-to-talk dictation not yet settled: a hold whose microphone is open, and every released hold
    /// still decoding or posting. The daemon hands no spoken reply over while any is open.
    private var heldDictation: Int { (current?.held == true && current?.mic != nil ? 1 : 0) + draining.filter(\.held).count }
    /// Everything said that the daemon has not received. An Always-on microphone stays open between
    /// messages, so only a phrase begun and not yet settled counts for it: silence holds no reply back.
    var dictationOpen: DictationCount {
        // Only `dictationChanged` starts the lease, because it also schedules its end.
        var lease = speechLease
        return DictationCount(held: heldDictation, speech: lease.count(openSpeech, at: uptimeUs(), limitUs: speechLeaseUs), seq: dictationSeq)
    }
    private var unarmedPress: HoldEdge?
    /// The unarmed press came while a spoken reply played, or was promoted from an active direct hold
    /// revoked for a spoken reply. It waits for the reply to stop and the next grant to arm.
    private var pressDuringPlayback = false
    /// A promoted direct press that already opened once under an earlier grant and may reopen under a
    /// replacement grant without triggering `.stalePress` against `latestPress`.
    private var reopenPress: Int64?
    /// Loss reason reported if `unarmedPress` is released before the speaker is free.
    private var deferredPressLoss: DictationLoss = .playbackBusy
    private var deadline: Task<Void, Never>?
    private var latestPress: Int64 = -1

    private func clearDeferredPress() {
        unarmedPress = nil
        pressDuringPlayback = false
        reopenPress = nil
        deferredPressLoss = .playbackBusy
    }

    /// Logs a discarded or ignored hold and, when it held speech or was a press the operator made,
    /// reports it to the daemon so Recently heard says why. Never the words.
    private func report(_ loss: DictationLoss, event: String, revision: String?, holdMs: Int64, phrases: Int,
                        released: Bool, notice: Bool) {
        logDictationEvent(event, loss.rawValue, revision, holdMs, phrases, released)
        guard notice, loss != .shutdown, loss != .stalePress else { return }
        daemon.reportDrop(DictationDrop(reason: loss, released: released, holdMs: holdMs, phrases: phrases), revision: revision)
    }

    /// Cancels a capture and says so. A push-to-talk hold that heard speech is a lost message.
    /// Always-on capture closes for every spoken reply: only one that heard speech is logged.
    private func discard(_ batch: Capture, _ loss: DictationLoss, event: String) {
        if batch.held || batch.heardSpeech {
            report(loss, event: event, revision: batch.revision, holdMs: batch.holdMs, phrases: batch.phrases,
                   released: batch.keyReleased, notice: batch.held && batch.heardSpeech)
        }
        batch.cancel()
    }

    private func ignorePress(_ edge: HoldEdge, _ loss: DictationLoss, revision: String?) {
        report(loss, event: "press-ignored", revision: revision, holdMs: (uptimeUs() - edge.press) / 1000, phrases: 0,
               released: false, notice: true)
    }

    func handle(_ edge: HoldEdge) {
        guard let armed, let grant = armed.localHold else {
            if edge.action == .start && microphonePermission() == "granted" {
                // A press during a spoken reply interrupts it: the daemon stops the reply, then arms
                // this press, and the microphone opens for it.
                unarmedPress = edge
                pressDuringPlayback = playback.busy
                reopenPress = nil
                deferredPressLoss = .playbackBusy
                if playback.busy {
                    logDictationEvent("press-deferred", DictationLoss.playbackBusy.rawValue, nil, 0, 0, false)
                }
            } else if edge.action == .start {
                ignorePress(edge, .microphonePermission, revision: nil)
            } else if unarmedPress?.session == edge.session && unarmedPress?.press == edge.press {
                // Released before the speaker was free: nothing was captured for this press.
                if pressDuringPlayback { ignorePress(edge, deferredPressLoss, revision: nil) }
                clearDeferredPress()
            }
            return
        }
        guard edge.session == grant.session else {
            // The desktop and the daemon disagree on whose hold this is: nothing opens, so say so.
            if edge.action == .start {
                logDictationEvent("press-ignored", "other-session", nil, 0, 0, false)
            }
            return
        }
        // Match the host watchdog, including a host that predates configurable capture.
        let maxHoldUs = Int64(grant.holdLimitMs ?? 120_000) * 1000
        guard maxHoldUs > 0 else { return }
        let revision = "\(grant.grant):\(edge.press)"
        switch edge.action {
        case .start:
            let now = hostTimeUs()
            let reopening = reopenPress == edge.press
            let hasRecognizer = recognizer != nil || assumeRecognizerReady
            let loss: DictationLoss? = edge.press < 0 || edge.press > now || (edge.press <= latestPress && !reopening) ? .stalePress
                : now - edge.press >= maxHoldUs ? .holdLimit : !hasRecognizer ? .noRecognizer
                : playback.busy ? .playbackBusy : microphonePermission() != "granted" ? .microphonePermission : nil
            if let loss {
                ignorePress(edge, loss, revision: revision)
                return
            }
            if reopening { reopenPress = nil }
            // Free the previous tap immediately. Its buffered audio still decodes in release order.
            draining.last?.finishReleasedInput(handoff: true)
            latestPress = max(latestPress, edge.press)
            if let current { discard(current, .directiveChange, event: "hold-cancelled") }
            deadline?.cancel()
            do { try openCapture(armed, held: true, duration: 800, captureRevision: revision, recognizer: recognizer, direct: true,
                                 openedAtUs: edge.press, holdEdge: edge) }
            catch {
                fputs("Voice listener could not open the selected push-to-talk input.\n", stderr)
                current?.cancel()
                current = nil
                return
            }
            deadline = Task {
                try? await Task.sleep(for: .microseconds(maxHoldUs - (now - edge.press)))
                guard !Task.isCancelled, let current, current.revision == revision else { return }
                discard(current, .holdLimit, event: "hold-cancelled")
                self.current = nil
            }
        case .cancel, .release:
            guard let batch = current, batch.revision == revision else { return }
            deadline?.cancel()
            guard edge.action == .release, let end = edge.release, end > edge.press else {
                current = nil
                discard(batch, .desktopCancel, event: "hold-cancelled")
                return
            }
            guard end - edge.press < maxHoldUs else {
                current = nil
                batch.localReleaseUs = end
                discard(batch, .holdLimit, event: "hold-cancelled")
                return
            }
            endDirectHold(batch, at: end)
        }
    }

    /// Ends a direct hold at `end` (host microseconds): its key-up, or the moment its grant was withdrawn.
    /// The capture then decodes and posts what it heard through `end`.
    private func endDirectHold(_ batch: Capture, at end: Int64) {
        latestPress = max(latestPress, end)
        batch.localReleaseUs = end
        // Into `draining` before leaving `current`: open dictation never reads zero between the two.
        enqueueDraining(batch)
        if current === batch { current = nil }
        batch.release(at: end / 1000)
    }

    /// Queues a hold that stopped listening to decode and post, behind at most seven others: a ninth
    /// evicts the oldest with its notice, so decoding that falls behind never grows the queue.
    private func enqueueDraining(_ batch: Capture) {
        if draining.count >= 8 {
            // An upload already in flight may have arrived: say delivery is unconfirmed, not unsent.
            let evicted = draining.removeFirst()
            discard(evicted, evicted.posting ? .postFailed : .queueFull, event: "decode-cancelled")
        }
        draining.append(batch)
    }

    /// The reasons a hold still open that heard speech is ended and posted rather than discarded: a
    /// change the operator did not make by releasing the key, which still leaves its audio intact.
    /// Shutdown, a lost microphone permission and the hold limit still discard it.
    private static let endsHoldKeepingSpeech: Set<DictationLoss> = [.directiveChange, .speechToPlay, .playbackBusy]

    /// Ends capture. A hold still open is discarded, since its microphone must close, unless it heard
    /// speech and `reason` is in `endsHoldKeepingSpeech`: then it ends there and posts. A released hold keeps
    /// decoding and posting for every reason but shutdown and a lost microphone permission, because
    /// its audio is already captured and nothing it does can hear a spoken reply.
    func close(_ reason: DictationLoss = .shutdown) { closeCapture(reason, keepSpeech: true) }

    /// `close`, but `keepSpeech` false discards an open hold even for a reason that would keep it: the
    /// daemon said stop listening.
    private func closeCapture(_ reason: DictationLoss, keepSpeech: Bool) {
        armed = nil
        // A press that interrupted a reply outlives the reply's own closes, until a grant serves it.
        if !keepSpeech || !(pressDuringPlayback && (reason == .speechToPlay || reason == .playbackBusy)) {
            clearDeferredPress()
        }
        deadline?.cancel()
        if let current {
            let preserveDirectHold = keepSpeech && (reason == .speechToPlay || reason == .playbackBusy) &&
                current.direct && !current.keyReleased && !current.heardSpeech && current.holdEdge != nil &&
                microphonePermission() == "granted"
            if keepSpeech, Self.endsHoldKeepingSpeech.contains(reason), current.held, current.heardSpeech, !current.keyReleased,
               microphonePermission() == "granted" {
                // The daemon withdrew this hold's grant, or a spoken reply needs the speaker, while the key
                // was down. What was said is already captured: end the hold here and post it under its own
                // revision. The daemon refuses it and keeps the words in Recently heard, where they can be resent.
                // Do not reopen this press afterwards, or a later fragment could deliver without its opening words.
                current.endedByChange = true
                let end = hostTimeUs()
                if current.direct {
                    endDirectHold(current, at: end)
                } else {
                    enqueueDraining(current)
                    self.current = nil
                    current.release(at: end / 1000)
                }
                logDictationEvent("hold-ended", reason.rawValue, current.revision, current.holdMs, current.phrases, false)
            } else if keepSpeech, reason == .speechToPlay || reason == .playbackBusy, finishSpeech(current, reason) {
                // The reply took the speaker from an Always-on capture: see `finishSpeech`.
            } else {
                discard(current, reason, event: "hold-cancelled")
            }
            if preserveDirectHold, let edge = current.holdEdge {
                // The key is still physically held and no speech was heard yet when the speaker
                // revokes this direct grant (for example, speech handoff raced ahead of the shell
                // key-down report). Promote the active hold so it reopens once the interrupted reply
                // stops and re-arms, without ever overlapping active speaker playback.
                unarmedPress = edge
                pressDuringPlayback = true
                reopenPress = edge.press
                deferredPressLoss = reason
            }
        }
        current = nil
        let keepReleased = reason != .shutdown && reason != .microphonePermission
        draining.removeAll { previous in
            if keepReleased && previous.releasedAt != nil {
                previous.finishReleasedInput(handoff: true)
                return false
            }
            discard(previous, reason, event: "decode-cancelled")
            return true
        }
    }

    /// Ends an Always-on capture that a spoken reply took the speaker from, keeping speech already
    /// captured. Returns false when there is none to keep, or for a capture that settles its own turns.
    private func finishSpeech(_ batch: Capture, _ reason: DictationLoss) -> Bool {
        guard batch.mic != nil, batch.openSpeech > 0, microphonePermission() == "granted" else { return false }
        let open = batch.openSpeech
        enqueueDraining(batch)
        batch.finishSpeech(at: hostTimeUs())
        logDictationEvent("speech-ended", reason.rawValue, batch.revision, batch.holdMs, open, false)
        return true
    }

    private var pausedOpening: (generation: String, source: ConversationDirective.LeadIn, audio: ConversationLeadIn)?

    @discardableResult func applyPlayback(_ next: Directive, current: Capture?, playback: Playback,
                       close: (DictationLoss) -> Void, open: (String) throws -> Microphone?) async throws -> Bool {
        // The player is already silent and owns the terminal POST and its retries.
        // Keep polling for revocation or resumption without discarding the waiting turn.
        if case .stop(let job) = next.speak, let current, current.jobEnded,
           let call = current.conversation, call.generation == next.conversation?.generation,
           call.overlap?.job == job, call.overlap?.grant == current.revision {
            return false
        }
        // The ordinary tap must close before the daemon will offer audio. Only
        // the immediately following, matching first part can reclaim its opening.
        let previous = pausedOpening
        pausedOpening = nil
        if !next.capture, let call = next.conversation, let source = call.leadIn,
           let current, current.conversation?.generation == call.generation,
           current.conversation?.overlap == nil, current.revision == source.from, let mic = current.mic {
            switch mic.pauseForPlayback(pending: { daemon.pendingOnset(revision: current.revision) != nil }) {
            case .draining: return false
            case .paused(let audio):
                if let audio { pausedOpening = (call.generation, source, audio) }
            }
        }
        let overlap = next.conversation?.overlap
        if let overlap, let call = next.conversation {
            if next.speak == nil {
                guard current?.holdsBetweenParts(next, player: playback) == true else { throw CaptureError.format }
                return true
            }
            let part: Int
            let job: String
            switch next.speak {
            case .audio(let id, _): job = id; part = 1
            case .audioPart(let id, _, let index, _): job = id; part = index
            default: throw CaptureError.format
            }
            guard job == overlap.job, part == overlap.part, !next.capture else { throw CaptureError.format }
            if current?.continuePlayback(call) != true {
                close(.speechToPlay)
                let mic = try open(overlap.grant)
                if part == 1, let opening = pausedOpening ?? previous, opening.source == call.leadIn,
                   opening.source.job == job, opening.generation == call.generation {
                    mic?.restoreOpening(opening.audio)
                }
                pausedOpening = nil
            }
        } else if next.speak != nil || playback.busy && next.captureRevision != current?.revision {
            close(next.speak != nil ? .speechToPlay : .playbackBusy)
        }
        try await playback.apply(next.speak, conversation: next.conversation)
        return true
    }

    func nextDirective(revision: inout String?, formStream: String?) async throws -> Daemon.Response {
        while true {
            try Task.checkCancellation()
            // A pause acknowledgement may retry while storage recovers. An active
            // microphone must close on failure, including a tap draining its last frames.
            let paused = current?.mic == nil && !draining.contains { $0.mic != nil }
            let currentRevision = revision
            let poll = Task { [daemon, currentRevision, formStream, weak self] in
                try await daemon.directive(revision: currentRevision, formStream: formStream, microphonePaused: paused) { [weak self] in
                    self?.dictationOpen ?? DictationCount()
                }
            }
            directivePoll = poll
            let response = await poll.result
            directivePoll = nil
            if poll.isCancelled {
                // The input changed while the poll was pending. Recheck capture before opening.
                revision = nil
                continue
            }
            do { return try response.get() }
            catch URLError.timedOut where armed != nil || playback.busy { continue }
        }
    }

    func run() async throws {
        playback.changed = { [weak self] in self?.wakeDirectivePoll() }
        playback.began = { [weak self] id, receipt in
            self?.current?.playbackBegan(job: id, receipt: receipt)
        }
        playback.finished = { [weak self] receipt, boundary in
            self?.current?.playbackFinished(receipt, boundary: boundary)
        }
        // A pipe inherited across the confined startup gate closes on supervisor death.
        if hasHoldPipe {
            DispatchQueue.global().async {
                while let line = readLine() {
                    guard let edge = try? JSONDecoder().decode(HoldEdge.self, from: Data(line.utf8)) else { continue }
                    DispatchQueue.main.async { self.handle(edge) }
                }
                exit(0)
            }
        } else if daemon.speechInstance != nil {
            DispatchQueue.global().async {
                var byte: UInt8 = 0
                while read(STDIN_FILENO, &byte, 1) > 0 {}
                exit(0)
            }
        }
        try await helloWithRetry()
        let heartbeat = Task {
            await runHeartbeat { _ in
                self.close(.shutdown)
                await self.daemon.drainSpeechFinishes()
                exit(1)
            }
        }
        defer { heartbeat.cancel(); close(.shutdown) }
        let recognizer = try await Recognizer(directory: daemon.directory, permitsInboxRewrite: daemon.permitsInboxRewrite)
        self.recognizer = recognizer
        try await helloWithRetry()
        var revision: String?
        var formStream: String?
        while true {
            let (data, http) = try await nextDirective(revision: &revision, formStream: formStream)
            let next = try JSONDecoder().decode(Directive.self, from: data)
            let applied = try await applyDirective(next, http: http, revision: &revision, formStream: &formStream)
            if !applied {
                // Poll with the prior revision so a mute or call change still
                // revokes the tap, without acknowledging a pause that hasn't happened.
                try await Task.sleep(for: .milliseconds(100))
                continue
            }
        }
    }

    /// Applies one decoded directive and its response headers. Returns false when a conversation
    /// pause is still draining and the caller should re-poll with the prior revision.
    @discardableResult func applyDirective(_ next: Directive, http: HTTPURLResponse,
                                           revision: inout String?, formStream: inout String?) async throws -> Bool {
        formStream = next.formCapture?.stream
        if let current {
            current.updateFormFeed(next.formCapture?.stream)
            if let directive = next.formCapture, let check = directive.check, check.revision == current.revision,
               !current.held, let feed = current.formFeed {
                Task { [daemon] in
                    let until = check.deadlineUs + 4_000_000
                    await feed.retryInvalidation(for: check) { await daemon.reportFormActivity($0, revision: current.revision) }
                    while !Task.isCancelled && hostTimeUs() < until && current.formFeed === feed {
                        if feed.reportingFailed(for: check) && hostTimeUs() >= check.deadlineUs { break }
                        if let coverage = feed.coverage(for: check), coverage.throughUs <= hostTimeUs() {
                            await daemon.reportFormCoverage(check, stream: directive.stream, coverage: coverage)
                            return
                        }
                        try? await Task.sleep(for: .milliseconds(20))
                    }
                    await daemon.reportFormCoverage(check, stream: directive.stream, coverage: nil)
                }
            }
        }
        if next.speak != nil && daemon.speechInstance == nil { throw URLError(.badServerResponse) }
        if next.conversation != nil {
            guard let capability, capability.inputDevice == next.inputDevice,
                  qualifiedRoute()?.route == capability.route, microphonePermission() == "granted"
            else { throw CaptureError.device }
        }
        let applied = try await applyPlayback(next, current: current, playback: playback, close: close) { grant in
            try openCapture(next, held: false, duration: ConversationTiming.graceMs, captureRevision: grant, recognizer: recognizer)
            return current?.mic
        }
        if !applied {
            return false
        }
        if http.value(forHTTPHeaderField: "X-Mission-Caption-Timing") == "1" {
            switch next.speak {
            case .audio(let id, _): alignPlayback(id: id, part: 1)
            case .audioPart(let id, _, let part, _): alignPlayback(id: id, part: part)
            default: break
            }
        }
        if next.conversation?.overlap != nil {
            revision = next.revision
            return true
        }
        // A mute or Voice off says stop listening: an open hold is discarded, never moved into decoding.
        let stopListening = http.value(forHTTPHeaderField: "x-voice-stop-listening") == "1"
        let revokeReason: DictationLoss = !stopListening && http.value(forHTTPHeaderField: "x-voice-revoke-reason") == "speaker"
            ? .speechToPlay : .directiveChange
        if armed != nil && next.localHold != armed?.localHold { closeCapture(revokeReason, keepSpeech: !stopListening) }
        let canArm = holdPipeEnabled && next.localHold != nil && next.speak == nil && !playback.busy && microphonePermission() == "granted"
        if canArm, let grant = next.localHold?.grant, let check = http.value(forHTTPHeaderField: "x-voice-onset-check"),
           let deadline = http.value(forHTTPHeaderField: "x-voice-onset-deadline-us").flatMap(Int64.init) {
            daemon.reconcileOnsets(check, grant: grant, deadlineUs: deadline)
        }
        if canArm && armed != nil {
            armed = next
            revision = next.revision
            return true
        }
        let capture = !canArm && next.speak == nil && !playback.busy && next.capture && microphonePermission() == "granted"
        if next.revision != revision || capture != (current?.mic?.isRunning == true) {
            let releasedRevision = http.value(forHTTPHeaderField: "x-voice-release-revision")
            var allowed = Set((http.value(forHTTPHeaderField: "x-voice-draining-revisions") ?? "")
                .split(separator: ",").map(String.init))
            if let releasedRevision { allowed.insert(releasedRevision) }
            draining.removeAll { previous in
                // A released direct hold's audio is already captured: it posts, and a daemon that no
                // longer accepts it says so in Recently heard, with its words. So does a hold that a
                // directive change ended while its key was down, and any revision the daemon lists here
                // only so its words reach Recently heard. A mute or a lost permission discards the rest,
                // and a daemon that says stop listening (muted, or Voice off) discards direct holds too.
                if (allowed.contains(previous.revision) || (!stopListening && (previous.direct || previous.endedByChange) && previous.releasedAt != nil)) &&
                    microphonePermission() == "granted" { return false }
                discard(previous, microphonePermission() == "granted" ? revokeReason : .microphonePermission, event: "decode-cancelled")
                return true
            }
            let held = http.value(forHTTPHeaderField: "x-voice-held-revision") == next.revision
            let duration = next.conversation != nil ? ConversationTiming.graceMs : next.endOfSpeechMs ?? (held ? 800 : Directive.defaultEndOfSpeechMs)
            if capture {
                guard (1...30_000).contains(duration) else { throw CaptureError.format }
                if current?.applyLiveEdit(captureRevision: next.captureRevision, held: held, endOfSpeechMs: duration,
                                          separator: next.separator, wakeWord: next.wakeWord, firstPreviewVoicedMs: next.firstPreviewVoicedMs,
                                          vocabulary: next.vocabulary, conversation: next.conversation) == true {
                    revision = next.revision
                    return true
                }
            }
            if let current, microphonePermission() == "granted", releasedRevision == current.revision,
               let time = http.value(forHTTPHeaderField: "x-voice-release-host-ms").flatMap(Int64.init) {
                current.release(at: time)
                enqueueDraining(current)
            } else if let current, !stopListening, current.held, current.heardSpeech, !current.keyReleased, microphonePermission() == "granted" {
                // The daemon replaced or withdrew this daemon-directed hold's revision while the key was
                // down. Keep what it heard: end it here and post it, as a direct hold does. A revision
                // that still captures opens a new microphone below, so the rest of the hold is heard too.
                current.endedByChange = true
                enqueueDraining(current)
                current.release(at: hostTimeUs() / 1000)
                logDictationEvent("hold-ended", revokeReason.rawValue, current.revision, current.holdMs, current.phrases, false)
            } else if let current, !stopListening, allowed.contains(current.revision), finishSpeech(current, .speechToPlay) {
                // The daemon lists an Always-on revision only when a spoken reply is why capture ended.
            } else if let current {
                discard(current, revokeReason, event: "hold-cancelled")
            }
            current = nil
            if capture, let closing = draining.first(where: { $0.mic != nil }) {
                // The next press can arrive before the released tap supplies
                // its final frames. Keep polling so a mute can still cancel it.
                closing.onInputClosed = { [weak self] in self?.wakeDirectivePoll() }
            } else if capture {
                try openCapture(next, held: held, duration: duration,
                                captureRevision: held ? next.revision : next.captureRevision ?? next.revision,
                                recognizer: recognizer)
            }
        }
        if canArm {
            armed = next
            if let press = unarmedPress { handle(press) }
        }
        // A press that interrupted a reply waits through the pause and stop handshake for the next grant.
        if canArm || !pressDuringPlayback || stopListening || (next.speak == nil && !playback.busy && revokeReason != .speechToPlay) {
            clearDeferredPress()
        }
        revision = next.revision
        return true
    }

    private func openCapture(_ next: Directive, held: Bool, duration: Int, captureRevision: String,
                             recognizer: Recognizer?, direct: Bool = false, openedAtUs: Int64 = uptimeUs(),
                             holdEdge: HoldEdge? = nil) throws {
        let batch = Capture(captureRevision, daemon: daemon, direct: direct, held: held, openedAtUs: openedAtUs, holdEdge: holdEdge)
        batch.separator = held ? nil : next.separator
        batch.wakeWord = held ? nil : next.wakeWord
        // Push-to-talk previews are never held: a hold shows its words as before.
        batch.firstPreviewVoicedMs = held ? nil : next.firstPreviewVoicedMs
        batch.vocabulary = next.vocabulary ?? []
        current = batch
        let limit = try next.limit(fallback: captureLimit)
        activeLimit = limit
        // Both callbacks run on the audio tap, inside the microphone's lock.
        let speechHeard = batch.speechHeard
        batch.conversation = next.conversation
        let microphone = try openInput(next.inputDevice, held, duration, limit, next.conversation, { [daemon, weak self, weak batch] onset in
            speechHeard.set()
            if next.conversation?.overlap != nil {
                Task { @MainActor in
                    guard let self, let batch, self.current === batch else { return }
                    if !batch.overlapOnset(onset, player: self.playback) { self.close(.interrupted) }
                }
            } else {
                daemon.startSpeech(onset, revision: captureRevision, direct: direct)
                if !held { Task { @MainActor in self?.dictationChanged() } }
            }
        }, { [daemon, weak self, weak batch] onset, reason in
            let exceeded = limit != .legacy && reason == .captureLimit
            // Overlap starts and drops must run on the same actor, including a
            // discontinuity that discards a phrase before its grant returns.
            if next.conversation?.overlap == nil {
                daemon.settleSpeech(onset, revision: captureRevision, exceededLimit: exceeded)
            }
            // Report from the main actor once the tap has let go of the lock: the phrase count reads it.
            Task { @MainActor in
                guard let self, let batch else { return }
                if next.conversation?.overlap != nil { batch.dropOnset(onset, exceededLimit: exceeded) }
                self.dictationChanged()
                // The daemon shows its own capture-limit notice for an exceeded limit.
                let loss: DictationLoss = reason == .captureLimit ? .captureLimit : reason == .queueFull ? .queueFull : .interrupted
                self.report(loss, event: "segment-dropped", revision: captureRevision, holdMs: batch.holdMs, phrases: batch.phrases,
                            released: batch.keyReleased, notice: batch.held && !exceeded)
            }
        }, { [weak self] stopped in
            guard let self, let current = self.current, current.mic === stopped else { return }
            if current.conversation != nil {
                self.capability = nil
                Task { try? await self.hello() }
            }
            self.discard(current, .inputStopped, event: "hold-cancelled")
            self.current = nil
            self.wakeDirectivePoll()
        })
        batch.mic = microphone
        batch.updateFormFeed(next.formCapture?.stream)
        if held {
            logDictationEvent("opened", direct ? "direct" : "directed", captureRevision, nil, nil, nil)
        }
        // `current` was set before the microphone opened, so report the open hold now.
        dictationChanged()
        guard let recognizer else { return }
        batch.previewTask = Task { [daemon, weak batch] in
            let decode = { (phrase: Segment) in
                try await atSpeechDecodePriority { try await recognizer.transcribe(phrase, boosting: nil)?.text }
            }
            if let call = next.conversation {
                await runConversationEndpoint(microphone: microphone, decode: decode) { text, onset, last in
                    struct Check: Encodable { let generation: String; let onsetUs, lastVoiceUs: Int64; let text: String }
                    struct Answer: Decodable { let complete: Bool }
                    let check = Check(generation: call.generation, onsetUs: onset, lastVoiceUs: last, text: text)
                    let response = try await daemon.request("voice/listener/endpoint", revision: captureRevision,
                        body: JSONEncoder().encode(check), timeout: ConversationTiming.checkTimeout)
                    return try JSONDecoder().decode(Answer.self, from: response.data).complete
                }
                return
            }
            let report = { (phase: String, onset: Int64?, text: String?) in
                await daemon.reportPreview(phase, revision: captureRevision, onset: onset, text: text)
            }
            let editorFocused = { (onset: Int64) in await daemon.shouldPreview(onset, revision: captureRevision) }
            let updateEditor = { (onset: Int64, words: String) in
                try await daemon.preview(words, onset: onset, revision: captureRevision)
            }
            let pendingOnset = { daemon.pendingOnset(revision: captureRevision) }
            guard held else {
                await runTranscriptPreview(isRunning: { microphone.isRunning }, snapshot: { microphone.preview },
                    pendingOnset: pendingOnset, decode: decode, report: report,
                    editorFocused: editorFocused, updateEditor: updateEditor,
                    firstPreviewReady: { [weak batch] phrase in batch?.firstPreviewReady(phrase) ?? true },
                    formFeed: { [weak batch] in batch?.formFeed })
                return
            }
            // A pause inside a hold ends only a recognition phrase. The preview keeps the whole hold.
            let hold = HeldPreviewText()
            await runTranscriptPreview(isRunning: { microphone.isRunning }, snapshot: { microphone.heldPreview },
                pendingOnset: pendingOnset, decode: { try await hold.text($0, decode: decode) }, report: report,
                editorFocused: editorFocused, updateEditor: updateEditor, formFeed: { [weak batch] in batch?.formFeed })
        }
        let previous = draining.last?.decoding
        batch.decoding = Task { [segments = microphone.segments] in
            defer {
                // A phrase that began and never became a segment would otherwise stay open.
                if !held && batch.releasedAt != nil { daemon.closeSpeech(revision: batch.revision) }
                draining.removeAll { $0 === batch }
                batch.decoding = nil
            }
            await previous?.value
            guard !Task.isCancelled else { return }
            var primedWords = batch.vocabulary
            var boosting = try? await recognizer.prime(next.roster, words: primedWords)
            // Posts one message: a segment of automatic speech, or every phrase of a released hold.
            @MainActor func deliver(_ buffered: [Segment]) async {
                guard let first = buffered.first else { return }
                let onset = first.speechStartHostUs
                var accepted = false
                var posting = false
                defer {
                    batch.formFeed?.settled(onset: onset)
                    daemon.settleSpeech(onset, revision: batch.revision, accepted: accepted)
                    dictationChanged()
                }
                let note = { (event: String, reason: String) in
                    logDictation(event, reason: reason, revision: batch.revision, holdMs: batch.holdMs, phrases: buffered.count,
                                 released: batch.keyReleased)
                }
                do {
                    var phrases = buffered
                    var decoded = PhraseDecodes<Recognizer.Transcript>()
                    var daemonCutoff: Int64?
                    while !Task.isCancelled {
                        if let cutoff = daemonCutoff ?? batch.releasedAt, let last = phrases.last, last.endedAt > cutoff {
                            phrases = phrases.compactMap { $0.through(cutoff) }
                            // Every word came after key-up: nothing of this message was said in the hold.
                            guard !phrases.isEmpty else { note("clipped", "after-release"); return }
                        }
                        // A live edit changed the custom words: prime them again before this decode.
                        if batch.vocabulary != primedWords {
                            primedWords = batch.vocabulary
                            boosting = try? await recognizer.prime(next.roster, words: primedWords)
                        }
                        // Only the opening phrase can carry the address the roster primes. The custom words
                        // apply to every phrase, dictation included.
                        let primed = next.conversation != nil || daemon.isDictating(onset, revision: batch.revision) ? boosting?.withoutAddress : boosting
                        let message = try await decoded.message(phrases, revision: batch.revision) { index, phrase in
                            try await batch.transcribe(phrase, using: recognizer,
                                                       boosting: index == 0 ? primed : primed?.withoutAddress)
                        }
                        guard let last = phrases.last else { return }
                        // Key-up may have arrived during this very decode.
                        if let releasedAt = batch.releasedAt, last.endedAt > releasedAt { continue }
                        guard let words = message else {
                            self.report(decoded.hadFailure ? .decodeFailed : .noWords,
                                        event: decoded.hadFailure ? "segment-dropped" : "decoded-empty",
                                        revision: batch.revision, holdMs: batch.holdMs, phrases: buffered.count,
                                        released: batch.keyReleased, notice: batch.held && (decoded.hadFailure || batch.heardSpeech))
                            return
                        }
                        let body = try JSONEncoder().encode(words)
                        await batch.formFeed?.drain()
                        try Task.checkCancellation()
                        if let releasedAt = batch.releasedAt, last.endedAt > releasedAt { continue }
                        posting = true
                        batch.posting = true
                        defer { batch.posting = false }
                        let (data, http) = try await daemon.postUtterance(revision: batch.revision,
                            capture: (first.startedAtHostUs, onset, last.endedAt),
                            body: body, localReleaseUs: batch.localReleaseUs, cutOff: batch.cutOffOnset == onset)
                        try Task.checkCancellation()
                        // The POST can also beat the key-up directive back to the helper.
                        if http.value(forHTTPHeaderField: "x-voice-release-revision") == batch.revision,
                           let cutoff = http.value(forHTTPHeaderField: "x-voice-release-host-ms").flatMap(Int64.init),
                           last.endedAt > cutoff {
                            daemonCutoff = cutoff
                            posting = false
                            continue
                        }
                        accepted = try JSONDecoder().decode(Daemon.Acknowledgement.self, from: data).accepted
                        // A declined push-to-talk message is shown in Recently heard by the daemon, with its words.
                        note("posted", accepted ? "accepted" : "declined")
                        return
                    }
                } catch {
                    if Task.isCancelled { return }
                    self.report(posting ? .postFailed : .decodeFailed, event: "segment-dropped", revision: batch.revision,
                                holdMs: batch.holdMs, phrases: buffered.count, released: batch.keyReleased, notice: batch.held)
                }
            }
            await batch.consumeSegments(segments) { await deliver([$0]) }
            guard !Task.isCancelled else { return }
            let pending = batch.releasedSegments
            batch.pendingPhrases = pending.count
            batch.releasedSegments.removeAll()
            // Release ends a hold's one message, however many pauses it contained.
            if held {
                // Without this a hold the microphone heard nothing in ends in silence on every surface.
                // A hold that heard speech and still has no phrase lost it, and reported that loss already.
                guard !pending.isEmpty else {
                    if batch.keyReleased && !batch.heardSpeech {
                        self.report(.noSpeech, event: "no-speech", revision: batch.revision, holdMs: batch.holdMs, phrases: 0,
                                    released: true, notice: batch.holdMs >= noSpeechNoticeMs)
                    }
                    return
                }
                await deliver(pending)
                return
            }
            for segment in pending {
                if Task.isCancelled { return }
                await deliver([segment])
            }
        }
    }
}

@main struct VoiceListener {
    @MainActor static func main() async {
        let listener = Listener()
        do { try await listener.run() }
        catch {
            await listener.daemon.drainSpeechFinishes()
            switch error {
            case CaptureError.listenerInUse: fputs("Another voice listener is active.\n", stderr)
            case CaptureError.device: fputs("The selected microphone input is unavailable.\n", stderr)
            default: fputs("Voice listener stopped. Check the daemon, local models and selected input.\n", stderr)
            }
            exit(1)
        }
    }
}
