// swift-tools-version: 6.2
import PackageDescription

// On-device speech to text, on FluidAudio (Apache-2.0) -- the engine FluidVoice
// dictates with. A separate binary from audiotap because the engine needs
// macOS 14 and Apple silicon, and hearing the call must keep working without
// either. `traits: []` leaves out its text-to-speech and diarization halves.
let package = Package(
    name: "transcriber",
    platforms: [.macOS(.v14)],
    dependencies: [
        .package(url: "https://github.com/FluidInference/FluidAudio.git", exact: "0.18.8", traits: []),
    ],
    targets: [
        .executableTarget(
            name: "transcriber",
            dependencies: [.product(name: "FluidAudio", package: "FluidAudio")],
            swiftSettings: [.swiftLanguageMode(.v5)]
        ),
    ]
)
