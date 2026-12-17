import AVAudioTapSafe
import AVFoundation

struct AudioTapError: Error, Equatable {
    let exceptionName: String
    let reason: String?

    var isFormatMismatch: Bool {
        guard let reason = reason?.lowercased() else { return false }
        if reason.contains("format mismatch") { return true }
        let mentionsFormat = reason.contains("format") || reason.contains("hwformat")
        let mentionsConflict = reason.contains("mismatch")
            || reason.contains("not matching")
            || reason.contains("samplerate")
            || reason.contains("channelcount")
        return mentionsFormat && mentionsConflict
    }

    /// Coarse, non-private classification for structured stderr logs.
    var failureKind: String {
        isFormatMismatch ? "format-mismatch" : "objc-exception"
    }

    /// Sanitizes an Objective-C exception name to an ASCII identifier token for structured logs.
    var sanitizedExceptionName: String {
        let allowed = exceptionName.unicodeScalars.filter { scalar in
            (scalar.value >= 0x30 && scalar.value <= 0x39)
                || (scalar.value >= 0x41 && scalar.value <= 0x5A)
                || (scalar.value >= 0x61 && scalar.value <= 0x7A)
                || scalar == "." || scalar == "_" || scalar == "-"
        }
        let token = String(String.UnicodeScalarView(allowed.prefix(64)))
        return token.isEmpty ? "unknown" : token
    }

    init(exceptionName: String, reason: String? = nil) {
        self.exceptionName = exceptionName
        self.reason = reason
    }

    init(bridged error: NSError?) {
        let userInfo = error?.userInfo
        self.exceptionName = (userInfo?[MCAVAudioTapExceptionNameKey] as? String) ?? "NSException"
        self.reason = userInfo?[MCAVAudioTapExceptionReasonKey] as? String
    }
}

extension AVAudioNode {
    func installTapSafely(onBus bus: AVAudioNodeBus, bufferSize: AVAudioFrameCount,
                          format: AVAudioFormat?, block: @escaping AVAudioNodeTapBlock) throws {
        guard bus >= 0 else {
            throw AudioTapError(exceptionName: "NSInvalidArgumentException", reason: "negative audio bus")
        }
        var error: NSError?
        guard MCInstallAudioNodeTap(self, UInt(bus), bufferSize, format, block, &error) else {
            throw AudioTapError(bridged: error)
        }
    }

    @discardableResult
    func removeTapSafely(onBus bus: AVAudioNodeBus) -> AudioTapError? {
        guard bus >= 0 else {
            return AudioTapError(exceptionName: "NSInvalidArgumentException", reason: "negative audio bus")
        }
        var error: NSError?
        guard MCRemoveAudioNodeTap(self, UInt(bus), &error) else {
            return AudioTapError(bridged: error)
        }
        return nil
    }
}

struct AudioTapControl {
    var install: (AVAudioInputNode, AVAudioNodeBus, AVAudioFrameCount, AVAudioFormat?, @escaping AVAudioNodeTapBlock) throws -> Void
    var remove: (AVAudioInputNode, AVAudioNodeBus) -> AudioTapError?
    var freshFormat: (AVAudioInputNode, AVAudioFormat) -> AVAudioFormat
    var log: (String) -> Void

    static let live = AudioTapControl(
        install: { node, bus, bufferSize, format, block in
            try node.installTapSafely(onBus: bus, bufferSize: bufferSize, format: format, block: block)
        },
        remove: { node, bus in
            node.removeTapSafely(onBus: bus)
        },
        freshFormat: { input, previous in
            let hardware = input.inputFormat(forBus: 0)
            if hardware.sampleRate > 0, hardware.channelCount > 0, hardware != previous {
                return hardware
            }
            let output = input.outputFormat(forBus: 0)
            if output.sampleRate > 0, output.channelCount > 0, output != previous {
                return output
            }
            if hardware.sampleRate > 0, hardware.channelCount > 0 {
                return hardware
            }
            return output
        },
        log: { line in
            fputs(line + "\n", stderr)
        }
    )

    static func formatLogLine(event: String, kind: String, exception: String, bus: AVAudioNodeBus,
                              attempt: Int? = nil, strategy: String? = nil,
                              source: AVAudioFormat? = nil, fresh: AVAudioFormat? = nil) -> String {
        var line = "Voice listener audio event=\(event) kind=\(kind) exception=\(exception) bus=\(bus)"
        if let attempt { line += " attempt=\(attempt)" }
        if let strategy { line += " strategy=\(strategy)" }
        if let source {
            line += " sourceRate=\(safeRate(source)) sourceChannels=\(source.channelCount)"
        }
        if let fresh {
            line += " freshRate=\(safeRate(fresh)) freshChannels=\(fresh.channelCount)"
        }
        return line
    }

    private static func safeRate(_ format: AVAudioFormat) -> Int {
        format.sampleRate.isFinite && format.sampleRate >= 0 ? Int(format.sampleRate.rounded()) : 0
    }
}
