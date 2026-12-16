import AVFoundation
import XCTest
@testable import VoiceListener

/// A spoken reply handed to the listener around a push-to-talk hold. Drives the production listener
/// loop, recognizer and playback against a real daemon, with a recording in place of the physical
/// input and the desktop's hold pipe replaced by direct `handle` calls, as the desktop main process
/// would send them. The browser spec (`e2e/specs/voice-dictation-handoff.spec.ts`) supervises the
/// speech instance and reads what Recently heard shows afterwards.
///
/// `MISSION_HANDOFF_SCENARIO` picks when the reply is requested:
/// - `none`: never, the control.
/// - `released`: right after key-up, while the hold is still being transcribed and posted.
/// - `held`: halfway through the hold, while the key is still down.
/// - `playing`: before the press, so the press lands while the reply plays.
final class SpeechHandoffTests: XCTestCase {
    private func recording(_ path: String) throws -> [Float] {
        let file = try AVAudioFile(forReading: URL(fileURLWithPath: path))
        XCTAssertEqual(file.processingFormat.sampleRate, 16_000)
        let input = try XCTUnwrap(AVAudioPCMBuffer(pcmFormat: file.processingFormat, frameCapacity: AVAudioFrameCount(file.length)))
        try file.read(into: input)
        return Array(UnsafeBufferPointer(start: input.floatChannelData![0], count: Int(input.frameLength)))
    }

