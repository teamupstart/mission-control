import AVFoundation
import CoreAudio

enum Speak: Decodable, Equatable {
    case stop(id: String)
    case audio(id: String, durationMs: Double)
    /// One part of a multi-part job (`audioParts` in the hello): parts play in order under one
    /// held job, so capture stays paused between them, and only the last one ends the job.
    case audioPart(id: String, durationMs: Double, part: Int, last: Bool)
    case system(id: String, voiceId: String, text: String)

    private enum CodingKeys: CodingKey { case id, stop, kind, durationMs, voiceId, text, part, last }
    private enum Kind: String, Decodable { case audio, system }

    init(from decoder: Decoder) throws {
        let fields = try decoder.container(keyedBy: CodingKeys.self)
        let id = try fields.decode(String.self, forKey: .id)
        if try fields.decodeIfPresent(Bool.self, forKey: .stop) == true {
            self = .stop(id: id)
            return
        }
        switch try fields.decode(Kind.self, forKey: .kind) {
        case .audio:
            let duration = try fields.decode(Double.self, forKey: .durationMs)
            guard duration >= 0 else {
                throw DecodingError.dataCorruptedError(forKey: .durationMs, in: fields, debugDescription: "Negative audio duration")
            }
            if let part = try fields.decodeIfPresent(Int.self, forKey: .part) {
                guard part >= 1 else {
                    throw DecodingError.dataCorruptedError(forKey: .part, in: fields, debugDescription: "Parts count from 1")
                }
                self = .audioPart(id: id, durationMs: duration, part: part, last: try fields.decode(Bool.self, forKey: .last))
            } else {
                self = .audio(id: id, durationMs: duration)
            }
        case .system:
            self = .system(id: id, voiceId: try fields.decode(String.self, forKey: .voiceId),
                           text: try fields.decode(String.self, forKey: .text))
        }
    }
}

protocol InstalledSpeechVoice {
    var identifier: String { get }
    var name: String { get }
    var language: String { get }
    var quality: AVSpeechSynthesisVoiceQuality { get }
}

extension AVSpeechSynthesisVoice: InstalledSpeechVoice {}

struct SpeechHello: Encodable {
    struct Voice: Encodable {
        let id, name, language, quality: String
    }
    // A supervised listener always advertises both output paths. Whether anything is spoken
    // is the operator's choice, which the daemon applies through `speech.playback`.
    let audio = true
    /// This listener plays a job as ordered parts under one capture pause (`part`, `last`,
    /// `?part=` and `part-ended`). A daemon that does not know the field ignores it.
    let audioParts = true
    let systemVoices: [Voice]

    init() {
        self.init(installedVoices: AVSpeechSynthesisVoice.speechVoices)
    }

    init<V: InstalledSpeechVoice>(installedVoices: () -> [V]) {
        systemVoices = installedVoices().filter {
            $0.language.split(separator: "-").first?.lowercased() == "en"
        }.prefix(256).map {
            Voice(id: $0.identifier, name: $0.name, language: $0.language,
                  quality: $0.quality == .premium ? "premium" : $0.quality == .enhanced ? "enhanced" : "default")
        }
    }
}

struct PhysicalPlayback: Encodable {
    let generation, grant: String
    let part: Int
    let startedUs: Int64
    var stoppedUs: Int64?
    var finishedUs: Int64?
}

/// Cancelling a remaining job can happen after its last audible part finished.
struct PlaybackInterruption: Encodable {
    let generation, grant: String
    let part: Int
    let startedUs, onsetUs, stoppedUs: Int64
}

enum PlaybackBoundary { case awaitingPart, jobEnded, interrupted(PlaybackInterruption) }

/// Freeze the wire payload at the physical event, before any asynchronous reporting or retry.
struct PlaybackEvent: Encodable {
    let type: String
    let outcome: String?
    let playback: PhysicalPlayback?
    let interruption: PlaybackInterruption?
    let finished: PhysicalPlayback?

    init(started: PhysicalPlayback?) {
        type = "started"
        outcome = nil
        playback = started
        interruption = nil
        finished = nil
    }

