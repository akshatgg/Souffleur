// transcriber - on-device speech to text for Souffleur.
//
//   transcriber              load the model, then transcribe clips until stdin closes
//   transcriber --check      exit 0 if the model is on this Mac, 1 if not
//   transcriber --download   fetch the model, reporting progress
//
// The model stays loaded between clips: loading is the slow part, and paying
// for it on every sentence would lose the time this exists to save.
//
//   stdin  : id (uint32 LE), length in bytes (uint32 LE), then s16le mono 16 kHz
//   stdout : one JSON object per line                      (nothing else ever)
//            {"ready":true}  {"id":1,"text":"..."}  {"id":1,"error":"..."}
//            {"progress":0.42}  {"done":true}  {"error":"..."}
//   stderr : the engine's own logging
//
// The model lives where FluidAudio puts it by default, so a Mac that already
// has FluidVoice's Parakeet v2 does not download it a second time.

import FluidAudio
import Foundation

let version = AsrModelVersion.v2      // English only

/// Where the model is, or nil if it is not on this Mac in full. FluidVoice's
/// build of the engine names the same folder with a "-coreml" suffix.
let modelDir: URL? = {
    let own = AsrModels.defaultCacheDirectory(for: version)
    let fluidVoices = URL(fileURLWithPath: own.path + "-coreml", isDirectory: true)
    let needed = AsrModels.requiredModelNames.map { "\($0)/weights/weight.bin" } + ["parakeet_vocab.json"]
    return [own, fluidVoices].first { dir in
        needed.allSatisfy { FileManager.default.fileExists(atPath: dir.appendingPathComponent($0).path) }
    }
}()

func emit(_ object: [String: Any]) {
    guard var data = try? JSONSerialization.data(withJSONObject: object) else { return }
    data.append(0x0A)
    FileHandle.standardOutput.write(data)
}

/// Exactly `count` bytes, or nil once the parent has closed the pipe.
func read(_ count: Int) -> Data? {
    var data = Data()
    while data.count < count {
        guard let more = try? FileHandle.standardInput.read(upToCount: count - data.count),
              !more.isEmpty else { return nil }
        data.append(more)
    }
    return data
}

func uint32(_ data: Data, at offset: Int) -> Int {
    (0..<4).reduce(0) { $0 | Int(data[data.startIndex + offset + $1]) << (8 * $1) }
}

func floats(_ pcm: Data) -> [Float] {
    pcm.withUnsafeBytes { raw in
        raw.bindMemory(to: Int16.self).map { Float(Int16(littleEndian: $0)) / 32768 }
    }
}

signal(SIGPIPE, SIG_IGN)
let args = CommandLine.arguments

if args.contains("--check") {
    exit(modelDir == nil ? 1 : 0)
}

if args.contains("--download") {
    do {
        _ = try await AsrModels.download(version: version) { p in
            emit(["progress": p.fractionCompleted])
        }
        emit(["done": true])
        exit(0)
    } catch {
        emit(["error": error.localizedDescription])
        exit(1)
    }
}

guard let modelDir else {
    emit(["error": "The speech model is not on this Mac."])
    exit(1)
}
let asr = AsrManager()
do {
    // loadLocal never reaches for the network, so a missing model is an error
    // here rather than a 450 MB download in the middle of a call.
    try await asr.loadModels(AsrModels.loadLocal(from: modelDir, version: version))
    // The first prediction is much slower than the rest. Spend it on silence.
    var state = TdtDecoderState.make()
    _ = try? await asr.transcribe([Float](repeating: 0, count: 16000), decoderState: &state)
} catch {
    emit(["error": error.localizedDescription])
    exit(1)
}
emit(["ready": true])

while let header = read(8) {
    let id = uint32(header, at: 0)
    guard let pcm = read(uint32(header, at: 4)) else { break }
    do {
        var state = TdtDecoderState.make()     // each clip stands on its own
        let result = try await asr.transcribe(floats(pcm), decoderState: &state)
        emit(["id": id, "text": result.text])
    } catch {
        emit(["id": id, "error": error.localizedDescription])
    }
}
