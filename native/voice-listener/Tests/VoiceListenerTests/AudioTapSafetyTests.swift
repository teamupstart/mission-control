import AVFoundation
import XCTest
@testable import VoiceListener

private final class TrackingNotificationCenter: NotificationCenter, @unchecked Sendable {
    private(set) var addCount = 0
    private(set) var removeCount = 0

    override func addObserver(forName name: NSNotification.Name?, object obj: Any?, queue: OperationQueue?,
                              using block: @escaping @Sendable (Notification) -> Void) -> any NSObjectProtocol {
        addCount += 1
        return super.addObserver(forName: name, object: obj, queue: queue, using: block)
    }

    override func removeObserver(_ observer: Any) {
        removeCount += 1
        super.removeObserver(observer)
    }
}

final class AudioTapSafetyTests: XCTestCase {
    private func makeOfflineEngine(sampleRate: Double = 16_000, channels: AVAudioChannelCount = 1) throws -> (AVAudioEngine, AVAudioFormat) {
        let engine = AVAudioEngine()
        let format = try XCTUnwrap(AVAudioFormat(standardFormatWithSampleRate: sampleRate, channels: channels))
        try engine.enableManualRenderingMode(.offline, format: format, maximumFrameCount: 1024)
        XCTAssertTrue(engine.inputNode.setManualRenderingInputPCMFormat(format) { _ in nil })
        return (engine, format)
    }

    func testInstallTapSafelyCatchesRealObjectiveCFormatMismatchException() throws {
        let (engine, engineFormat) = try makeOfflineEngine(sampleRate: 16_000, channels: 1)
        engine.connect(engine.inputNode, to: engine.mainMixerNode, format: engineFormat)
        try engine.start()
        defer { engine.stop() }
        let mismatched = try XCTUnwrap(AVAudioFormat(standardFormatWithSampleRate: 44_100, channels: 2))

        XCTAssertThrowsError(
            try engine.inputNode.installTapSafely(onBus: 0, bufferSize: 1024, format: mismatched) { _, _ in }
        ) { error in
            guard let tapError = error as? AudioTapError else {
                XCTFail("Expected AudioTapError, got \(error)")
                return
            }
            XCTAssertFalse(tapError.exceptionName.isEmpty)
            XCTAssertTrue(tapError.isFormatMismatch, "Unexpected non-mismatch reason: \(tapError.reason ?? "nil")")
            XCTAssertEqual(tapError.failureKind, "format-mismatch")
        }

        XCTAssertNil(engine.inputNode.removeTapSafely(onBus: 0))
        XCTAssertNoThrow(
            try engine.inputNode.installTapSafely(onBus: 0, bufferSize: 1024, format: engineFormat) { _, _ in }
        )
        XCTAssertNil(engine.inputNode.removeTapSafely(onBus: 0))
    }

    func testInstallTapSafelyCatchesDuplicateTapExceptionAsNonFormatMismatch() throws {
        let (engine, engineFormat) = try makeOfflineEngine(sampleRate: 16_000, channels: 1)
        try engine.inputNode.installTapSafely(onBus: 0, bufferSize: 1024, format: engineFormat) { _, _ in }
        defer { _ = engine.inputNode.removeTapSafely(onBus: 0) }

        XCTAssertThrowsError(
            try engine.inputNode.installTapSafely(onBus: 0, bufferSize: 1024, format: engineFormat) { _, _ in }
        ) { error in
            guard let tapError = error as? AudioTapError else {
                XCTFail("Expected AudioTapError, got \(error)")
                return
            }
            XCTAssertFalse(tapError.isFormatMismatch)
            XCTAssertEqual(tapError.failureKind, "objc-exception")
        }
    }