    init(ended outcome: String, physical: PhysicalPlayback? = nil, interruption: PlaybackInterruption? = nil) {
        type = "ended"
        self.outcome = outcome
        playback = nil
        self.interruption = outcome == "stopped" ? interruption : nil
        finished = outcome == "finished" && physical?.finishedUs != nil ? physical : nil
    }
}

/// The event a multi-part job posts when a part other than the last ends unstopped.
struct PartEnded: Encodable {
    let type = "part-ended"
    let part: Int
    var finished: PhysicalPlayback?
}

enum SpeechContent: Equatable {
    case audio(Data)
    case system(voiceId: String, text: String)
}

@MainActor protocol SpeechPlayer: AnyObject {
    func play(_ content: SpeechContent, started: @escaping () -> Void, ended: @escaping (String) -> Void) throws
    func stop()
}

// AVAudioPlayer consumes a WAV in memory. Its finish delegate follows playout,
// while stop() synchronously undoes play(). Speech cancellation is asynchronous.
@MainActor final class MacSpeechPlayer: NSObject, SpeechPlayer, AVAudioPlayerDelegate, @preconcurrency AVSpeechSynthesizerDelegate {
    private var audio: AVAudioPlayer?
    private let synth = AVSpeechSynthesizer()
    private var utterance: AVSpeechUtterance?
    private var started: (() -> Void)?
    private var ended: ((String) -> Void)?
    private var reason = "finished"
    private var playGeneration = UUID()
    private var routeListener: AudioObjectPropertyListenerBlock?
    private var output = AudioObjectPropertyAddress(mSelector: kAudioHardwarePropertyDefaultOutputDevice,
        mScope: kAudioObjectPropertyScopeGlobal, mElement: kAudioObjectPropertyElementMain)

    func play(_ content: SpeechContent, started: @escaping () -> Void, ended: @escaping (String) -> Void) throws {
        playGeneration = UUID()
        let generation = playGeneration
        let listener: AudioObjectPropertyListenerBlock = { [weak self] _, _ in
            MainActor.assumeIsolated { if self?.playGeneration == generation { self?.halt("failed") } }
        }
        guard AudioObjectAddPropertyListenerBlock(AudioObjectID(kAudioObjectSystemObject), &output, .main, listener) == noErr
        else { throw CaptureError.device }
        routeListener = listener
        self.started = started
        self.ended = ended
        reason = "finished"
        do {
            switch content {
            case .audio(let wav):
                let player = try AVAudioPlayer(data: wav, fileTypeHint: AVFileType.wav.rawValue)
                audio = player
                player.delegate = self
                guard player.play() else { throw CaptureError.device }
                started()
            case .system(let voiceId, let text):
                guard let voice = AVSpeechSynthesisVoice(identifier: voiceId) else { throw CaptureError.format }
                let phrase = AVSpeechUtterance(string: text)
                utterance = phrase
                phrase.voice = voice
                synth.delegate = self
                synth.speak(phrase)
            }
        } catch { halt("failed") }
    }

    func stop() { halt("stopped") }

    private func halt(_ outcome: String) {
        reason = outcome
        if utterance != nil {
            // Even an utterance queued before didStart needs a terminal delegate callback.
            _ = synth.stopSpeaking(at: .immediate)
        } else {
            audio?.stop()
            finish(outcome)
        }
    }

    private func finish(_ outcome: String) {
        if let routeListener {
            AudioObjectRemovePropertyListenerBlock(AudioObjectID(kAudioObjectSystemObject), &output, .main, routeListener)
        }
        routeListener = nil
        audio = nil
        utterance = nil
        started = nil
        let callback = ended
        ended = nil
        callback?(outcome)
    }
    func audioPlayerDidFinishPlaying(_ player: AVAudioPlayer, successfully flag: Bool) {
        if player === audio { finish(flag ? reason : "failed") }
    }
    func audioPlayerDecodeErrorDidOccur(_ player: AVAudioPlayer, error: Error?) {
        if player === audio { halt("failed") }
    }
    func speechSynthesizer(_ synthesizer: AVSpeechSynthesizer, didStart phrase: AVSpeechUtterance) {
        guard phrase === utterance else { return }
        if reason == "finished" { started?() }
        else { _ = synth.stopSpeaking(at: .immediate) }
    }
    func speechSynthesizer(_ synthesizer: AVSpeechSynthesizer, didFinish phrase: AVSpeechUtterance) {
        if phrase === utterance { finish(reason) }
    }
    func speechSynthesizer(_ synthesizer: AVSpeechSynthesizer, didCancel phrase: AVSpeechUtterance) {
        if phrase === utterance { finish(reason == "finished" ? "failed" : reason) }
    }
}

