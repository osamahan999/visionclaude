import SwiftUI
import AVFoundation

// MARK: - Anthropic Accent Color

extension Color {
    static let anthropicOrange = Color(red: 232/255, green: 123/255, blue: 53/255)
}

// MARK: - ContentView

struct CameraPreviewView: UIViewRepresentable {
    let session: AVCaptureSession

    func makeUIView(context: Context) -> PreviewContainerView {
        let view = PreviewContainerView()
        view.previewLayer.session = session
        view.previewLayer.videoGravity = .resizeAspectFill
        return view
    }

    func updateUIView(_ uiView: PreviewContainerView, context: Context) {
        uiView.previewLayer.session = session
    }

    class PreviewContainerView: UIView {
        let previewLayer = AVCaptureVideoPreviewLayer()

        override init(frame: CGRect) {
            super.init(frame: frame)
            layer.addSublayer(previewLayer)
        }

        required init?(coder: NSCoder) {
            fatalError("init(coder:) has not been implemented")
        }

        override func layoutSubviews() {
            super.layoutSubviews()
            previewLayer.frame = bounds
        }
    }
}

// MARK: - Ray-Ban Video Feed (high-performance UIImageView renderer)

struct RayBanVideoView: UIViewRepresentable {
    let rayBanManager: RayBanManager

    func makeUIView(context: Context) -> RayBanVideoUIView {
        let view = RayBanVideoUIView()
        view.manager = rayBanManager
        return view
    }

    func updateUIView(_ uiView: RayBanVideoUIView, context: Context) {
        // Manager reference stays the same — frames push via observation
    }

    class RayBanVideoUIView: UIView {
        private let imageView = UIImageView()
        private var displayLink: CADisplayLink?
        weak var manager: RayBanManager? {
            didSet { startDisplayLink() }
        }

        override init(frame: CGRect) {
            super.init(frame: frame)
            backgroundColor = .black
            imageView.contentMode = .scaleAspectFill
            imageView.clipsToBounds = true
            addSubview(imageView)
        }

        required init?(coder: NSCoder) {
            fatalError("init(coder:) has not been implemented")
        }

        override func layoutSubviews() {
            super.layoutSubviews()
            imageView.frame = bounds
        }

        private func startDisplayLink() {
            displayLink?.invalidate()
            displayLink = CADisplayLink(target: self, selector: #selector(updateFrame))
            displayLink?.preferredFrameRateRange = CAFrameRateRange(minimum: 24, maximum: 60, preferred: 30)
            displayLink?.add(to: .main, forMode: .common)
        }

        @objc private func updateFrame() {
            guard let manager else { return }
            // Read latestImage directly — UIKit image view swap is near-zero cost
            Task { @MainActor in
                if let image = manager.latestImage {
                    self.imageView.image = image
                }
            }
        }

        override func removeFromSuperview() {
            displayLink?.invalidate()
            displayLink = nil
            super.removeFromSuperview()
        }
    }
}