    func testMicrophoneRetriesWithFreshFormatAfterRealFormatMismatchException() throws {
        let (engine, initialFormat) = try makeOfflineEngine(sampleRate: 44_100, channels: 2)
        let shiftedFormat = try XCTUnwrap(AVAudioFormat(standardFormatWithSampleRate: 16_000, channels: 1))

        var installAttempts = 0
        var receivedFormats: [AVAudioFormat?] = []
        var removeCount = 0
        var logs: [String] = []

        let tapControl = AudioTapControl(
            install: { node, bus, bufferSize, format, block in
                installAttempts += 1
                receivedFormats.append(format)
                if installAttempts == 1 {
                    // Simulate a CoreAudio/Bluetooth format shift right after Microphone read `source`,
                    // so the real AVAudioNode.installTap throws a real Objective-C NSException.
                    engine.disableManualRenderingMode()
                    try engine.enableManualRenderingMode(.offline, format: shiftedFormat, maximumFrameCount: 1024)
                    XCTAssertTrue(engine.inputNode.setManualRenderingInputPCMFormat(shiftedFormat) { _ in nil })
                    engine.connect(engine.inputNode, to: engine.mainMixerNode, format: shiftedFormat)
                    try engine.start()
                }
                try node.installTapSafely(onBus: bus, bufferSize: bufferSize, format: format, block: block)
            },
            remove: { node, bus in
                removeCount += 1
                return node.removeTapSafely(onBus: bus)
            },
            freshFormat: AudioTapControl.live.freshFormat,
            log: { logs.append($0) }
        )

        let mic = try Microphone(selection: "system-default", devices: [], engine: engine, tapControl: tapControl)
        defer { mic.stop() }

        XCTAssertTrue(mic.isRunning)
        XCTAssertEqual(installAttempts, 2)
        XCTAssertEqual(removeCount, 1)
        guard receivedFormats.count == 2 else {
            XCTFail("Expected 2 tap install attempts, got \(receivedFormats.count)")
            return
        }
        XCTAssertEqual(receivedFormats[0], initialFormat)
        XCTAssertEqual(receivedFormats[1], shiftedFormat)
        XCTAssertEqual(logs.count, 1)
        XCTAssertTrue(logs[0].contains("event=tap-install-recovered"))
        XCTAssertTrue(logs[0].contains("strategy=fresh"))
        XCTAssertTrue(logs[0].contains("attempt=2"))
        XCTAssertTrue(logs[0].contains("sourceRate=44100 sourceChannels=2"))
        XCTAssertTrue(logs[0].contains("freshRate=16000 freshChannels=1"))
    }

    @MainActor func testMicrophoneRetriesWithNilFormatWhenFreshMatchesSourceAndAdaptsConverter() throws {
        let (engine, staleFormat) = try makeOfflineEngine(sampleRate: 44_100, channels: 2)
        let actualFormat = try XCTUnwrap(AVAudioFormat(standardFormatWithSampleRate: 16_000, channels: 1))

        var installAttempts = 0
        var receivedFormats: [AVAudioFormat?] = []
        var removeCount = 0
        var logs: [String] = []

        let tapControl = AudioTapControl(
            install: { node, bus, bufferSize, format, block in
                installAttempts += 1
                receivedFormats.append(format)
                if installAttempts == 1 {
                    throw AudioTapError(
                        exceptionName: "com.apple.coreaudio.avfaudio",
                        reason: "Failed to create tap due to format mismatch, <AVAudioFormat 0xdeadbeef: 2 ch, 44100 Hz, Float32, deinterleaved>"
                    )
                }
                try node.installTapSafely(onBus: bus, bufferSize: bufferSize, format: format, block: block)
            },
            remove: { node, bus in
                removeCount += 1
                return node.removeTapSafely(onBus: bus)
            },
            freshFormat: { _, previous in previous },
            log: { logs.append($0) }
        )

        let mic = try Microphone(selection: "system-default", devices: [], engine: engine, tapControl: tapControl)
        defer { mic.stop() }

        XCTAssertTrue(mic.isRunning)
        XCTAssertEqual(installAttempts, 2)
        XCTAssertEqual(removeCount, 1)
        XCTAssertEqual(receivedFormats[0], staleFormat)
        XCTAssertNil(receivedFormats[1])
        XCTAssertEqual(logs.count, 1)
        XCTAssertTrue(logs[0].contains("event=tap-install-recovered"))
        XCTAssertTrue(logs[0].contains("strategy=nil"))

        // Deliver a buffer in the actual 16 kHz mono format (different from initial 44.1 kHz stereo source)
        // and verify InputSegmenter seamlessly adapts its AVAudioConverter and advances deliveredThrough.
        let buffer = try XCTUnwrap(AVAudioPCMBuffer(pcmFormat: actualFormat, frameCapacity: 640))
        buffer.frameLength = 640
        let samples = try XCTUnwrap(buffer.floatChannelData?[0])
        for i in 0..<640 {
            samples[i] = sin(Float(i) * 0.1) * 0.25
        }
        let hostTime = mach_absolute_time()
        let when = AVAudioTime(hostTime: hostTime, sampleTime: 0, atRate: actualFormat.sampleRate)
        mic.consume(buffer, at: when)
        let startMs = Int64((AVAudioTime.seconds(forHostTime: hostTime) * 1000).rounded(.down))
        var coveredImmediately = false
        mic.whenCaptured(through: startMs + 10) {
            coveredImmediately = true
        }
        XCTAssertTrue(coveredImmediately, "Expected adapted converter to deliver PCM through startMs + 10 ms")
    }