@MainActor final class Playback {
    private let player: SpeechPlayer
    private let fetch: (String, Int?) async throws -> Data
    private let report: (String, PlaybackEvent) async throws -> Void
    private let reportPart: (String, PartEnded) async throws -> Void
    /// Matches `VOICE_SPEECH_PART_WAIT_MS` (6 s handoff margin plus two 21 s stall-buffered synthesis attempts).
    nonisolated static let defaultPartWaitMs = 48_000
    /// How long, after one part ends, to wait for the directive naming the next before the job
    /// ends as failed. Covers the daemon's full per-part synthesis retry window plus start margin.
    let partWaitMs: Int
    /// Reads the host clock for physical playback receipts. Tests pin it so part boundaries keep a fixed spacing.
    private let now: () -> Int64
    private var held: String?
    /// The held job's part playing now, or the last one that ended while the next is awaited.
    private var part: Int?
    /// The previous part ended unstopped and the job waits for its next part's directive.
    private var awaitingPart = false
    private var partWait: Task<Void, Never>?
    private var lastEnded: String?
    private var stopRequested = false
    private var endedAsStopped = false
    private var fetching: Task<Void, Never>?
    private var stoppingPlayer = false
    private var playing = false
    private var reporting: Task<Void, Error>?
    private var completion: Task<Void, Error>?
    private var stopped: CheckedContinuation<Void, Never>?
    var changed: (() -> Void)?
    var began: ((String, PhysicalPlayback) -> Void)?
    var finished: ((PhysicalPlayback, PlaybackBoundary) -> Void)?
    private(set) var physical: PhysicalPlayback?
    private var interruptionOnset: Int64?
    private var firstStartedUs: Int64?
    private var audiblePart: Int?

    func waitingForPart(job: String, after part: Int) -> Bool {
        held == job && awaitingPart && audiblePart == part
    }

    /// Between parts, the last physical start still identifies the audio that was interrupted.
    // Acceptance requests a stop. Only the player's completion establishes when it stopped.
    func interrupt(_ id: String, grant: String, onsetUs: Int64) -> Bool {
        guard held == id, completion == nil, !stoppingPlayer, !stopRequested,
              let physical, physical.grant == grant,
              let firstStartedUs, onsetUs >= firstStartedUs - ConversationTiming.leadInUs else { return false }
        stopRequested = true
        interruptionOnset = onsetUs
        if playing {
            requestPlayerStop()
        } else {
            fetching?.cancel()
            finish(id, "stopped")
        }
        return true
    }
    var busy: Bool { held != nil }

    convenience init(player: SpeechPlayer, fetch: @escaping (String) async throws -> Data,
         report: @escaping (String, PlaybackEvent) async throws -> Void, now: @escaping () -> Int64 = uptimeUs) {
        self.init(player: player, fetchPart: { id, _ in try await fetch(id) }, report: report, reportPart: { _, _ in }, now: now)
    }

    init(player: SpeechPlayer, fetchPart: @escaping (String, Int?) async throws -> Data,
         report: @escaping (String, PlaybackEvent) async throws -> Void,
         reportPart: @escaping (String, PartEnded) async throws -> Void, partWaitMs: Int = Playback.defaultPartWaitMs,
         now: @escaping () -> Int64 = uptimeUs) {
        self.now = now
        self.player = player
        self.fetch = fetchPart
        self.report = report
        self.reportPart = reportPart
        self.partWaitMs = partWaitMs
    }

