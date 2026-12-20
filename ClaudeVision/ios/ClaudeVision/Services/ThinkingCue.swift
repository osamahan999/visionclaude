import AVFoundation

/// Sounds that tell you, without looking, that Claude got your message and is working on it:
/// a rising chime when the server has it, then a quiet tick every few seconds until the reply.
@MainActor
final class ThinkingCue {
    private static let receivedSound = tone([(660, 0.09), (880, 0.16)], volume: 0.35)
    private static let goAheadSound = tone([(880, 0.12)], volume: 0.35)
    private static let workingSound = tone([(520, 0.07)], volume: 0.14)
    private static let tickInterval: TimeInterval = 3.0

    private var player: AVAudioPlayer?
    private var timer: Timer?
    /// Checked before each tick, so it stays quiet while you are talking.
    var canTick: () -> Bool = { true }

    func messageReceived() {
        play(Self.receivedSound)
        timer?.invalidate()
        timer = Timer.scheduledTimer(withTimeInterval: Self.tickInterval, repeats: true) { [weak self] _ in
            Task { @MainActor [weak self] in
                guard let self, self.timer != nil, self.canTick() else { return }
                self.play(Self.workingSound)
            }
        }
    }

    /// The trigger phrase was heard; the message can follow.
    func goAhead() {
        play(Self.goAheadSound)
    }

    func stop() {
        timer?.invalidate()
        timer = nil
    }

    private func play(_ sound: Data) {
        player = try? AVAudioPlayer(data: sound)
        player?.play()
    }

    /// A 16-bit mono WAV file with the notes one after another, each fading out.
    private static func tone(_ notes: [(frequency: Double, duration: Double)], volume: Double) -> Data {
        let sampleRate = 24_000.0
        var samples = Data()
        for note in notes {
            let count = Int(note.duration * sampleRate)
            for index in 0..<count {
                let time = Double(index) / sampleRate
                let fadeIn = min(1.0, time / 0.005)
                let fadeOut = 1.0 - Double(index) / Double(count)
                let value = sin(2.0 * Double.pi * note.frequency * time) * fadeIn * fadeOut * volume
                append(Int16(value * 32_767.0), to: &samples)
            }
        }

        var file = Data("RIFF".utf8)
        append(UInt32(36 + samples.count), to: &file)
        file.append(Data("WAVEfmt ".utf8))
        append(UInt32(16), to: &file)
        append(UInt16(1), to: &file)                       // PCM
        append(UInt16(1), to: &file)                       // mono
        append(UInt32(sampleRate), to: &file)
        append(UInt32(sampleRate) * 2, to: &file)          // bytes per second
        append(UInt16(2), to: &file)                       // bytes per sample
        append(UInt16(16), to: &file)                      // bits per sample
        file.append(Data("data".utf8))
        append(UInt32(samples.count), to: &file)
        file.append(samples)
        return file
    }

    private static func append<T: FixedWidthInteger>(_ value: T, to data: inout Data) {
        withUnsafeBytes(of: value.littleEndian) { data.append(contentsOf: $0) }
    }
}