    @MainActor func testMicrophoneFailsCleanlyWhenRetryFailsWithoutLeakingEngineOrObserverState() throws {
        let (engine, _) = try makeOfflineEngine(sampleRate: 44_100, channels: 2)
        try engine.start()
        XCTAssertTrue(engine.isRunning)
        let privateSentinel = "JordanPrivateAirPods"
        let center = TrackingNotificationCenter()

        var installAttempts = 0
        var removeCount = 0
        var logs: [String] = []

        let tapControl = AudioTapControl(
            install: { node, bus, bufferSize, format, block in
                installAttempts += 1
                if installAttempts == 2 {
                    // Attach a real tap before failing so terminal cleanup must genuinely
                    // remove the tap and stop the active engine for same-engine reopen to succeed.
                    try node.installTapSafely(onBus: bus, bufferSize: bufferSize, format: format, block: block)
                }
                throw AudioTapError(
                    exceptionName: "com.apple.coreaudio.avfaudio",
                    reason: "Failed to create tap due to format mismatch, <AVAudioFormat 0xfeedface: \(privateSentinel)>"
                )
            },
            remove: { node, bus in
                removeCount += 1
                return node.removeTapSafely(onBus: bus)
            },
            freshFormat: { _, previous in previous },
            log: { logs.append($0) }
        )

        XCTAssertThrowsError(
            try Microphone(selection: "system-default", devices: [], engine: engine, tapControl: tapControl, notificationCenter: center)
        ) { error in
            XCTAssertEqual(error as? CaptureError, .device)
        }

        XCTAssertFalse(engine.isRunning)
        XCTAssertEqual(installAttempts, 2)
        XCTAssertEqual(removeCount, 2)
        XCTAssertEqual(logs.count, 1)
        XCTAssertTrue(logs[0].contains("event=tap-install-failed"))
        XCTAssertTrue(logs[0].contains("kind=format-mismatch"))
        XCTAssertTrue(logs[0].contains("exception=com.apple.coreaudio.avfaudio"))
        XCTAssertTrue(logs[0].contains("attempt=2"))
        XCTAssertFalse(logs[0].contains(privateSentinel))
        XCTAssertFalse(logs[0].contains("0xfeedface"))

        // Verify the failed open left zero configuration-change observer registrations.
        XCTAssertEqual(center.addCount, 0)
        XCTAssertEqual(center.removeCount, 0)

        // Control case: reopening the same engine succeeds with no leaked tap, registers one observer,
        // and stop() removes that observer cleanly.
        let recovered = try Microphone(selection: "system-default", devices: [], engine: engine, notificationCenter: center)
        XCTAssertTrue(recovered.isRunning)
        XCTAssertEqual(center.addCount, 1)
        XCTAssertEqual(center.removeCount, 0)
        recovered.stop()
        XCTAssertEqual(center.removeCount, 1)
    }

