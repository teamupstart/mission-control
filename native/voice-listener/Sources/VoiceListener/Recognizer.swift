import CoreML
import FluidAudio
import Foundation

struct TimedWord: Encodable {
    var text: String
    let startMs: Double
    let endMs: Double
}

struct Utterance: Encodable {
    struct Transcript: Encodable {
        let text: String
        let words: [TimedWord]
    }

    let id = UUID().uuidString
    let backend = "fluidaudio"
    let text: String
    let words: [TimedWord]
    let capturedAt: Int64
    let beforeInboxRewrite: Transcript?

    init(text: String, words: [TimedWord], capturedAt: Int64, beforeInboxRewrite: Transcript? = nil,
         deferInboxRewrite: Bool = false) {
        self.text = text
        self.words = words
        self.capturedAt = capturedAt
        self.beforeInboxRewrite = beforeInboxRewrite.flatMap { original in
            let keepOriginal = deferInboxRewrite
                ? original.text != text
                : Recognizer.needsInboxRewriteValidation(original.text, text)
            return keepOriginal ? original : nil
        }
    }
}

extension Utterance: HoldTranscript {
    /// Word timings stay relative to the first phrase's first sample, which also dates the message.
    static func message(_ phrases: [(segment: Segment, transcript: Utterance?)]) -> Utterance? {
        guard let first = phrases.first?.segment else { return nil }
        func joined(original: Bool) -> Transcript {
            var text: [String] = []
            var words: [TimedWord] = []
            for (segment, transcript) in phrases {
                guard let transcript else { continue }
                let source = original ? transcript.beforeInboxRewrite : nil
                let offsetMs = Double(segment.startNs - first.startNs) / 1_000_000
                text.append(source?.text ?? transcript.text)
                words += (source?.words ?? transcript.words).map {
                    TimedWord(text: $0.text, startMs: $0.startMs + offsetMs, endMs: $0.endMs + offsetMs)
                }
            }
            return Transcript(text: text.joined(separator: " "), words: words)
        }
        let corrected = joined(original: false)
        guard !corrected.text.isEmpty else { return nil }
        // A held command may span phrases. Decide whether to send the original only after joining.
        let original = phrases.contains(where: { $0.transcript?.beforeInboxRewrite != nil }) ? joined(original: true) : nil
        return Utterance(text: corrected.text, words: corrected.words, capturedAt: first.capturedAt, beforeInboxRewrite: original)
    }
}

struct Recognizer {
    typealias InboxRewriteCheck = (String, String) async -> Bool

    let asr: AsrManager
    let ctc: CtcModels?
    let cpuOnly: Bool
    let permitsInboxRewrite: InboxRewriteCheck?

    init(directory: URL, permitsInboxRewrite: InboxRewriteCheck? = nil) async throws {
        self.permitsInboxRewrite = permitsInboxRewrite
        // Vocabulary rescoring can emit transcript fragments at debug level.
        AppLogger.minimumLevel = .fault
        AppLogger.mirrorsToConsole = false
        // FluidAudio owns overlapping windows, token merging and global timestamps.
        // A single worker keeps long-form inference within one encoder workspace.
        asr = AsrManager(config: ASRConfig(parallelChunkConcurrency: 1))
        // ANE model compilation can wait indefinitely in the confined process. Use the
        // same installed models on the CPU without granting access to shared writable caches.
        let confined = ProcessInfo.processInfo.environment["MISSION_VOICE_LISTENER_INSTANCE"] != nil
        let config = AsrModels.defaultConfiguration()
        if confined { config.computeUnits = .cpuOnly }
        cpuOnly = config.computeUnits == .cpuOnly
        let models = try AsrModels.loadLocal(from: directory.appending(path: "parakeet-tdt-0.6b-v2-coreml"),
                                             version: .v2, configuration: config)
        try await asr.loadModels(models)
        let ctcDirectory = directory.appending(path: "parakeet-ctc-110m-coreml")
        // The CTC loader alone also succeeds on a partial install missing the
        // tokenizer. A roster cannot be primed from that directory.
        if (try? await CtcTokenizer.load(from: ctcDirectory)) != nil {
            if confined {
                ctc = try? Self.localCTC(ctcDirectory, config)
            } else {
                ctc = try? await CtcModels.loadDirect(from: ctcDirectory)
            }
        } else {
            ctc = nil
        }
    }

    private static func localCTC(_ directory: URL, _ config: MLModelConfiguration) throws -> CtcModels {
        // loadDirect fixes the encoder to the Neural Engine. Construct the same CTC
        // container from the verified local files with the supervised compute units.
        let vocabulary = try JSONDecoder().decode([Int: String].self, from: Data(contentsOf: directory.appending(path: "vocab.json")))
        return try CtcModels(melSpectrogram: MLModel(contentsOf: directory.appending(path: "MelSpectrogram.mlmodelc"), configuration: config),
                             encoder: MLModel(contentsOf: directory.appending(path: "AudioEncoder.mlmodelc"), configuration: config),
                             configuration: config, vocabulary: vocabulary, directory: directory)
    }

