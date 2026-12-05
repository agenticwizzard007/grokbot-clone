#if os(iOS)
import AVFoundation
import SwiftUI
import UIKit

/// "Scan the code on your computer": the native camera finds the QR code shown on the Mac (Settings > Phone)
/// and hands it to the server's /link page, which asks the user to confirm. Nothing is linked from here directly.
struct LinkScannerView: View {
    let onScan: (String) -> Bool
    let onEnterCode: () -> Void
    let onPasteLink: () -> Void
    let onClose: () -> Void
    @State private var torch = false
    @State private var access = AVCaptureDevice.authorizationStatus(for: .video)
    @State private var notice: String?

    var body: some View {
        ZStack {
            Color.black.ignoresSafeArea()
            if access == .authorized {
                CameraScanner(torch: torch) { text in
                    if onScan(text) { return true }
                    notice = "That is not a Swarm code. Make a new one on your Mac."
                    return false
                }
                .ignoresSafeArea()
                Viewfinder().ignoresSafeArea().allowsHitTesting(false)
            } else {
                VStack(spacing: 14) {
                    Image(systemName: "camera").font(.system(size: 40)).foregroundStyle(.white.opacity(0.8))
                    Text(access == .notDetermined ? "Swarm needs the camera to scan the code." : "Camera access is off for Swarm.")
                        .foregroundStyle(.white).multilineTextAlignment(.center)
                    if access == .notDetermined {
                        Button("Allow camera") { AVCaptureDevice.requestAccess(for: .video) { _ in DispatchQueue.main.async { access = AVCaptureDevice.authorizationStatus(for: .video) } } }
                            .buttonStyle(.borderedProminent)
                    } else if let url = URL(string: UIApplication.openSettingsURLString) {
                        Button("Open Settings") { UIApplication.shared.open(url) }.buttonStyle(.borderedProminent)
                    }
                }
                .padding(32)
            }
            VStack(spacing: 0) {
                HStack {
                    CircleButton(systemName: "xmark", label: "Close", action: onClose)
                    Spacer()
                    if access == .authorized {
                        CircleButton(systemName: torch ? "flashlight.on.fill" : "flashlight.off.fill", label: torch ? "Turn off the light" : "Turn on the light") { torch.toggle() }
                    }
                }
                .padding(.horizontal, 16).padding(.top, 8)
                Text("Scan the code on your computer")
                    .font(.title3.weight(.semibold)).foregroundStyle(.white).multilineTextAlignment(.center)
                    .padding(.top, 18).padding(.horizontal, 24)
                Text("On your Mac, open Swarm, then Settings, Phone.")
                    .font(.subheadline).foregroundStyle(.white.opacity(0.8)).multilineTextAlignment(.center)
                    .padding(.top, 6).padding(.horizontal, 24)
                Spacer()
                if let notice {
                    Text(notice).font(.footnote).foregroundStyle(.white).padding(.horizontal, 14).padding(.vertical, 8)
                        .background(.black.opacity(0.6), in: Capsule()).padding(.bottom, 12)
                }
                HStack(spacing: 10) {
                    Pill(title: "Enter a code", systemName: "keyboard", action: onEnterCode)
                    Pill(title: "Paste a link", systemName: "doc.on.clipboard", action: onPasteLink)
                }
                .padding(.bottom, 24)
            }
        }
        .statusBarHidden(false)
        .preferredColorScheme(.dark)
    }
}

private struct CircleButton: View {
    let systemName: String
    let label: String
    let action: () -> Void
    var body: some View {
        Button(action: action) {
            Image(systemName: systemName).font(.system(size: 17, weight: .semibold)).foregroundStyle(.white)
                .frame(width: 44, height: 44).background(.black.opacity(0.45), in: Circle())
        }
        .accessibilityLabel(label)
    }
}

