import Foundation
import Combine
import UIKit
import MWDATCore
import MWDATCamera

@MainActor
class RayBanManager: NSObject, ObservableObject, FrameSource {

    // MARK: - FrameSource Protocol

    @Published var latestFrame: Data?
    @Published var latestImage: UIImage?
    @Published private(set) var isRunning: Bool = false
    @Published private(set) var connectionStatus: FrameSourceStatus = .disconnected
    @Published var frameCount: Int = 0

    let sourceType: FrameSourceType = .rayBan

    // MARK: - State

    @Published var glassesName: String = "Not Connected"
    @Published var hasActiveDevice: Bool = false
    @Published var registrationState: String = "unregistered"
    @Published var isRegistered: Bool = false

    // DAT SDK (1.x: DeviceSession -> Camera -> Stream)
    private var deviceSession: DeviceSession?
    private var camera: MWDATCamera.Camera?
    private var deviceSelector: AutoDeviceSelector?
    private var sessionTokens: [AnyListenerToken] = []
    private var streamTokens: [AnyListenerToken] = []
    private var deviceMonitorTask: Task<Void, Never>?
    private var registrationTask: Task<Void, Never>?
    private var isStartingCamera = false
    private var photoContinuation: CheckedContinuation<Data?, Never>?
    private var photoRequestId = 0
    private let photoMaxSide: CGFloat = 2048

    // Full 12MP (4032x3024) glasses photos through the experimental standalone `camera.photo`
    // capability (DAT SDK 1.0+). Meta allows it on developer/beta release channels only, so it
    // is compiled in only when the GLASSES_FULL_RES Swift compilation condition is set.
    // Without the flag, photos come from `stream.capturePhoto` at 1440x1080 as before.
    #if GLASSES_FULL_RES
    private var photoState: PhotoState = .stopped
    private var photoTokens: [AnyListenerToken] = []
    /// The video stream is stopped on purpose for a full-res photo; don't tear the camera down.
    private var isStreamPausedForPhoto = false
    /// After two failures in a row, normal photos are used until the app is opened again.
    private var fullResFailures = 0
    static let fullResKey = "fullResPhotos"
    private static var wantsFullRes: Bool { UserDefaults.standard.object(forKey: fullResKey) as? Bool ?? true }
    #endif
    private var isWaitingForDevice = false
    private var noDeviceTimeoutTask: Task<Void, Never>?

    private var frameInterval: TimeInterval = 1.0
    private var jpegQuality: CGFloat = 0.5
    private var lastCaptureTime: Date = .distantPast

    // MARK: - Configuration

    func configure(frameInterval: TimeInterval = 1.0, jpegQuality: CGFloat = 0.5) {
        self.frameInterval = frameInterval
        self.jpegQuality = jpegQuality
    }

    // MARK: - Registration (MUST complete before streaming)

    func startMonitoringRegistration() {
        let wearables = Wearables.shared
        registrationTask = Task { @MainActor in
            for await state in wearables.registrationStateStream() {
                switch state {
                case .registered:
                    self.registrationState = "registered"
                    self.isRegistered = true
                    print("[RayBan] Registration complete")
                case .registering:
                    self.registrationState = "registering"
                    print("[RayBan] Registration in progress...")
                case .available, .unavailable:
                    self.registrationState = "unregistered"
                    self.isRegistered = false
                    print("[RayBan] Not registered")
                @unknown default:
                    break
                }
            }
        }

        let currentState = wearables.registrationState
        switch currentState {
        case .registered:
            isRegistered = true
            registrationState = "registered"
        case .registering:
            registrationState = "registering"
        case .available, .unavailable:
            registrationState = "unregistered"
        @unknown default:
            break
        }
    }

    func register() async {
        guard !isRegistered else {
            print("[RayBan] Already registered")
            return
        }

        do {
            print("[RayBan] Starting registration with Meta AI...")
            connectionStatus = .connecting
            try await Wearables.shared.startRegistration()
        } catch {
            print("[RayBan] Registration error: \(error)")
            connectionStatus = .error("Registration failed: \(error.localizedDescription)")
        }
    }

    // MARK: - FrameSource Implementation