    /// Primes the roster for the opening address, and the custom words, one session per boost
    /// level in use, for every word of every phrase. Nil without the CTC models or anything to prime.
    func prime(_ roster: [String], words: [VocabularyWord] = []) async throws -> Boosting? {
        guard let ctc, !(roster.isEmpty && words.isEmpty) else { return nil }
        let address = roster.isEmpty ? nil : try await VocabularyBoostingSession(
            vocabulary: CustomVocabularyContext(terms: roster.map { CustomVocabularyTerm(text: $0) }), ctcModels: ctc)
        var sessions: [VocabularyBoostingSession] = []
        // Strong first: where two levels propose overlapping words, the stronger one is kept.
        for level in Self.boostLevels {
            let terms = words.filter { Self.boostLevel($0.boost) == level }.map {
                CustomVocabularyTerm(text: $0.word, aliases: $0.heardAs.isEmpty ? nil : $0.heardAs)
            }
            guard !terms.isEmpty else { continue }
            sessions.append(try await VocabularyBoostingSession(vocabulary: CustomVocabularyContext(terms: terms), ctcModels: ctc,
                                                                thresholds: Self.thresholds(for: level)))
        }
        return Boosting(address: address, words: sessions, roster: roster)
    }

    /// What a decode is primed with.
    struct Boosting {
        /// The roster, rescored over the opening window and applied only to the opening address.
        let address: VocabularyBoostingSession?
        /// The custom words, rescored over the whole phrase.
        let words: [VocabularyBoostingSession]
        let roster: [String]
        /// The same priming for a phrase that cannot carry an address: a later phrase, or dictation.
        var withoutAddress: Boosting? { words.isEmpty ? nil : Boosting(address: nil, words: words, roster: roster) }
    }

    static let boostLevels = ["strong", "normal", "gentle"]
    static func boostLevel(_ boost: String) -> String { boostLevels.contains(boost) ? boost : "normal" }

    /// Dictation-safe thresholds for each boost. FluidAudio's defaults (cbw 4.5, similarity about 0.5)
    /// favor recall; here a custom word never wins on bias alone above Strong's small margin, and its
    /// spelling must stay close to the heard words or a heard-as form. Normal is FluidAudio's own
    /// dictation setting (cbw 0, similarity 0.7, #967).
    static func thresholds(for boost: String) -> VocabularyBoostingSession.Thresholds {
        switch boostLevel(boost) {
        case "gentle": return .init(cbw: -1, minSimilarity: 0.8)
        case "strong": return .init(cbw: 1, minSimilarity: 0.6)
        default: return .init(cbw: 0, minSimilarity: 0.7)
        }
    }

    /// Word-aligned token windows no longer than the model's window, so a phrase of any length is
    /// rescored in full. A window always starts on a word's first token and holds at least one word.
    static func rescoreWindows(_ tokens: [TokenTiming], maxSeconds: Double = ASRConstants.maxDurationSeconds) -> [Range<Int>] {
        var windows: [Range<Int>] = []
        var start = tokens.firstIndex { isWordBoundary($0.token) } ?? tokens.endIndex
        while start < tokens.endIndex {
            let origin = tokens[start].startTime
            var end = start + 1
            var cut: Int?
            while end < tokens.endIndex {
                if isWordBoundary(tokens[end].token) { cut = end }
                if tokens[end].endTime - origin > maxSeconds { break }
                end += 1
            }
            if end == tokens.endIndex { cut = end }
            // A single word longer than the window is its own window, rescored with what fits; the
            // next window starts at the following word, so later words keep their own audio.
            let stop = cut ?? (tokens[end...].firstIndex { isWordBoundary($0.token) } ?? tokens.endIndex)
            windows.append(start..<stop)
            start = stop
        }
        return windows
    }

    /// One custom word the rescorer proposes for `range`, which it heard as `original`.
    struct WordReplacement { let range: Range<Int>; let original: String; let word: String }

    /// "cancel" and the focus verbs, as `VOICE_CUSTOM_WORD_GUARDS` derives them in `src/shared/voice-custom-words.ts`.
    /// Built from the same verb constants the focus check reads, which `test/voice-custom-words.test.ts`
    /// pins to `src/shared/voice-focus-verbs.ts`.
    static let guardWords: Set<String> = Set(["cancel", focusVerb]).union(switchVerbs)
    static func core<S: StringProtocol>(_ word: S) -> String {
        word.trimmingCharacters(in: CharacterSet.alphanumerics.inverted).replacingOccurrences(of: "’", with: "'").lowercased()
    }