    func apply(_ job: Speak?, conversation: ConversationDirective? = nil) async throws {
        switch job {
        case .stop(let id):
            let stoppingHeld = held == id
            if stoppingHeld { stopRequested = true }
            try await stopCurrentJob()
            if !stoppingHeld || !endedAsStopped {
                try await confirmEnd(id, PlaybackEvent(ended: "stopped"))
                lastEnded = id
            }
        case .audio(let id, _):
            try await play(id, conversation: conversation) { [fetch] in .audio(try await fetch(id, nil)) }
        case .audioPart(let id, _, let part, let last):
            try await play(id, part: part, last: last, conversation: conversation) { [fetch] in .audio(try await fetch(id, part)) }
        case .system(let id, let voiceId, let text):
            try await play(id) { .system(voiceId: voiceId, text: text) }
        case nil:
            try await stopCurrentJob()
            lastEnded = nil
        }
    }

    private func stopCurrentJob(except id: String? = nil) async throws {
        if let held, held != id {
            fetching?.cancel()
            if playing {
                await withCheckedContinuation { continuation in
                    stopped = continuation
                    requestPlayerStop()
                }
            } else if completion == nil { finish(held, "stopped") }
        }
        try await completion?.value
    }

    private func play(_ id: String, part: Int? = nil, last: Bool = true, conversation: ConversationDirective? = nil,
                      prepare: @escaping () async throws -> SpeechContent) async throws {
        // Bind authorization before the fetch. Capture can change or disappear
        // while the player is preparing this part.
        let grant: (generation: String, grant: String)?
        if let conversation, let overlap = conversation.overlap {
            guard overlap.job == id, overlap.part == (part ?? 1) else { throw CaptureError.format }
            grant = (conversation.generation, overlap.grant)
        } else { grant = nil }
        if let part, held == id {
            // A later part of the held job plays only once the one before it ended unstopped. A
            // repeated directive for the part playing now, or a stale one, changes nothing.
            guard awaitingPart, let previous = self.part, part == previous + 1, completion == nil else { return }
            awaitingPart = false
            reporting?.cancel()
            reporting = nil
            partWait?.cancel()
            partWait = nil
            start(id, part: part, last: last, grant: grant, prepare: prepare)
            return
        }
        try await stopCurrentJob(except: id)
        guard held == nil, id != lastEnded else { return }
        stopRequested = false
        interruptionOnset = nil
        firstStartedUs = nil
        physical = nil
        audiblePart = nil
        held = id
        start(id, part: part, last: last, grant: grant, prepare: prepare)
    }

    private func start(_ id: String, part: Int?, last: Bool, grant: (generation: String, grant: String)?,
                       prepare: @escaping () async throws -> SpeechContent) {
        self.part = part
        fetching = Task {
            do {
                let content = try await prepare()
                try Task.checkCancellation()
                playing = true
                try player.play(content, started: {
                    let start = self.now()
                    if self.firstStartedUs == nil { self.firstStartedUs = start }
                    self.audiblePart = part ?? 1
                    self.physical = grant.map {
                        PhysicalPlayback(generation: $0.generation, grant: $0.grant, part: part ?? 1, startedUs: start)
                    }
                    if let physical = self.physical { self.began?(id, physical) }
                    let event = PlaybackEvent(started: self.physical)
                    self.reporting = Task {
                        var backoff = 100
                        var awaitingPartAttempts = 0
                        while !Task.isCancelled && self.held == id && self.part == part && (self.playing || (self.awaitingPart && awaitingPartAttempts < 3)) {
                            if self.awaitingPart { awaitingPartAttempts += 1 }
                            do {
                                try await self.report(id, event)
                                return
                            } catch where Daemon.isRetryableTransportError(error) {
                                guard !Task.isCancelled && self.held == id && self.part == part && (self.playing || (self.awaitingPart && awaitingPartAttempts < 3)) else { return }
                                try? await Task.sleep(for: .milliseconds(backoff))
                                backoff = min(2000, backoff * 2)
                            } catch {
                                // A late start can receive the stop before the long poll does.
                                if !Daemon.isCancellation(error) && self.held == id && self.part == part && self.playing { self.requestPlayerStop() }
                                return
                            }
                        }
                    }
                }, ended: { self.ended(id, part: part, last: last, $0) })
            } catch {
                if !Task.isCancelled { finish(id, "failed") }
            }
        }
    }