    func testMicrophoneAbortsRetryAndResetsEngineWhenTapRemovalFails() throws {
        let (engine, _) = try makeOfflineEngine(sampleRate: 44_100, channels: 2)
        try engine.start()
        XCTAssertTrue(engine.isRunning)

        var installAttempts = 0
        var removeCount = 0
        var logs: [String] = []

        let tapControl = AudioTapControl(
            install: { node, bus, bufferSize, format, block in
                installAttempts += 1
                // Attach a real tap before reporting format mismatch so a failed removal
                // leaves a live tap that terminal reset/cleanup must clear.
                try node.installTapSafely(onBus: bus, bufferSize: bufferSize, format: format, block: block)
                throw AudioTapError(
                    exceptionName: "com.apple.coreaudio.avfaudio",
                    reason: "Failed to create tap due to format mismatch"
                )
            },
            remove: { node, bus in
                removeCount += 1
                if removeCount == 1 {
                    return AudioTapError(
                        exceptionName: "com.apple.coreaudio.avfaudio",
                        reason: "removeTap failed during route teardown"
                    )
                }
                return node.removeTapSafely(onBus: bus)
            },
            freshFormat: { _, previous in previous },
            log: { logs.append($0) }
        )

        XCTAssertThrowsError(
            try Microphone(selection: "system-default", devices: [], engine: engine, tapControl: tapControl)
        ) { error in
            XCTAssertEqual(error as? CaptureError, .device)
        }

        XCTAssertFalse(engine.isRunning)
        XCTAssertFalse(Microphone.isEngineTainted(engine))
        XCTAssertEqual(installAttempts, 1, "Must not retry installTap when pre-retry tap removal failed")
        XCTAssertEqual(removeCount, 2)
        XCTAssertEqual(logs.count, 2)
        XCTAssertTrue(logs[0].contains("event=tap-remove-failed") && logs[0].contains("attempt=1"))
        XCTAssertTrue(logs[1].contains("event=tap-install-failed"))
        XCTAssertTrue(logs[1].contains("kind=tap-cleanup-failed"))

        // Verify fallback reset + safe removal left the engine safe to reopen.
        let recovered = try Microphone(selection: "system-default", devices: [], engine: engine)
        defer { recovered.stop() }
        XCTAssertTrue(recovered.isRunning)
    }

    func testMicrophoneTerminalStopResetsEngineWhenTapRemovalFails() throws {
        let (engine, _) = try makeOfflineEngine(sampleRate: 44_100, channels: 2)
        try engine.start()
        XCTAssertTrue(engine.isRunning)

        var removeCount = 0
        var logs: [String] = []

        let tapControl = AudioTapControl(
            install: { node, bus, bufferSize, format, block in
                try node.installTapSafely(onBus: bus, bufferSize: bufferSize, format: format, block: block)
                throw AudioTapError(
                    exceptionName: "NSInternalInconsistencyException",
                    reason: "unexpected tap state"
                )
            },
            remove: { node, bus in
                removeCount += 1
                if removeCount == 1 {
                    return AudioTapError(
                        exceptionName: "com.apple.coreaudio.avfaudio",
                        reason: "removeTap failed during stop"
                    )
                }
                return node.removeTapSafely(onBus: bus)
            },
            freshFormat: { _, previous in previous },
            log: { logs.append($0) }
        )

        XCTAssertThrowsError(
            try Microphone(selection: "system-default", devices: [], engine: engine, tapControl: tapControl)
        ) { error in
            XCTAssertEqual(error as? CaptureError, .device)
        }

        XCTAssertFalse(engine.isRunning)
        XCTAssertFalse(Microphone.isEngineTainted(engine))
        XCTAssertEqual(removeCount, 2)
        XCTAssertTrue(logs.contains { $0.contains("event=tap-remove-failed") && $0.contains("attempt=1") })
        XCTAssertTrue(logs.contains { $0.contains("event=tap-install-failed") && $0.contains("kind=objc-exception") })

        // Verify terminal stop reset + fallback removal left the engine safe to reopen.
        let recovered = try Microphone(selection: "system-default", devices: [], engine: engine)
        defer { recovered.stop() }
        XCTAssertTrue(recovered.isRunning)
    }