    // The generated grammar is a required invariant of the rewrite guard.
    private static let inboxPattern = try! NSRegularExpression(pattern: InboxCommandGrammar.pattern)
    static func matchesInboxCommand(_ text: String) -> Bool {
        let normalized = text.precomposedStringWithCanonicalMapping.lowercased()
        return inboxPattern.firstMatch(in: normalized, range: NSRange(normalized.startIndex..., in: normalized)) != nil
    }

    // Both the approval request and the routing payload use this rule for complete transcripts.
    fileprivate static func needsInboxRewriteValidation(_ original: String, _ corrected: String) -> Bool {
        original != corrected && (matchesInboxCommand(original) || matchesInboxCommand(corrected))
    }

    // Holds send both versions when either joined transcript is Inbox-shaped. The daemon
    // checks the whole hold before routing, so a pause cannot turn its first phrase into a command.
    private static func inboxRewriteAllowed(_ original: String, _ corrected: String, deferred: Bool,
                                            check: InboxRewriteCheck?) async -> Bool {
        guard !deferred, needsInboxRewriteValidation(original, corrected) else { return true }
        return await check?(original, corrected) ?? false
    }

    /// Writes the custom words the rescorer proposed into the transcript, under the same guards the
    /// daemon keeps: never over Cancel or a focus verb, the separator word, the wake word or a roster name, never
    /// inside the opening address, and only where the proposal names the words it replaces. The
    /// word keeps its own spelling, and the heard words' outer punctuation.
    static func applyCustomWords(_ proposals: [WordReplacement], roster: [String], separator: String?, wakeWord: String? = nil,
                                 protecting protected: Range<Int>?, deferInboxRewrite: Bool = false, checkInboxRewrite: InboxRewriteCheck? = nil,
                                 text: inout String, words: inout [TimedWord]) async {
        guard !proposals.isEmpty,
              text.split(whereSeparator: { $0.isWhitespace }).joined(separator: " ") == words.map(\.text).joined(separator: " ")
        else { return }
        let names = Set(roster.flatMap { $0.split(whereSeparator: { $0.isWhitespace }).map { core($0) } })
        let blocked = guardWords.union(names).union([separator, wakeWord].compactMap { $0.map { core($0) } })
        var accepted: [WordReplacement] = []
        for proposal in proposals {
            let range = proposal.range
            guard !range.isEmpty, range.upperBound <= words.count,
                  !(protected.map { $0.overlaps(range) } ?? false),
                  !accepted.contains(where: { $0.range.overlaps(range) }),
                  !range.contains(where: { blocked.contains(core(words[$0].text)) }) else { continue }
            let heard = words[range].map { core($0.text) }.joined(separator: " ")
            let original = proposal.original.split(whereSeparator: { $0.isWhitespace }).map { core($0) }.joined(separator: " ")
            let target = proposal.word.split(whereSeparator: { $0.isWhitespace }).map { core($0) }.joined(separator: " ")
            guard heard == original, heard != target else { continue }
            accepted.append(proposal)
        }
        guard !accepted.isEmpty else { return }
        var correctedWords = words
        for proposal in accepted.sorted(by: { $0.range.lowerBound > $1.range.lowerBound }) {
            let range = proposal.range
            let first = words[range.lowerBound].text, last = words[range.upperBound - 1].text
            let lead = String(first.prefix { !$0.isLetter && !$0.isNumber })
            let trail = String(last.reversed().prefix { !$0.isLetter && !$0.isNumber && !"+#".contains($0) }.reversed())
            var spelling = proposal.word.split(separator: " ").map(String.init)
            // A word with any capital is written as spelled; an all-lowercase one takes a capital only
            // where the heard word had one, as `withHeardCase` does in src/shared/voice-custom-words.ts.
            if proposal.word == proposal.word.lowercased(), let heardFirst = first.first(where: { $0.isLetter || $0.isNumber }),
               heardFirst.isUppercase, let wordFirst = spelling[0].first {
                spelling[0] = wordFirst.uppercased() + spelling[0].dropFirst()
            }
            spelling[0] = lead + spelling[0]
            spelling[spelling.count - 1] += trail
            var startMs = words[range.lowerBound].startMs
            let endMs = words[range.upperBound - 1].endMs
            let step = (endMs - startMs) / Double(spelling.count)
            let replaced = spelling.enumerated().map { index, part in
                let next = index == spelling.count - 1 ? endMs : min(endMs, startMs + step)
                defer { startMs = next }
                return TimedWord(text: part, startMs: startMs, endMs: next)
            }
            correctedWords.replaceSubrange(range, with: replaced)
        }
        let correctedText = correctedWords.map(\.text).joined(separator: " ")
        guard await inboxRewriteAllowed(text, correctedText, deferred: deferInboxRewrite, check: checkInboxRewrite) else { return }
        text = correctedText
        words = correctedWords
    }