    @MainActor func testDictationAroundSpokenReply() async throws {
        let env = ProcessInfo.processInfo.environment
        guard let path = env["MISSION_HANDOFF_VOICE_WAV"] else { throw XCTSkip("Requires the dictation handoff desktop spec") }
        let scenario = env["MISSION_HANDOFF_SCENARIO"] ?? "released"
        let clip = try recording(path)
        let format = try XCTUnwrap(AVAudioFormat(standardFormatWithSampleRate: 16_000, channels: 1))
        // Keep the speech instance: this listener both captures and plays, as the installed app's does.
        let daemon = Daemon(environment: env)
        func hostUs() -> Int64 { Int64(AVAudioTime.seconds(forHostTime: mach_absolute_time()) * 1_000_000) }
        struct Shell: Decodable {
            struct State: Decodable { let mode: String; let pushToTalkSession: String?; let configuredHotkey: String? }
            let state: State
        }
        func shell() async throws -> Shell.State {
            try JSONDecoder().decode(Shell.self, from: await daemon.request("api/voice/mute").data).state
        }
        var keyDown = false
        var pressedAt = hostUs()
        var releasedAt = hostUs()
        func reportKey() async throws {
            let state = try await shell()
            let report: [String: Any] = ["reportedAtHostUs": hostUs(), "callActive": false, "pushToTalk": keyDown,
                keyDown ? "pushToTalkPressedAtHostUs" : "pushToTalkReleasedAtHostUs": keyDown ? pressedAt : releasedAt,
                "pushToTalkSession": state.pushToTalkSession as Any, "registeredHotkey": state.configuredHotkey as Any,
                "capabilities": ["hotkey": ["available": true]]]
            _ = try await daemon.request("voice/shell-report", body: JSONSerialization.data(withJSONObject: report))
        }
        func audition() async throws {
            let (data, http) = try await daemon.request("api/voice/speech/audition", body: Data("{}".utf8), allowObsolete: true)
            print("Handoff audition status \(http.statusCode) \(String(decoding: data, as: UTF8.self))")
        }
        var microphone: Microphone?
        let listener = Listener(daemon: daemon, microphonePermission: { "granted" }) {
            _, held, delay, limit, _, start, drop, stop in
            XCTAssertTrue(held)
            let engine = TapFixtureEngine()
            try engine.enableManualRenderingMode(.offline, format: format, maximumFrameCount: 1024)
            XCTAssertTrue(engine.inputNode.setManualRenderingInputPCMFormat(format) { _ in nil })
            engine.connect(engine.inputNode, to: engine.mainMixerNode, format: format)
            let mic = try Microphone(selection: "system-default", held: held, endOfSpeechMs: delay, limit: limit,
                                     devices: [], engine: engine, onSpeechStart: start, onSegmentDropped: drop, onStopped: stop)
            microphone = mic
            return mic
        }
        var failure: Error?
        let run = Task { do { try await listener.run() } catch { failure = error } }
        defer { run.cancel(); listener.close() }

        // The recognizer loads, the shell's shortcut is registered and the daemon arms a local hold.
        let armDeadline = ContinuousClock.now + .seconds(90)
        while listener.armedHold == nil {
            if let failure { throw failure }
            guard ContinuousClock.now < armDeadline else { XCTFail("The listener was never armed for a hold"); return }
            releasedAt = hostUs()
            try await reportKey()
            try await Task.sleep(for: .milliseconds(200))
        }
        // The push-to-talk session the shell's edges name. A reply in progress disarms the hold.
        let session = try XCTUnwrap(listener.armedHold).session
        if scenario == "playing" {
            try await audition()
            let playDeadline = ContinuousClock.now + .seconds(20)
            while !listener.playing {
                guard ContinuousClock.now < playDeadline else { XCTFail("The reply never started playing"); return }
                try await Task.sleep(for: .milliseconds(20))
            }
        }
        pressedAt = hostUs()
        keyDown = true
        listener.handle(HoldEdge(action: .start, session: session, press: pressedAt, release: nil))
        try await reportKey()
        print("Handoff press at host us \(pressedAt), Unix ms \(Int64(Date().timeIntervalSince1970 * 1000)), microphone open \(microphone != nil)")
        if scenario == "playing" {
            // The operator speaks once the reply goes quiet: wait for the microphone the press opens.
            let openDeadline = ContinuousClock.now + .seconds(5)
            while microphone == nil {
                if let failure { throw failure }
                guard ContinuousClock.now < openDeadline else { XCTFail("The press never opened the microphone"); return }
                try await Task.sleep(for: .milliseconds(5))
                try await reportKey()
            }
            print("Handoff microphone opened \((hostUs() - pressedAt) / 1000) ms after the press")
        }

        let clock = ContinuousClock.now
        let origin = AVAudioTime.seconds(forHostTime: mach_absolute_time())
        let audio = clip + Array(repeating: 0, count: 900 * 16)
        var requested = false
        for offset in stride(from: 0, to: audio.count, by: 1024) {
            if offset % (1024 * 32) == 0 { try await reportKey() }
            if scenario == "held", !requested, offset >= clip.count / 2 {
                requested = true
                try await audition()
            }
            let count = min(1024, audio.count - offset)
            try await Task.sleep(until: clock + .microseconds((offset + count) * 1_000_000 / 16_000), clock: .continuous)
            guard let mic = microphone else { continue }
            let buffer = try XCTUnwrap(AVAudioPCMBuffer(pcmFormat: format, frameCapacity: AVAudioFrameCount(count)))
            buffer.frameLength = buffer.frameCapacity
            audio.withUnsafeBufferPointer { buffer.floatChannelData![0].update(from: $0.baseAddress! + offset, count: count) }
            mic.consume(buffer, at: AVAudioTime(hostTime: AVAudioTime.hostTime(forSeconds: origin + Double(offset) / 16_000),
                                                sampleTime: Int64(offset), atRate: 16_000))
        }
        releasedAt = hostUs()
        keyDown = false
        listener.handle(HoldEdge(action: .release, session: session, press: pressedAt, release: releasedAt))
        try await reportKey()
        if scenario == "released" { try await audition() }
        print("Handoff release at host us \(releasedAt), hold \((releasedAt - pressedAt) / 1000) ms")
        if scenario == "playing" { print("Handoff reply stopped by the press: \(!listener.playing)") }

        // Leave time for the decode, the post, the reply and any notice to settle.
        let settle = ContinuousClock.now + .seconds(20)
        while ContinuousClock.now < settle {
            if let failure { throw failure }
            if !listener.playing && listener.dictationOpen == 0 && ContinuousClock.now > clock + .seconds(Double(audio.count) / 16_000 + 6) { break }
            try await Task.sleep(for: .milliseconds(200))
        }
        await daemon.drainSpeechFinishes()
        print("Handoff scenario \(scenario) finished, playing \(listener.playing), dictation open \(listener.dictationOpen)")
    }
}