    func testMicrophoneMarksEngineTaintedWhenBothTapRemovalsFailAndAllowsFreshCapture() throws {
        let (taintedEngine, _) = try makeOfflineEngine(sampleRate: 44_100, channels: 2)
        try taintedEngine.start()
        XCTAssertTrue(taintedEngine.isRunning)

        var removeCount = 0
        var logs: [String] = []

        let failingRemovalControl = AudioTapControl(
            install: { node, bus, bufferSize, format, block in
                // Attach a real tap so bus 0 remains occupied when both removals fail.
                try node.installTapSafely(onBus: bus, bufferSize: bufferSize, format: format, block: block)
                throw AudioTapError(
                    exceptionName: "com.apple.coreaudio.avfaudio",
                    reason: "Failed to create tap due to format mismatch"
                )
            },
            remove: { _, _ in
                removeCount += 1
                return AudioTapError(
                    exceptionName: "com.apple.coreaudio.avfaudio",
                    reason: "removeTap failed on attempt \(removeCount)"
                )
            },
            freshFormat: { _, previous in previous },
            log: { logs.append($0) }
        )

        XCTAssertThrowsError(
            try Microphone(selection: "system-default", devices: [], engine: taintedEngine, tapControl: failingRemovalControl)
        ) { error in
            XCTAssertEqual(error as? CaptureError, .device)
        }

        XCTAssertFalse(taintedEngine.isRunning)
        XCTAssertEqual(removeCount, 2)
        XCTAssertTrue(Microphone.isEngineTainted(taintedEngine))
        XCTAssertTrue(logs.contains { $0.contains("event=tap-remove-failed") && $0.contains("attempt=1") })
        XCTAssertTrue(logs.contains { $0.contains("event=tap-remove-failed") && $0.contains("attempt=2") })
        XCTAssertTrue(logs.contains { $0.contains("event=tap-install-failed") && $0.contains("kind=tap-cleanup-failed") })

        // Reusing the tainted engine with an unconfirmed bus-0 tap must be refused cleanly.
        var reuseLogs: [String] = []
        let reuseControl = AudioTapControl(
            install: { _, _, _, _, _ in
                XCTFail("Must not attempt to install a tap on a tainted engine")
            },
            remove: AudioTapControl.live.remove,
            freshFormat: AudioTapControl.live.freshFormat,
            log: { reuseLogs.append($0) }
        )
        XCTAssertThrowsError(
            try Microphone(selection: "system-default", devices: [], engine: taintedEngine, tapControl: reuseControl)
        ) { error in
            XCTAssertEqual(error as? CaptureError, .device)
        }
        XCTAssertTrue(reuseLogs.contains { $0.contains("event=tap-engine-tainted") })

        // Clean up the test's lingering tap before releasing the tainted engine, and verify a fresh
        // engine opens and runs cleanly for subsequent capture.
        _ = taintedEngine.inputNode.removeTapSafely(onBus: 0)
        let (freshEngine, freshFormat) = try makeOfflineEngine(sampleRate: 16_000, channels: 1)
        freshEngine.connect(freshEngine.inputNode, to: freshEngine.mainMixerNode, format: freshFormat)
        let recovered = try Microphone(selection: "system-default", devices: [], engine: freshEngine)
        defer { recovered.stop() }
        XCTAssertTrue(recovered.isRunning)
    }

