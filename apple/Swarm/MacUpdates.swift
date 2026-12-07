#if os(macOS) && !SWARM_APP_STORE
import Combine
import Foundation
import Sparkle

/// Only the distribution signer enables updates. Debug and parity builds stay idle.
@MainActor
final class MacUpdates: ObservableObject {
    @Published private(set) var canCheckForUpdates = false
    private var controller: SPUStandardUpdaterController?
    private var observation: AnyCancellable?

    init() {
        #if !DEBUG
        guard Bundle.main.object(forInfoDictionaryKey: "SwarmSignedRelease") as? Bool == true else { return }
        let controller = SPUStandardUpdaterController(startingUpdater: true, updaterDelegate: nil, userDriverDelegate: nil)
        self.controller = controller
        observation = controller.updater.publisher(for: \.canCheckForUpdates)
            .receive(on: RunLoop.main)
            .sink { [weak self] in self?.canCheckForUpdates = $0 }
        #endif
    }

    func checkForUpdates() {
        controller?.checkForUpdates(nil)
    }
}
#endif