    /// A part other than the last that played to its end keeps the job held: capture stays paused,
    /// the daemon hears `part-ended`, and the next directive plays the next part. Anything else, and
    /// a part that does not arrive in time, ends the job.
    private func ended(_ id: String, part: Int?, last: Bool, _ outcome: String) {
        guard let part, !last, outcome == "finished", !stopRequested, held == id, completion == nil, stopped == nil else {
            return finish(id, outcome)
        }
        playing = false
        stoppingPlayer = false
        awaitingPart = true
        let started = reporting
        physical?.finishedUs = now()
        let receipt = PartEnded(part: part, finished: physical)
        if let physical { finished?(physical, .awaitingPart) }
        // Only a physical receipt can stand in for an unacknowledged start.
        if receipt.finished != nil { started?.cancel() }
        partWait = Task { [partWaitMs, reportPart] in
            _ = await started?.result
            guard !Task.isCancelled else { return }
            let deadline = ContinuousClock.now + .milliseconds(partWaitMs)
            var backoff = 100
            while !Task.isCancelled && self.held == id && self.awaitingPart && ContinuousClock.now < deadline {
                do {
                    try await reportPart(id, receipt)
                    break
                } catch where Daemon.isRetryableTransportError(error) {
                    let remaining = ContinuousClock.now.duration(to: deadline)
                    guard remaining > .zero else { break }
                    let wait = min(Duration.milliseconds(backoff), remaining)
                    try? await Task.sleep(for: wait)
                    backoff = min(2000, backoff * 2)
                } catch {
                    // A refused report (the daemon is stopping the job) leaves the stop directive to end it.
                    break
                }
            }
            let remaining = ContinuousClock.now.duration(to: deadline)
            if remaining > .zero {
                try? await Task.sleep(for: remaining)
            }
            guard !Task.isCancelled, self.held == id, self.awaitingPart else { return }
            self.awaitingPart = false
            self.partWait = nil
            self.finish(id, "failed")
        }
        changed?()
    }

    private func confirmEnd(_ id: String, _ event: PlaybackEvent) async throws {
        var backoff = 100
        while true {
            try Task.checkCancellation()
            do {
                try await report(id, event)
                return
            } catch where Daemon.isRetryableTransportError(error) {
                // Even if only the reply was lost, retry the same end with capture closed.
                try await Task.sleep(for: .milliseconds(backoff))
                backoff = min(2000, backoff * 2)
            } catch {
                throw error
            }
        }
    }

    private func requestPlayerStop() {
        guard !stoppingPlayer else { return }
        stoppingPlayer = true
        player.stop()
    }

    private func finish(_ id: String, _ outcome: String) {
        guard held == id, completion == nil else { return }
        let hadPlayer = playing
        let interruption: PlaybackInterruption?
        if let onset = interruptionOnset, let part = physical {
            let time = now()
            interruption = PlaybackInterruption(generation: part.generation, grant: part.grant, part: part.part,
                                                startedUs: part.startedUs, onsetUs: onset, stoppedUs: time)
            if part.finishedUs == nil { physical?.stoppedUs = time }
        } else { interruption = nil }
        if hadPlayer && outcome == "finished" && !stopRequested && !stoppingPlayer && audiblePart == (part ?? 1) {
            physical?.finishedUs = now()
        }
        let receipt = physical
        if let receipt, receipt.finishedUs != nil || receipt.stoppedUs != nil {
            finished?(receipt, interruption.map(PlaybackBoundary.interrupted) ?? .jobEnded)
        }
        playing = false
        stoppingPlayer = false
        awaitingPart = false
        partWait?.cancel()
        partWait = nil
        stopped?.resume()
        stopped = nil
        completion = Task {
            // Let speaker output decay before the end report releases capture.
            if hadPlayer || (stopRequested && audiblePart != nil) { try await Task.sleep(for: .milliseconds(250)) }
            // Once silent, cancel and join any in-flight started POST so ended stays
            // ordered without spending the daemon's stop deadline on the first reply.
            reporting?.cancel()
            _ = await reporting?.result
            reporting = nil
            let terminal = stopRequested ? "stopped" : outcome
            endedAsStopped = terminal == "stopped"
            do { try await confirmEnd(id, PlaybackEvent(ended: terminal, physical: receipt, interruption: interruption)) }
            catch { changed?(); throw error }
            held = nil
            part = nil
            lastEnded = id
            fetching = nil
            completion = nil
            changed?()
        }
    }
}
