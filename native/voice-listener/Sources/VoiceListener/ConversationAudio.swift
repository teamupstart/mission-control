import Foundation

/// A 20 ms frame in the tap's 16 kHz clock. The detector retains at most 480 ms before
/// committing speech. Neither the playback reference nor rejected candidates leave the tap.
struct ConversationAudio {
    struct Frame {
        let pcm: [Float]
        let endNs: Int64
        let active: Bool
    }

    private var ring = [Frame?](repeating: nil, count: Int(ConversationTiming.leadInUs / 20_000))
    private var cursor = 0
    private var run = 0
    private var pitches: [Int] = []
    private var continuationPitch: (period: Int, frames: Int)?
    private var awaitingConfirmation = false
    private var reference: ArraySlice<Float> = []
    private var startUs: Int64?
    private var stoppedUs: Int64?
    private var waiting: Bool
    private var opening: ConversationLeadIn?
    private(set) var lastVoiceUs: Int64?
    private(set) var closeAtUs: Int64?

    init(overlap: Bool) { waiting = overlap }

    // Preserve a short active run, never pitch evidence or the playback reference.
    func candidate(pending: [Float], pendingStartNs: Int64?) -> ConversationLeadIn? {
        guard lastVoiceUs == nil, !waiting else { return nil }
        let frames = (ring[cursor...] + ring[..<cursor]).compactMap { $0 }
        let first = openingIndex(frames, before: frames.count)
        let samples = frames[first...].flatMap(\.pcm) + pending
        guard samples.count <= ring.count * 320 else { return nil }
        guard samples.contains(where: { abs($0) > SpeechGate.activityFloor }),
              let end = pendingStartNs ?? frames.last?.endNs else { return nil }
        let start = end - Int64(samples.count - pending.count) * Segment.sampleNs
        return ConversationLeadIn(samples: samples, startNs: start, activeFrames: min(run, frames.count - first))
    }

    mutating func restoreOpening(_ candidate: ConversationLeadIn) {
        if waiting { opening = candidate }
    }

    // A fricative can precede voicing by several frames. Walk back over a short
    // consonant gap only once pitch and the speech classifier confirm the word.
    private func openingIndex(_ frames: [Frame], before index: Int) -> Int {
        var onset = index
        var quiet = 0
        for i in frames.indices.prefix(index).reversed() {
            let samples = frames[i].pcm
            let energy = samples.reduce(Float.zero) { $0 + $1*$1 }
            if energy > Float(samples.count) * 0.000025 {
                onset = i
                quiet = 0
            } else {
                quiet += 1
                if quiet > 2 { break }
            }
        }
        return onset
    }

    mutating func playback(_ samples: [Float], startedUs: Int64) {
        stoppedUs = nil
        if waiting, let latest = ring[(cursor + ring.count - 1) % ring.count] {
            let gap = startedUs - latest.endNs / 1000
            if gap < 0 || gap > ConversationTiming.leadInUs { resetPhrase() }
        }
        if let previous = startUs {
            // Retain one frame plus the room-delay window. A tap callback can straddle
            // the part boundary, and the preceding part can still echo into the next.
            let elapsed = Int(max(0, startedUs - previous) * 16 / 1000)
            let count = min(elapsed, 3520)
            let lower = elapsed - count
            let tail = reference.dropFirst(lower).prefix(count)
            reference = (Array(tail) + Array(repeating: 0, count: count - tail.count) + samples)[...]
            startUs = startedUs - Int64(count) * 1000 / 16
        } else {
            reference = samples[...]
            startUs = startedUs
        }
        waiting = false
    }

    mutating func stopped(at time: Int64) {
        stoppedUs = time
        // Only emitted samples can echo, including across the next part's start.
        if let startUs {
            reference = reference.prefix(Int(max(0, time - startUs) * 16 / 1000))
        }
    }

    mutating func resetPhrase() {
        opening = nil
        lastVoiceUs = nil
        continuationPitch = nil
        awaitingConfirmation = false
        closeAtUs = nil
        ring = Array(repeating: nil, count: ring.count)
        cursor = 0
        run = 0
        pitches.removeAll(keepingCapacity: true)
    }

    mutating func complete(lastVoiceUs: Int64) {
        guard self.lastVoiceUs == lastVoiceUs else { return }
        closeAtUs = lastVoiceUs + ConversationTiming.clearUs
    }

    // A syllable starting on either of the last two frames gets one frame
    // past the cutoff to change pitch. Only confirmed speech renews that budget.
    mutating func shouldComplete(at endNs: Int64) -> Bool {
        guard let closeAtUs, endNs / 1000 >= closeAtUs else { return false }
        guard !awaitingConfirmation, let continuationPitch, continuationPitch.frames <= 2 else { return true }
        awaitingConfirmation = true
        return false
    }

    // Use the player clock to search only plausible output + room delays. Fit a signed gain
    // against the actual WAV, so a quiet or inverted copy is still echo. Keep the residual for ASR.
    private func residual(_ samples: [Float], at start: Int) -> [Float] {
        let lower = max(0, start - 3200)
        let upper = min(start, reference.count - 1)
        guard upper >= lower else { return samples }
        let power = samples.reduce(Float.zero) { $0 + $1 * $1 }
        guard power > 0 else { return samples }
        var best: Float = 0, gain: Float = 0
        var offset = lower
        func measure(_ i: Int, stride step: Int) {
            var energy: Float = 0, dot: Float = 0
            let emitted = min(samples.count, reference.count - i)
            for j in Swift.stride(from: 0, to: emitted, by: step) {
                let x = reference[i+j]
                energy += x*x
                dot += x*samples[j]
            }
            guard energy > 0.00001 else { return }
            let score = dot*dot / energy * Float(step)
            if score > best { best = score; gain = dot / energy; offset = i }
        }
        for i in stride(from: lower, through: upper, by: 4) { measure(i, stride: 4) }
        let center = offset
        best = 0
        for i in max(lower, center - 4)...min(upper, center + 4) { measure(i, stride: 1) }
        guard best > power * 0.16 else { return samples }
        let emitted = min(samples.count, reference.count - offset)
        var result = samples
        for j in 0..<emitted {
            result[j] = best > power * 0.87 ? 0 : samples[j] - reference[offset+j] * gain
        }
        return result
    }