    /// Rescores every window of the phrase with each custom-word session and collects the proposals,
    /// their word ranges counted over the whole phrase.
    func customWordProposals(_ boosting: Boosting, tokens: [TokenTiming], samples: [Float]) async -> [WordReplacement] {
        var proposals: [WordReplacement] = []
        let windows = Self.rescoreWindows(tokens)
        for session in boosting.words {
            for window in windows {
                let origin = tokens[window.lowerBound].startTime
                let firstSample = min(samples.count, max(0, Int(origin * Double(ASRConstants.sampleRate))))
                let shift = Double(firstSample) / Double(ASRConstants.sampleRate)
                let local = tokens[window].map {
                    TokenTiming(token: $0.token, tokenId: $0.tokenId, startTime: max(0, $0.startTime - shift),
                                endTime: max(0, $0.endTime - shift), confidence: $0.confidence)
                }
                let audio = Array(samples[firstSample..<min(samples.count, firstSample + ASRConstants.maxModelSamples)])
                let offset = buildWordTimings(from: Array(tokens[..<window.lowerBound])).count
                let text = buildWordTimings(from: local).map(\.word).joined(separator: " ")
                guard let output = await session.rescore(text: text, tokenTimings: local, audioSamples: audio) else { continue }
                for replacement in output.replacements where replacement.shouldReplace {
                    guard let range = replacement.wordRange, let word = replacement.replacementWord else { continue }
                    proposals.append(WordReplacement(range: (range.lowerBound + offset)..<(range.upperBound + offset),
                                                     original: replacement.originalWord, word: word))
                }
            }
        }
        return proposals
    }

    /// The spoken word without attached sentence and clause marks, compared the way the daemon
    /// compares the separator. Quotes and brackets stay, so a quoted “"Bagel"” is ordinary text.
    static let separatorBoundary = CharacterSet(charactersIn: ".,;:!?…").union(.whitespacesAndNewlines)
    static func bareWord<S: StringProtocol>(_ word: S) -> String {
        word.trimmingCharacters(in: separatorBoundary).replacingOccurrences(of: "’", with: "'").lowercased()
    }

    /// The focus command's verbs, as `src/shared/voice-focus-verbs.ts` spells them: "focus" on its own,
    /// and "switch" or "swap" when one of the forms of "to" follows.
    static let focusVerb = "focus"
    static let switchVerbs: Set<String> = ["switch", "swap"]
    static let toForms: Set<String> = ["to", "two", "too", "2"]

    /// Whether the word at `index` is a focus verb: "focus", or "switch" or "swap" before a "to".
    static func isFocusVerb(_ words: [TimedWord], at index: Int) -> Bool {
        func bare(_ i: Int) -> String { words[i].text.trimmingCharacters(in: .punctuationCharacters).lowercased() }
        let word = bare(index)
        if word == focusVerb { return true }
        return switchVerbs.contains(word) && index + 1 < words.count && toForms.contains(bare(index + 1))
    }

    /// How many words at the start of a phrase the daemon searches for the wake word (`VOICE_WAKE_WORD_WINDOW`).
    static let wakeWordWindow = 3

    /// Where a phrase's address starts: the first word, or the word after the wake word while one is
    /// required. Nil when the wake word is not there with its own spelling. The daemon may still
    /// recognize it by sound, so nothing in that phrase is taken for a misheard name.
    static func addressStart(_ words: [TimedWord], wakeWord: String?) -> Int? {
        guard let wakeWord else { return 0 }
        return words.prefix(wakeWordWindow).firstIndex { bareWord($0.text) == bareWord(wakeWord) }.map { $0 + 1 }
    }

    /// Corrects a misheard name where the phrase's address starts. After a wake word, the rest of the phrase is
    /// corrected under the same rules as a whole phrase, and the words up to the wake word stay as heard.
    static func applyAddressCorrection(_ name: String, in range: Range<Int>, roster: [String], separator: String?, wakeWord: String?,
                                       deferInboxRewrite: Bool = false, checkInboxRewrite: InboxRewriteCheck? = nil,
                                       text: inout String, words: inout [TimedWord]) async {
        guard let start = addressStart(words, wakeWord: wakeWord), range.lowerBound == start, range.upperBound <= words.count else { return }
        let parts = text.split(maxSplits: start, whereSeparator: { $0.isWhitespace })
        guard parts.count == start + 1, parts.prefix(start).map(String.init) == words.prefix(start).map(\.text),
              let first = parts[start].firstIndex(where: { !$0.isWhitespace }) else { return }
        let lead = text[..<first]
        var rest = String(text[first...])
        var restWords = Array(words[start...])
        await applyAddressCorrection(name, in: 0..<range.count, roster: roster, separator: separator,
                                     deferInboxRewrite: deferInboxRewrite, checkInboxRewrite: checkInboxRewrite, text: &rest, words: &restWords)
        text = lead + rest
        words.replaceSubrange(start..., with: restWords)
    }