    func start() throws {
        guard !isRunning, deviceSession == nil, !isWaitingForDevice else { return }

        let currentState = Wearables.shared.registrationState
        if currentState == .registered {
            isRegistered = true
            registrationState = "registered"
        }

        guard isRegistered else {
            print("[RayBan] Not registered (state: \(currentState)) — starting registration first")
            connectionStatus = .error("Tap 'Connect Glasses' in Settings to register with Meta AI first")
            Task { await register() }
            return
        }

        connectionStatus = .connecting
        print("[RayBan] Starting device session...")

        let wearables = Wearables.shared
        let selector = AutoDeviceSelector(wearables: wearables)
        self.deviceSelector = selector

        isWaitingForDevice = true
        deviceMonitorTask = Task { @MainActor in
            for await device in selector.activeDeviceStream() {
                self.hasActiveDevice = device != nil
                if device != nil {
                    self.glassesName = "Ray-Ban Meta"
                    print("[RayBan] Device active")
                    self.startSessionIfNeeded()
                } else {
                    self.glassesName = "No Device"
                    print("[RayBan] No active device")
                }
            }
        }

        noDeviceTimeoutTask = Task { @MainActor in
            try? await Task.sleep(nanoseconds: 15_000_000_000)
            guard !Task.isCancelled, self.isWaitingForDevice, self.deviceSession == nil else { return }
            self.connectionStatus = .error("No glasses found yet. Wear them with the arms open and keep Meta AI running.")
        }
    }

    private func startSessionIfNeeded() {
        guard isWaitingForDevice, deviceSession == nil, let selector = deviceSelector else { return }
        connectionStatus = .connecting
        do {
            let session = try Wearables.shared.createSession(deviceSelector: selector)
            deviceSession = session
            observeSession(session)
            try session.start()
        } catch {
            print("[RayBan] Session error: \(error)")
            deviceSession = nil
            sessionTokens = []
            connectionStatus = .error("Glasses session failed: \(error.localizedDescription)")
        }
    }

    // MARK: - Session

    private func observeSession(_ session: DeviceSession) {
        let stateToken = session.statePublisher.listen { [weak self] state in
            Task { @MainActor [weak self] in
                self?.handleSessionState(state, session: session)
            }
        }
        let errorToken = session.errorPublisher.listen { [weak self] error in
            Task { @MainActor [weak self] in
                guard let self else { return }
                print("[RayBan] Session error: \(error)")
                self.connectionStatus = .error(error.localizedDescription)
            }
        }
        sessionTokens = [stateToken, errorToken]
    }

    private func handleSessionState(_ state: DeviceSessionState, session: DeviceSession) {
        guard deviceSession === session else { return }
        print("[RayBan] Session state: \(state)")
        switch state {
        case .started:
            guard camera == nil, !isStartingCamera else { return }
            isStartingCamera = true
            Task { @MainActor in
                await self.startCamera(on: session)
                self.isStartingCamera = false
            }
        case .stopped:
            let lastStatus = connectionStatus
            teardown()
            if case .error = lastStatus { connectionStatus = lastStatus }
        case .idle, .starting, .paused, .stopping:
            break
        @unknown default:
            break
        }
    }

    // MARK: - Camera

    private func startCamera(on session: DeviceSession) async {
        let wearables = Wearables.shared
        do {
            print("[RayBan] Checking camera permission...")
            var status = try await wearables.checkPermissionStatus(.camera)
            if status != .granted {
                print("[RayBan] Requesting camera permission (will open Meta AI)...")
                status = try await wearables.requestPermission(.camera)
            }
            guard status == .granted else {
                connectionStatus = .error("Camera permission denied. Grant in Meta AI app.")
                return
            }
        } catch {
            print("[RayBan] Permission error: \(error)")
            connectionStatus = .error("Camera permission failed: \(error.localizedDescription)")
            return
        }

        guard deviceSession === session, camera == nil else { return }

        let config = StreamConfiguration(
            videoCodec: .raw,
            resolution: .high,
            frameRate: 30
        )

        do {
            guard let newCamera = try session.addCamera(config: config) else {
                connectionStatus = .error("Couldn't create the glasses camera. Try again.")
                return
            }
            camera = newCamera
            observeStream(newCamera.stream)
            newCamera.stream.start()
            print("[RayBan] Stream start requested")
        } catch {
            print("[RayBan] Camera error: \(error)")
            camera = nil
            connectionStatus = .error("Glasses camera failed: \(error.localizedDescription)")
        }
    }