    func testInputSegmenterAdaptsConverterMidStreamAfterCaptureHasAdvanced() throws {
        let stereo48k = try XCTUnwrap(AVAudioFormat(standardFormatWithSampleRate: 48_000, channels: 2))
        let mono16k = try XCTUnwrap(AVAudioFormat(standardFormatWithSampleRate: 16_000, channels: 1))
        var dropped: [SpeechDrop] = []
        let segmenter = try InputSegmenter(source: stereo48k, endOfSpeechMs: 800, onSegmentDropped: { _, reason in
            dropped.append(reason)
        })

        let stereoFrame = try XCTUnwrap(AVAudioPCMBuffer(pcmFormat: stereo48k, frameCapacity: 960))
        stereoFrame.frameLength = 960
        for channel in 0..<2 {
            let ptr = try XCTUnwrap(stereoFrame.floatChannelData?[channel])
            for i in 0..<960 {
                ptr[i] = 0.1 * sin(Float(i) * 2 * .pi * 400 / 48_000)
            }
        }

        var hostMs = 2000
        func feed(_ buffer: AVAudioPCMBuffer) -> [Segment] {
            defer { hostMs += 20 }
            let time = AVAudioTime(hostTime: AVAudioTime.hostTime(forSeconds: Double(hostMs) / 1000))
            return segmenter.consume(buffer, at: time)
        }

        // Advance capture in the initial 48 kHz stereo format until active speech is open.
        for _ in 0..<15 { XCTAssertTrue(feed(stereoFrame).isEmpty) }
        let beforeSwitch = try XCTUnwrap(segmenter.deliveredThrough)
        XCTAssertNotNil(segmenter.preview)
        XCTAssertTrue(dropped.isEmpty)

        // Switch mid-stream to 16 kHz mono: converter adapts, interrupts the prior phrase cleanly,
        // and continues delivering new speech segments in the replacement format.
        let monoSilence = try XCTUnwrap(AVAudioPCMBuffer(pcmFormat: mono16k, frameCapacity: 320))
        monoSilence.frameLength = 320
        let monoVoice = try XCTUnwrap(AVAudioPCMBuffer(pcmFormat: mono16k, frameCapacity: 320))
        monoVoice.frameLength = 320
        let monoPtr = try XCTUnwrap(monoVoice.floatChannelData?[0])
        for i in 0..<320 {
            monoPtr[i] = 0.1 * sin(Float(i) * 2 * .pi * 400 / 16_000)
        }

        XCTAssertTrue(feed(monoSilence).isEmpty)
        XCTAssertEqual(dropped, [.interrupted])
        XCTAssertNil(segmenter.preview)
        let afterSwitch = try XCTUnwrap(segmenter.deliveredThrough)
        XCTAssertGreaterThan(afterSwitch, beforeSwitch)

        // Clear the post-interruption silence window, then speak and pause in the new 16 kHz mono format.
        for _ in 0..<50 { XCTAssertTrue(feed(monoSilence).isEmpty) }
        for _ in 0..<15 { XCTAssertTrue(feed(monoVoice).isEmpty) }
        XCTAssertNotNil(segmenter.preview)
        let segments = (0..<60).flatMap { _ in feed(monoSilence) }
        XCTAssertEqual(segments.count, 1)
        XCTAssertGreaterThan(try XCTUnwrap(segments.first).samples.count, 0)
    }

    func testMicrophoneDoesNotRetryNonFormatMismatchException() throws {
        let (engine, _) = try makeOfflineEngine(sampleRate: 16_000, channels: 1)

        var installAttempts = 0
        var removeCount = 0
        var logs: [String] = []

        let tapControl = AudioTapControl(
            install: { _, _, _, _, _ in
                installAttempts += 1
                throw AudioTapError(
                    exceptionName: "NSInternalInconsistencyException",
                    reason: "required condition is false: nullptr == Tap()"
                )
            },
            remove: { node, bus in
                removeCount += 1
                return node.removeTapSafely(onBus: bus)
            },
            freshFormat: { _, previous in previous },
            log: { logs.append($0) }
        )

        XCTAssertThrowsError(
            try Microphone(selection: "system-default", devices: [], engine: engine, tapControl: tapControl)
        ) { error in
            XCTAssertEqual(error as? CaptureError, .device)
        }

        XCTAssertFalse(engine.isRunning)
        XCTAssertEqual(installAttempts, 1)
        XCTAssertEqual(removeCount, 1)
        XCTAssertEqual(logs.count, 1)
        XCTAssertTrue(logs[0].contains("event=tap-install-failed"))
        XCTAssertTrue(logs[0].contains("kind=objc-exception"))
        XCTAssertTrue(logs[0].contains("exception=NSInternalInconsistencyException"))
        XCTAssertTrue(logs[0].contains("attempt=1"))
        XCTAssertTrue(logs[0].contains("strategy=source"))
    }
}