    static func applyAddressCorrection(_ name: String, in range: Range<Int>, roster: [String], separator: String? = nil,
                                       deferInboxRewrite: Bool = false, checkInboxRewrite: InboxRewriteCheck? = nil,
                                       text: inout String, words: inout [TimedWord]) async {
        guard range.lowerBound == 0, !range.isEmpty, range.upperBound <= words.count else { return }
        // Let the router interpret a standalone Cancel, including its original quotation marks.
        // A roster suggestion for that one word would erase the control before routing.
        guard text.trimmingCharacters(in: .punctuationCharacters.union(.whitespacesAndNewlines)).lowercased() != "cancel" else { return }
        // Likewise an Always-on capture that opens with the separator word: the daemon splits there.
        // Only a call sign spelled the same way may claim it.
        if let separator, let opening = text.split(whereSeparator: { $0.isWhitespace }).first,
           bareWord(opening) == bareWord(separator), bareWord(name) != bareWord(separator) { return }
        // Never rewrite the focus verb, alone or inside a longer replacement: the router reads
        // "focus Steve" and "switch to Steve" as a command, and a roster spelling over the verb
        // would turn it into an address. A word before the verb is still corrected, as D12
        // decided, although a roster name there also makes an address (docs/voice.md, "Focus
        // command measurements").
        // Compared without any punctuation, quotes included: the daemon's grammar reads “focus Steve” as the
        // command too, and this is how the correction below compares its own source words.
        guard !range.contains(where: { isFocusVerb(words, at: $0) }) else { return }
        let tokens = text.split(maxSplits: range.count, whereSeparator: { $0.isWhitespace }).prefix(range.count)
        guard tokens.count == range.count, let first = tokens.first, let last = tokens.last,
              let start = first.firstIndex(where: { $0.isLetter || $0.isNumber }),
              let end = last.lastIndex(where: { $0.isLetter || $0.isNumber }), start <= end else { return }
        // Match the timed address against the original text. A comma inside the span ends the address.
        let address = text[start...end]
        guard address.allSatisfy({ $0.isLetter || $0.isNumber || $0.isWhitespace || "'’-".contains($0) }) else { return }
        let source = words[range].map { $0.text.trimmingCharacters(in: .punctuationCharacters).lowercased() }
        guard address.split(whereSeparator: { $0.isWhitespace }).map({ $0.lowercased() }) == source else { return }
        var spelling = name.split(whereSeparator: { $0.isWhitespace }).map(String.init)
        guard !spelling.isEmpty else { return }
        let remainder = text[start...]
        let comma = remainder.firstIndex(of: ",")
        let leading = remainder[..<(comma ?? remainder.endIndex)].split(whereSeparator: { $0.isWhitespace })
        let endsAtComma = comma.map { text[text.index(after: end)..<$0].allSatisfy({ $0.isWhitespace }) } ?? false
        // A comma beyond the proposed name can punctuate the message. A comma within
        // its word count can delimit an address for which CTC matched only a prefix.
        if !endsAtComma && (range.count > 1 || (comma != nil && leading.count <= spelling.count)) { return }
        // The decoder may already identify the recipient, even if CTC proposes
        // replacing only the first word of a longer exact address.
        let hasExactAddress = roster.contains { term in
            let parts = term.split(whereSeparator: { $0.isWhitespace })
            guard !parts.isEmpty, endsAtComma ? leading.count == parts.count : leading.count >= parts.count else { return false }
            let decoded = leading.prefix(parts.count).joined(separator: " ").trimmingCharacters(in: .punctuationCharacters)
            return decoded.lowercased() == parts.joined(separator: " ").trimmingCharacters(in: .punctuationCharacters).lowercased()
        }
        guard !hasExactAddress else { return }

        spelling[0] = String(first[..<start]) + spelling[0]
        spelling[spelling.count - 1] += last[last.index(after: end)...]
        var correctedText = text
        correctedText.replaceSubrange(start...end, with: name)
        guard await inboxRewriteAllowed(text, correctedText, deferred: deferInboxRewrite, check: checkInboxRewrite) else { return }
        text = correctedText
        if spelling.count == range.count {
            for (index, part) in zip(range, spelling) { words[index].text = part }
            return
        }

        // CTC supplies only the corrected spelling. Estimate interior boundaries
        // evenly while retaining the exact decoder endpoints for the whole name.
        var startMs = words[range.lowerBound].startMs
        let endMs = words[range.upperBound - 1].endMs
        let duration = (endMs - startMs) / Double(spelling.count)
        let corrected = spelling.enumerated().map { index, part in
            let next = index == spelling.count - 1 ? endMs : min(endMs, startMs + duration)
            let word = TimedWord(text: part, startMs: startMs, endMs: next)
            startMs = next
            return word
        }
        words.replaceSubrange(range, with: corrected)
    }