    private func observeStream(_ stream: MWDATCamera.Stream) {
        let stateToken = stream.statePublisher.listen { [weak self] state in
            Task { @MainActor [weak self] in
                guard let self else { return }
                print("[RayBan] Stream state: \(state)")
                switch state {
                case .streaming:
                    self.isRunning = true
                    self.connectionStatus = .connected
                case .stopped:
                    #if GLASSES_FULL_RES
                    if self.isStreamPausedForPhoto { return }
                    #endif
                    self.isRunning = false
                    self.streamTokens = []
                    self.camera?.stop()
                    self.camera = nil
                    if case .error = self.connectionStatus {} else {
                        self.connectionStatus = .disconnected
                    }
                case .waitingForDevice, .starting, .stopping, .paused:
                    self.connectionStatus = .connecting
                @unknown default:
                    break
                }
            }
        }

        let frameToken = stream.videoFramePublisher.listen { [weak self] videoFrame in
            Task { @MainActor [weak self] in
                guard let self else { return }
                guard let uiImage = videoFrame.makeUIImage() else { return }

                self.latestImage = uiImage
                self.frameCount += 1

                let now = Date()
                if now.timeIntervalSince(self.lastCaptureTime) >= self.frameInterval {
                    self.lastCaptureTime = now
                    if let jpegData = uiImage.jpegData(compressionQuality: self.jpegQuality) {
                        self.latestFrame = jpegData
                    }
                }
            }
        }

        let errorToken = stream.errorPublisher.listen { [weak self] error in
            Task { @MainActor [weak self] in
                guard let self else { return }
                print("[RayBan] Stream error: \(error)")
                self.connectionStatus = .error(error.localizedDescription)
            }
        }

        let photoToken = stream.photoDataPublisher.listen { [weak self] photo in
            Task { @MainActor [weak self] in
                guard let self else { return }
                print("[RayBan] Photo received (\(photo.data.count) bytes)")
                self.finishPhoto(self.preparePhoto(photo.data))
            }
        }

        streamTokens = [stateToken, frameToken, errorToken, photoToken]
    }

    // MARK: - Still photo

    func capturePhoto(timeout: TimeInterval = 5.0) async -> Data? {
        guard isRunning, let camera, photoContinuation == nil else { return nil }
        #if GLASSES_FULL_RES
        // The last photo may still be giving the camera back to the stream
        guard await waitUntil(timeout: 8, { !self.isStreamPausedForPhoto }) else { return nil }
        if Self.wantsFullRes, fullResFailures < 2, self.camera === camera {
            if let data = await captureFullResPhoto(camera) { return data }
            print("[RayBan] Full-res photo failed; falling back to stream photo")
        }
        guard isRunning, self.camera === camera, photoContinuation == nil else { return nil }
        #endif
        guard camera.stream.capturePhoto(format: .jpeg) else {
            print("[RayBan] Photo capture refused")
            return nil
        }
        photoRequestId += 1
        let requestId = photoRequestId
        return await withCheckedContinuation { continuation in
            photoContinuation = continuation
            Task { @MainActor [weak self] in
                try? await Task.sleep(nanoseconds: UInt64(timeout * 1_000_000_000))
                guard let self, self.photoRequestId == requestId else { return }
                print("[RayBan] Photo capture timed out")
                self.finishPhoto(nil)
            }
        }
    }

    #if GLASSES_FULL_RES
    /// Stops the video stream (the standalone photo needs the camera to itself), takes one
    /// photo at `.full` resolution, then starts the stream again. Returns the JPEG untouched.
    private func captureFullResPhoto(_ camera: MWDATCamera.Camera) async -> Data? {
        let photo = camera.photo
        photoState = .stopped
        observePhoto(photo) // every time: the camera may be a new one

        isStreamPausedForPhoto = true
        camera.stream.stop()
        _ = await waitUntil(timeout: 3) { camera.stream.state == .stopped }

        photo.start()
        var data: Data?
        if await waitUntil(timeout: 6, { [weak self] in self?.photoState == .started }) {
            data = await receiveFullResPhoto(photo)
        } else {
            print("[RayBan] Photo capability did not start (\(photoState))")
        }
        fullResFailures = data == nil ? fullResFailures + 1 : 0

        photo.stop()
        photoTokens = []
        let resumed = Task { @MainActor in await self.resumeStream(camera) }
        // A normal photo comes from the stream, so it has to be back first
        if data == nil { await resumed.value }
        return data
    }