private struct Pill: View {
    let title: String
    let systemName: String
    let action: () -> Void
    var body: some View {
        Button(action: action) {
            Label(title, systemImage: systemName).font(.subheadline.weight(.semibold)).foregroundStyle(.white)
                .padding(.horizontal, 16).frame(minHeight: 44).background(.white.opacity(0.18), in: Capsule())
        }
    }
}

/// A square cut out of a dim layer, with rounded corners, so the user knows where to point.
private struct Viewfinder: View {
    var body: some View {
        GeometryReader { proxy in
            let side = min(proxy.size.width, proxy.size.height) * 0.68
            let rect = CGRect(x: (proxy.size.width - side) / 2, y: (proxy.size.height - side) / 2, width: side, height: side)
            ZStack {
                Path { path in
                    path.addRect(CGRect(origin: .zero, size: proxy.size))
                    path.addRoundedRect(in: rect, cornerSize: CGSize(width: 24, height: 24))
                }
                .fill(Color.black.opacity(0.55), style: FillStyle(eoFill: true))
                RoundedRectangle(cornerRadius: 24).stroke(Color.white, lineWidth: 3)
                    .frame(width: side, height: side).position(x: rect.midX, y: rect.midY)
            }
        }
    }
}

/// The live camera with QR detection (AVFoundation). Calls onCode for each new code until one is accepted.
private struct CameraScanner: UIViewControllerRepresentable {
    let torch: Bool
    let onCode: (String) -> Bool

    func makeUIViewController(context: Context) -> ScannerController {
        let controller = ScannerController()
        controller.onCode = onCode
        return controller
    }

    func updateUIViewController(_ controller: ScannerController, context: Context) {
        controller.onCode = onCode
        controller.setTorch(torch)
    }
}

final class ScannerController: UIViewController, AVCaptureMetadataOutputObjectsDelegate {
    var onCode: ((String) -> Bool)?
    private let session = AVCaptureSession()
    private var preview: AVCaptureVideoPreviewLayer?
    private var device: AVCaptureDevice?
    private var last: String?
    private var done = false

    override func viewDidLoad() {
        super.viewDidLoad()
        view.backgroundColor = .black
        guard let device = AVCaptureDevice.default(for: .video), let input = try? AVCaptureDeviceInput(device: device), session.canAddInput(input) else { return }
        self.device = device
        session.addInput(input)
        let output = AVCaptureMetadataOutput()
        guard session.canAddOutput(output) else { return }
        session.addOutput(output)
        output.setMetadataObjectsDelegate(self, queue: .main)
        output.metadataObjectTypes = output.availableMetadataObjectTypes.contains(.qr) ? [.qr] : []
        let layer = AVCaptureVideoPreviewLayer(session: session)
        layer.videoGravity = .resizeAspectFill
        view.layer.addSublayer(layer)
        preview = layer
    }

    override func viewDidLayoutSubviews() {
        super.viewDidLayoutSubviews()
        preview?.frame = view.bounds
    }

    override func viewWillAppear(_ animated: Bool) {
        super.viewWillAppear(animated)
        let session = session
        DispatchQueue.global(qos: .userInitiated).async { if !session.isRunning { session.startRunning() } }
    }

    override func viewWillDisappear(_ animated: Bool) {
        super.viewWillDisappear(animated)
        setTorch(false)
        let session = session
        DispatchQueue.global(qos: .userInitiated).async { if session.isRunning { session.stopRunning() } }
    }

    func setTorch(_ on: Bool) {
        guard let device, device.hasTorch, (try? device.lockForConfiguration()) != nil else { return }
        device.torchMode = on ? .on : .off
        device.unlockForConfiguration()
    }

    func metadataOutput(_ output: AVCaptureMetadataOutput, didOutput objects: [AVMetadataObject], from connection: AVCaptureConnection) {
        guard !done, let code = objects.compactMap({ ($0 as? AVMetadataMachineReadableCodeObject)?.stringValue }).first, code != last else { return }
        last = code
        if onCode?(code) == true {
            done = true
            UINotificationFeedbackGenerator().notificationOccurred(.success)
        }
    }
}
#endif
