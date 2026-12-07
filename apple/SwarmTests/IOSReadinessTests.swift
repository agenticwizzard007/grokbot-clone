#if os(iOS)
import UIKit
import XCTest

/// App Store readiness checks for the iPhone target's committed configuration.
/// The simulator test process reads these straight from the checkout.
final class IOSReadinessTests: XCTestCase {
    private let apple = URL(fileURLWithPath: #filePath).deletingLastPathComponent().deletingLastPathComponent()

    private func plist(_ path: String) throws -> [String: Any] {
        try XCTUnwrap(NSDictionary(contentsOf: apple.appendingPathComponent(path)) as? [String: Any], path)
    }

    func testComputerViewerCanRotateOnPhoneAndTablet() throws {
        let info = try plist("Configuration/iOS-Info.plist")
        for key in ["UISupportedInterfaceOrientations", "UISupportedInterfaceOrientations~ipad"] {
            let orientations = try XCTUnwrap(info[key] as? [String])
            XCTAssertTrue(orientations.contains("UIInterfaceOrientationLandscapeLeft"))
            XCTAssertTrue(orientations.contains("UIInterfaceOrientationLandscapeRight"))
        }
    }

    func testInfoPlistDeclaresEveryPromptAndTheReviewKeys() throws {
        let info = try plist("Configuration/iOS-Info.plist")
        for key in ["NSCameraUsageDescription", "NSPhotoLibraryUsageDescription", "NSPhotoLibraryAddUsageDescription", "NSMicrophoneUsageDescription", "NSSpeechRecognitionUsageDescription"] {
            let text = try XCTUnwrap(info[key] as? String, key)
            XCTAssertTrue(text.contains("Swarm"), key)
            XCTAssertFalse(text.contains("\u{2014}") || text.contains("\u{2013}"), "\(key) has an em or en dash")
        }
        // Local notifications need no usage text. The only background mode is the needs-you app
        // refresh (S24, Notifications.swift), with its one permitted task identifier.
        XCTAssertEqual(info["UIBackgroundModes"] as? [String], ["fetch"])
        XCTAssertEqual(info["BGTaskSchedulerPermittedIdentifiers"] as? [String], ["so.swarms.app.needs-you-refresh"])
        XCTAssertEqual(info["ITSAppUsesNonExemptEncryption"] as? Bool, false)
        XCTAssertEqual(info["CFBundleDisplayName"] as? String, "Swarm")
        XCTAssertEqual(info["CFBundleShortVersionString"] as? String, "$(MARKETING_VERSION)")
        XCTAssertEqual(info["CFBundleVersion"] as? String, "$(CURRENT_PROJECT_VERSION)")
        let launch = try XCTUnwrap(info["UILaunchScreen"] as? [String: Any])
        XCTAssertEqual(launch["UIColorName"] as? String, "LaunchBackground")
        XCTAssertEqual(launch["UIImageName"] as? String, "LaunchLogo")
        let ats = info["NSAppTransportSecurity"] as? [String: Any] ?? [:]
        XCTAssertNil(ats["NSAllowsArbitraryLoads"])
        XCTAssertNil(ats["NSAllowsArbitraryLoadsInWebContent"])
        let schemes = (info["CFBundleURLTypes"] as? [[String: Any]] ?? []).flatMap { $0["CFBundleURLSchemes"] as? [String] ?? [] }
        XCTAssertEqual(schemes, [SignInAttempt.callbackScheme])
    }

    func testPrivacyManifestIsValidAndDeclaresNoTracking() throws {
        let manifest = try plist("Swarm/PrivacyInfo.xcprivacy")
        XCTAssertEqual(manifest["NSPrivacyTracking"] as? Bool, false)
        XCTAssertEqual((manifest["NSPrivacyTrackingDomains"] as? [String])?.count, 0)
        let apis = try XCTUnwrap(manifest["NSPrivacyAccessedAPITypes"] as? [[String: Any]])
        XCTAssertTrue(apis.contains { $0["NSPrivacyAccessedAPIType"] as? String == "NSPrivacyAccessedAPICategoryUserDefaults" })
        for api in apis { XCTAssertFalse((api["NSPrivacyAccessedAPITypeReasons"] as? [String] ?? []).isEmpty) }
        let collected = try XCTUnwrap(manifest["NSPrivacyCollectedDataTypes"] as? [[String: Any]])
        for item in collected { XCTAssertEqual(item["NSPrivacyCollectedDataTypeTracking"] as? Bool, false) }
    }

    func testIconAndLaunchAssetsArePresent() throws {
        let assets = apple.appendingPathComponent("Swarm/Assets.xcassets")
        let icon = try JSONSerialization.jsonObject(with: Data(contentsOf: assets.appendingPathComponent("AppIcon.appiconset/Contents.json"))) as? [String: Any]
        let images = try XCTUnwrap(icon?["images"] as? [[String: Any]])
        let ios = try XCTUnwrap(images.first { $0["platform"] as? String == "ios" })
        XCTAssertEqual(ios["size"] as? String, "1024x1024")
        let file = try XCTUnwrap(ios["filename"] as? String)
        let image = try XCTUnwrap(UIImage(contentsOfFile: assets.appendingPathComponent("AppIcon.appiconset/\(file)").path))
        XCTAssertEqual(image.size.width * image.scale, 1024)
        let alpha = try XCTUnwrap(image.cgImage?.alphaInfo)
        XCTAssertTrue([.none, .noneSkipFirst, .noneSkipLast].contains(alpha), "The App Store icon must not have an alpha channel")
        XCTAssertTrue(FileManager.default.fileExists(atPath: assets.appendingPathComponent("LaunchLogo.imageset/Contents.json").path))
        XCTAssertTrue(FileManager.default.fileExists(atPath: assets.appendingPathComponent("LaunchBackground.colorset/Contents.json").path))
    }
}
#endif