    /// The speech helper emits a fixed 44-byte mono PCM16 header. Keep the
    /// leading silence in the samples so times stay relative to player start.
    static func playbackReference(_ wav: Data) throws -> [Float] {
        let (samples, rate) = try wav.withUnsafeBytes { bytes -> ([Float], Double) in
            guard bytes.count >= 44 else { throw CaptureError.format }
            let rate = bytes.loadUnaligned(fromByteOffset: 24, as: UInt32.self)
            let size = Int(bytes.loadUnaligned(fromByteOffset: 40, as: UInt32.self))
            guard rate > 0, size > 0, size <= bytes.count - 44, size.isMultiple(of: 2),
                  bytes.loadUnaligned(fromByteOffset: 20, as: UInt16.self) == 1,
                  bytes.loadUnaligned(fromByteOffset: 22, as: UInt16.self) == 1,
                  bytes.loadUnaligned(fromByteOffset: 34, as: UInt16.self) == 16 else { throw CaptureError.format }
            let pcm = stride(from: 44, to: 44 + size, by: 2).map {
                Float(bytes.loadUnaligned(fromByteOffset: $0, as: Int16.self)) / 32768
            }
            return (pcm, Double(rate))
        }
        return try AudioConverter().resample(samples, from: rate)
    }

    func playbackWords(_ wav: Data, recovery: Bool, alignment: inout PlaybackAlignment) async throws -> [PlaybackWord] {
        let mono = try Self.playbackReference(wav)
        // Give the decoders extra right context on the second pass without
        // moving any onset or changing the WAV sent to the player.
        let input = recovery ? mono + Array(repeating: Float.zero, count: 3200) : mono
        try Task.checkCancellation()
        var decoder = TdtDecoderState.make(decoderLayers: await asr.decoderLayerCount)
        let result = try await asr.transcribe(input, decoderState: &decoder)
        let tokens = result.tokenTimings ?? []
        let primary = tokens.map { PlaybackWord(text: $0.token, startMs: $0.startTime * 1000) }
        if !recovery { alignment.firstTokens = primary }
        let words = buildWordTimings(from: tokens).map { PlaybackWord(text: $0.word, startMs: $0.startTime * 1000) }
        return try await alignedPlaybackWords(words, mono: mono, recovery: recovery, alignment: &alignment, primary: primary)
    }

    // The installed English decoder can transcribe Japanese phonetically.
    // Read each caption segment locally, keeping the daemon's boundaries.
    private static func readings(_ word: String) -> [String] {
        let latin = CFOptionFlags(kCFStringTokenizerAttributeLatinTranscription)
        guard let tokenizer = CFStringTokenizerCreate(nil, word as CFString, CFRange(location: 0, length: word.utf16.count),
            latin | CFOptionFlags(kCFStringTokenizerUnitWord), Locale(identifier: "ja") as CFLocale) else { return [] }
        var reading = ""
        while !CFStringTokenizerAdvanceToNextToken(tokenizer).isEmpty {
            guard let part = CFStringTokenizerCopyCurrentTokenAttribute(tokenizer, latin) as? String else { return [] }
            reading += part.lowercased()
        }
        guard !reading.isEmpty else { return [] }
        // The topic particle is pronounced wa. English ASR can hear its
        // consonant as v, omit devoiced vowels, or shorten a long o.
        if word == "は" { return ["wa", "va", reading] }
        let shortened = reading.replacingOccurrences(of: "ou", with: "o")
            .replacingOccurrences(of: "([ksthp])[iu](?=[ksthp])", with: "$1", options: .regularExpression)
        return [reading, shortened]
    }