    // WebRTC also fires on percussion, coughs and steady tones. Require a sustained,
    // changing voiced component in the speech band before granting an interruption.
    private func pitch(_ pcm: [Float]) -> Int? {
        var best: Float = 0.52
        var period: Int?
        for lag in stride(from: 40, through: 200, by: 2) {
            var dot: Float = 0, energy: Float = 0
            for i in stride(from: lag, to: pcm.count, by: 2) {
                let x = pcm[i], y = pcm[i-lag]
                dot += x*y
                energy += x*x + y*y
            }
            guard energy > 0.001 else { continue }
            let score = 2*dot / energy
            if score > best { best = score; period = lag }
            if best > 0.93 { break }
        }
        return period
    }

    mutating func filter(_ pcm: [Float], endNs: Int64, voiced: ([Float]) -> Bool) -> [Frame] {
        // During the first fetch, retain the same bounded candidate history as
        // during playout. Only continued speech after the player starts can commit.
        let frameStart = endNs / 1000 - 20_000
        if let opening, endNs - opening.startNs > ConversationTiming.leadInUs * 1000 {
            self.opening = nil
        }
        let beforeStart = waiting || (startUs.map { frameStart < $0 } ?? false)
        var input = pcm
        if let startUs, !beforeStart {
            if let stoppedUs, frameStart > stoppedUs + 200_000 {
                reference = []
                self.startUs = nil
            } else {
                input = residual(pcm, at: Int((frameStart - startUs) * 16 / 1000))
            }
        }
        let active = continuingSpeech(input, classified: voiced(input))
        let frame = Frame(pcm: input, endNs: endNs, active: active)
        if lastVoiceUs == nil {
            ring[cursor] = frame
            cursor = (cursor + 1) % ring.count
            if active {
                run += 1
                // Loading audio can contribute lead-in and classifier duration, but
                // only pitched speech during playout can confirm the interruption.
                if !beforeStart, let period = pitch(input) {
                    if let previous = pitches.last, pitches.count >= 3, pitches.allSatisfy({ $0 == previous }), abs(previous - period) * 3 > previous {
                        run = 1
                        pitches.removeAll(keepingCapacity: true)
                    }
                    pitches.append(period)
                }
            } else {
                run = 0
                pitches.removeAll(keepingCapacity: true)
            }
            if beforeStart {
                // Keep at most five frames of classifier credit. The full opening
                // stays in the ring for the consonant walk-back below.
                run = min(run, 5)
                return []
            }
            // Only an uninterrupted first run can use the ordinary tap's duration.
            // The three pitched frames still have to come from physical playback.
            let prior = cursor == run ? opening?.activeFrames ?? 0 : 0
            guard run + prior >= 6, pitches.count >= 3, pitches.max()! - pitches.min()! >= 2 else {
                if run >= 9 { run = 0; pitches.removeAll(keepingCapacity: true) }
                return []
            }
            let frames = (ring[cursor...] + ring[..<cursor]).compactMap { $0 }
            let onset = openingIndex(frames, before: frames.count - run)
            let lead = frames.prefix(onset).map { Frame(pcm: $0.pcm, endNs: $0.endNs, active: false) }
            let first = frames[onset]
            updateVoice(frame)
            var result = lead + [Frame(pcm: first.pcm, endNs: first.endNs, active: true)] + frames.dropFirst(onset + 1)
            defer { opening = nil }
            if let opening, onset <= 2 {
                // Keep sample time continuous across the required pause without
                // copying unrelated audio or shifting the physical speech onset.
                let boundary = frames[0].endNs - Int64(frames[0].pcm.count) * Segment.sampleNs
                let count = Int((boundary - opening.startNs) / Segment.sampleNs)
                if count >= opening.samples.count {
                    let pcm = opening.samples + Array(repeating: Float.zero, count: count - opening.samples.count)
                    result.insert(Frame(pcm: pcm, endNs: opening.startNs + Int64(count) * Segment.sampleNs, active: true), at: 0)
                }
            }
            return result
        }
        if active { updateVoice(frame) }
        return [frame]
    }

    // Keep the PCM even when a frame is not evidence of continuation.
    // Require fresh pitch variation so a steady tone cannot buy more time.
    private mutating func continuingSpeech(_ input: [Float], classified: Bool) -> Bool {
        guard lastVoiceUs != nil else { return classified }
        guard classified, let period = pitch(input) else {
            continuationPitch = nil
            return false
        }
        guard let previous = continuationPitch, abs(period - previous.period) >= 2 else {
            continuationPitch = (period, (continuationPitch?.frames ?? 0) + 1)
            return false
        }
        continuationPitch = nil
        return true
    }

    private mutating func updateVoice(_ frame: Frame) {
        awaitingConfirmation = false
        let last = frame.pcm.lastIndex { abs($0) > SpeechGate.activityFloor } ?? frame.pcm.count - 1
        lastVoiceUs = (frame.endNs - Int64(frame.pcm.count - last - 1) * Segment.sampleNs) / 1000
        closeAtUs = lastVoiceUs! + ConversationTiming.graceUs
    }
}