    private func receiveFullResPhoto(_ photo: Photo) async -> Data? {
        photoRequestId += 1
        let requestId = photoRequestId
        return await withCheckedContinuation { continuation in
            photoContinuation = continuation
            photo.capturePhoto(resolution: .full, quality: .high)
            Task { @MainActor [weak self] in
                try? await Task.sleep(nanoseconds: 25_000_000_000)
                guard let self, self.photoRequestId == requestId else { return }
                print("[RayBan] Full-res photo timed out")
                self.finishPhoto(nil)
            }
        }
    }

    private func resumeStream(_ paused: MWDATCamera.Camera) async {
        guard camera === paused else { return } // disconnected meanwhile
        paused.stream.start()
        let isBack = await waitUntil(timeout: 8) { paused.stream.state == .streaming }
        guard camera === paused else { return }
        isStreamPausedForPhoto = false
        if !isBack {
            print("[RayBan] The stream did not come back; reconnecting")
            stop()
            try? start()
        }
    }

    private func observePhoto(_ photo: Photo) {
        let stateToken = photo.statePublisher.listen { [weak self] state in
            Task { @MainActor [weak self] in
                print("[RayBan] Photo state: \(state)")
                self?.photoState = state
            }
        }
        let dataToken = photo.photoDataPublisher.listen { [weak self] capture in
            Task { @MainActor [weak self] in
                print("[RayBan] Full-res photo received (\(capture.imageData.count) bytes)")
                self?.finishPhoto(capture.imageData)
            }
        }
        let errorToken = photo.errorPublisher.listen { [weak self] error in
            Task { @MainActor [weak self] in
                print("[RayBan] Photo error: \(error)")
                self?.finishPhoto(nil)
            }
        }
        photoTokens = [stateToken, dataToken, errorToken]
    }

    private func waitUntil(timeout: TimeInterval, _ condition: () -> Bool) async -> Bool {
        let deadline = Date().addingTimeInterval(timeout)
        while !condition() {
            if Date() >= deadline { return false }
            try? await Task.sleep(nanoseconds: 50_000_000)
        }
        return true
    }
    #endif

    private func finishPhoto(_ data: Data?) {
        guard let continuation = photoContinuation else { return }
        photoContinuation = nil
        photoRequestId += 1
        continuation.resume(returning: data)
    }

    private func preparePhoto(_ data: Data) -> Data {
        guard let image = UIImage(data: data) else { return data }
        let longSide = max(image.size.width, image.size.height) * image.scale
        guard longSide > photoMaxSide else { return data }
        let ratio = photoMaxSide / longSide
        let target = CGSize(width: image.size.width * image.scale * ratio,
                            height: image.size.height * image.scale * ratio)
        let format = UIGraphicsImageRendererFormat()
        format.scale = 1
        let resized = UIGraphicsImageRenderer(size: target, format: format).image { _ in
            image.draw(in: CGRect(origin: .zero, size: target))
        }
        return resized.jpegData(compressionQuality: 0.85) ?? data
    }

    // MARK: - Stop

    func stop() {
        let session = deviceSession
        teardown()
        session?.stop()
    }

    private func teardown() {
        finishPhoto(nil)
        #if GLASSES_FULL_RES
        photoTokens = []
        photoState = .stopped
        isStreamPausedForPhoto = false
        #endif
        streamTokens = []
        sessionTokens = []
        camera?.stop()
        camera = nil
        deviceSession = nil
        deviceMonitorTask?.cancel()
        deviceMonitorTask = nil
        deviceSelector = nil
        noDeviceTimeoutTask?.cancel()
        noDeviceTimeoutTask = nil
        isWaitingForDevice = false
        isStartingCamera = false
        isRunning = false
        connectionStatus = .disconnected
        latestFrame = nil
        latestImage = nil
        glassesName = "Not Connected"
        hasActiveDevice = false
    }

    func consumeFrame() -> Data? {
        return latestFrame
    }

    func cleanup() {
        stop()
        registrationTask?.cancel()
        registrationTask = nil
    }
}