    /// Compare the entire sequence without decoder spaces. A timestamp belongs
    /// only to the segment in which its token starts. A token spanning a boundary
    /// cannot supply the next onset, and a gap ends the confirmed prefix.
    static func segmentedPlayback(_ reference: [String], primary: [PlaybackWord], secondary: [PlaybackWord],
                                  phonetic: Bool = false) -> [PlaybackWord] {
        guard reference.count > 1 else { return [] }
        let heard = primary.map(\.key).joined()
        guard !heard.isEmpty, secondary.map(\.key).joined() == heard else { return [] }
        let onsets = [primary, secondary].map { tokens in
            var times: [Int: Double] = [:]
            var offset = 0
            for token in tokens where !token.key.isEmpty {
                times[offset] = token.startMs
                offset += token.key.count
            }
            return times
        }
        var rest = heard[...]
        var offset = 0
        var result: [PlaybackWord] = []
        for (index, word) in reference.enumerated() {
            let variants = phonetic ? readings(word) : [word]
            guard let match = variants.first(where: { rest.hasPrefix($0) }) else { return [] }
            let end = offset + match.count
            // Wait for the complete initial consonant when the decoder
            // splits a digraph across frames.
            let initial = phonetic && ["sh", "ch", "ts"].contains(String(match.prefix(2))) ? 2 : 1
            // Use the later observation if both decodes timed this segment.
            let starts = onsets.compactMap { times -> Double? in
                if let time = times[offset + initial - 1] { return time }
                return (offset..<end).lazy.compactMap { times[$0] }.first
            }
            if index == result.count, let start = starts.max() {
                result.append(PlaybackWord(text: word, startMs: start))
            }
            rest = rest.dropFirst(match.count)
            offset = end
        }
        return rest.isEmpty ? result : []
    }

    /// Reassemble each word before comparing the two decodes. An insertion
    /// or omission ends agreement even if adjacent words share a subword.
    static func playbackPrefix(_ words: [PlaybackWord], tokens: [PlaybackWord],
                               alignment: PlaybackAlignment = PlaybackAlignment()) -> [PlaybackWord] {
        var decoded: [PlaybackWord] = []
        for token in tokens {
            if token.text.hasPrefix("▁") || token.text.hasPrefix(" ") {
                decoded.append(PlaybackWord(text: String(token.text.dropFirst()), startMs: token.startMs))
            } else if let last = decoded.popLast() {
                decoded.append(PlaybackWord(text: last.text + token.text, startMs: last.startMs))
            }
        }
        let spoken = words.filter { !$0.key.isEmpty }
        let evidence = decoded.filter { !$0.key.isEmpty }
        var prefix: [PlaybackWord] = []
        for (index, word) in spoken.enumerated() {
            // The WAV's first audible sample can establish the opening word alone.
            if index == 0 { prefix.append(word) }
            guard index < evidence.count else { break }
            var start = evidence[index].startMs
            if word.key != evidence[index].key {
                // A spelling disagreement needs full-word acoustic support at
                // this same position within one 80 ms CTC frame. Never guess
                // from a shared initial or bridge inserted or missing words.
                guard alignment.reference.count == spoken.count, evidence.count == spoken.count,
                      alignment.alternatives.count == spoken.count, alignment.reference[index] == word.key,
                      let alternate = alignment.alternatives[index].first(where: {
                          $0.key == word.key && abs($0.startMs - start) <= 80
                      }) else { break }
                start = max(start, alternate.startMs)
            }
            if index > 0 {
                prefix.append(PlaybackWord(text: word.text, startMs: max(word.startMs, start)))
            }
        }
        return prefix
    }

