import CoreML
import FluidAudio
import Foundation

struct TimedWord: Encodable {
    var text: String
    let startMs: Double
    let endMs: Double
}

struct Utterance: Encodable {
    let id = UUID().uuidString
    let backend = "fluidaudio"
    let text: String
    let words: [TimedWord]
    let capturedAt: Int64
}

extension Utterance: HoldTranscript {
    /// Word timings stay relative to the first phrase's first sample, which also dates the message.
    static func message(_ phrases: [(segment: Segment, transcript: Utterance?)]) -> Utterance? {
        guard let first = phrases.first?.segment else { return nil }
        var text: [String] = []
        var words: [TimedWord] = []
        for (segment, transcript) in phrases {
            guard let transcript else { continue }
            let offsetMs = Double(segment.startNs - first.startNs) / 1_000_000
            text.append(transcript.text)
            words += transcript.words.map { TimedWord(text: $0.text, startMs: $0.startMs + offsetMs, endMs: $0.endMs + offsetMs) }
        }
        return text.isEmpty ? nil : Utterance(text: text.joined(separator: " "), words: words, capturedAt: first.capturedAt)
    }
}

struct Recognizer {
    let asr: AsrManager
    let ctc: CtcModels?

    init(directory: URL) async throws {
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

    func prime(_ roster: [String]) async throws -> VocabularyBoostingSession? {
        guard let ctc, !roster.isEmpty else { return nil }
        let terms = roster.map { CustomVocabularyTerm(text: $0) }
        return try await VocabularyBoostingSession(vocabulary: CustomVocabularyContext(terms: terms), ctcModels: ctc)
    }

    /// The spoken word without attached sentence and clause marks, compared the way the daemon
    /// compares the separator. Quotes and brackets stay, so a quoted “"Bagel"” is ordinary text.
    static let separatorBoundary = CharacterSet(charactersIn: ".,;:!?…").union(.whitespacesAndNewlines)
    static func bareWord<S: StringProtocol>(_ word: S) -> String {
        word.trimmingCharacters(in: separatorBoundary).replacingOccurrences(of: "’", with: "'").lowercased()
    }

    /// The focus command's verbs, as `src/shared/voice-commands.ts` spells them: "focus" on its own,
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

    static func applyAddressCorrection(_ name: String, in range: Range<Int>, roster: [String], separator: String? = nil,
                                       text: inout String, words: inout [TimedWord]) {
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
        text.replaceSubrange(start...end, with: name)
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

    func transcribe(_ segment: Segment, boosting: VocabularyBoostingSession?, separator: String? = nil,
                    onAddressSuggestion: ((String, Range<Int>) -> Void)? = nil) async throws -> Utterance? {
        var decoder = TdtDecoderState.make(decoderLayers: await asr.decoderLayerCount)
        let result = try await asr.transcribe(segment.samples, decoderState: &decoder)
        try Task.checkCancellation()
        let tokens = result.tokenTimings ?? []
        // Only the opening address is eligible for vocabulary correction.
        // Bound the CTC pass independently of the length of the message.
        let addressSamples = ASRConstants.maxModelSamples
        let boosted = await boosting?.rescore(text: result.text, tokenTimings: tokens.filter { $0.endTime <= ASRConstants.maxDurationSeconds },
                                              audioSamples: Array(segment.samples.prefix(addressSamples)))
        var text = result.text.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !text.isEmpty else { return nil }
        var words = buildWordTimings(from: tokens).map {
            TimedWord(text: $0.word, startMs: $0.startTime * 1000, endMs: $0.endTime * 1000)
        }
        if let boosting, let address = boosted?.replacements.first(where: { $0.shouldReplace && $0.wordRange?.lowerBound == 0 }),
           let range = address.wordRange, let name = address.replacementWord {
            onAddressSuggestion?(name, range)
            Self.applyAddressCorrection(name, in: range, roster: boosting.vocabulary.terms.map(\.text), separator: separator,
                                        text: &text, words: &words)
        }
        return Utterance(text: text, words: words, capturedAt: segment.capturedAt)
    }
}

extension Recognizer: SegmentTranscriber {
    func transcribe(_ segment: Segment, boosting: VocabularyBoostingSession?, separator: String?) async throws -> Utterance? {
        try await transcribe(segment, boosting: boosting, separator: separator, onAddressSuggestion: nil)
    }
}