    func alignedPlaybackWords(_ words: [PlaybackWord], mono: [Float], recovery: Bool,
                              alignment: inout PlaybackAlignment, primary: [PlaybackWord] = []) async throws -> [PlaybackWord] {
        var tokens: [PlaybackWord] = []
        if words.count > 1 || alignment.reference.count > 1, let ctc {
            let spotter = CtcKeywordSpotter(models: ctc)
            // Short clips can lose edge tokens. Give the recovery pass up to
            // two seconds of same-speaker context beyond the clip. Only
            // frames from the original interval can establish word times.
            let input = recovery ? mono + mono.prefix(32_000) : mono
            let result = try await spotter.spotKeywordsWithLogProbs(audioSamples: input, customVocabulary: CustomVocabularyContext(terms: []))
            try Task.checkCancellation()
            var previous: Int?
            for (frame, scores) in result.logProbs.enumerated() {
                let start = Double(frame) * result.frameDuration
                if start * 16_000 >= Double(mono.count) { break }
                guard let id = scores.indices.max(by: { scores[$0] < scores[$1] }) else { continue }
                defer { previous = id }
                guard id != previous, id != spotter.blankId, let token = ctc.vocabulary[id] else { continue }
                if !recovery && (token.hasPrefix("▁") || token.hasPrefix(" ")) {
                    // Keep only competing word starts at least half as likely
                    // as the best token. The scores are log probabilities.
                    let cutoff = scores[id] - log(Float(2))
                    let alternatives = scores.indices.compactMap { index -> PlaybackWord? in
                        guard index != id, scores[index] >= cutoff, let value = ctc.vocabulary[index],
                              value.hasPrefix("▁") || value.hasPrefix(" ") else { return nil }
                        return PlaybackWord(text: String(value.dropFirst()), startMs: start * 1000)
                    }
                    alignment.alternatives.append(alternatives)
                }
                tokens.append(PlaybackWord(text: token, startMs: start * 1000))
            }
        }
        var prefix = Self.playbackPrefix(words, tokens: tokens, alignment: alignment)
        if recovery, alignment.reference.count > 1 {
            var segments = Self.segmentedPlayback(alignment.reference, primary: primary, secondary: tokens)
            // CTC has no kana vocabulary. Require both differently padded
            // primary decodes to agree on the full reading instead.
            if segments.isEmpty, alignment.reference.joined().range(of: "[ぁ-んァ-ヶ]", options: .regularExpression) != nil {
                let romanized = primary.map(\.key).joined() != alignment.reference.joined()
                segments = Self.segmentedPlayback(alignment.reference, primary: primary,
                                                  secondary: alignment.firstTokens, phonetic: romanized)
            }
            if !segments.isEmpty { prefix = segments }
        }
        var aligned: [PlaybackWord] = []
        for word in prefix {
            var onset = max(0, Int(ceil(word.startMs * 16)))
            while onset < mono.count && abs(mono[onset]) < 0.003 { onset += 1 }
            guard onset < mono.count, Double(onset) / 16 > (aligned.last?.startMs ?? -1) else { break }
            aligned.append(PlaybackWord(text: word.text, startMs: Double(onset) / 16))
        }
        return aligned
    }

    func transcribe(_ segment: Segment, boosting: Boosting?, separator: String? = nil, wakeWord: String? = nil, deferInboxRewrite: Bool = false,
                    onAddressSuggestion: ((String, Range<Int>) -> Void)? = nil) async throws -> Utterance? {
        var decoder = TdtDecoderState.make(decoderLayers: await asr.decoderLayerCount)
        let result = try await asr.transcribe(segment.samples, decoderState: &decoder)
        try Task.checkCancellation()
        let tokens = result.tokenTimings ?? []
        // Only the opening address is eligible for roster correction.
        // Bound the CTC pass independently of the length of the message.
        let addressSamples = ASRConstants.maxModelSamples
        let boosted = await boosting?.address?.rescore(text: result.text,
                                                       tokenTimings: tokens.filter { $0.endTime <= ASRConstants.maxDurationSeconds },
                                                       audioSamples: Array(segment.samples.prefix(addressSamples)))
        var text = result.text.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !text.isEmpty else { return nil }
        var words = buildWordTimings(from: tokens).map {
            TimedWord(text: $0.word, startMs: $0.startTime * 1000, endMs: $0.endTime * 1000)
        }
        let original = Utterance.Transcript(text: text, words: words)
        let addressStart = Self.addressStart(words, wakeWord: wakeWord)
        let address = boosted?.replacements.first(where: { $0.shouldReplace && $0.wordRange?.lowerBound == addressStart })
        // Custom words first, over the whole phrase but never inside the address the roster may correct, nor in
        // the words before it, which end with the wake word and are dropped with it.
        let protected = address?.wordRange.map { 0..<$0.upperBound }
        if let boosting, !boosting.words.isEmpty {
            let proposals = await customWordProposals(boosting, tokens: tokens, samples: segment.samples)
            try Task.checkCancellation()
            await Self.applyCustomWords(proposals, roster: boosting.roster, separator: separator, wakeWord: wakeWord, protecting: protected,
                                        deferInboxRewrite: deferInboxRewrite, checkInboxRewrite: permitsInboxRewrite, text: &text, words: &words)
        }
        if let boosting, let address, let range = address.wordRange, let name = address.replacementWord {
            onAddressSuggestion?(name, range)
            await Self.applyAddressCorrection(name, in: range, roster: boosting.roster, separator: separator, wakeWord: wakeWord,
                                              deferInboxRewrite: deferInboxRewrite, checkInboxRewrite: permitsInboxRewrite,
                                              text: &text, words: &words)
        }
        return Utterance(text: text, words: words, capturedAt: segment.capturedAt,
                         beforeInboxRewrite: original, deferInboxRewrite: deferInboxRewrite)
    }
}

extension Recognizer: SegmentTranscriber {
    func transcribe(_ segment: Segment, boosting: Boosting?, separator: String?, wakeWord: String?, deferInboxRewrite: Bool) async throws -> Utterance? {
        try await transcribe(segment, boosting: boosting, separator: separator, wakeWord: wakeWord, deferInboxRewrite: deferInboxRewrite, onAddressSuggestion: nil)
    }
}
