import Foundation
import CryptoKit

// Only the public key reaches stdout. The seed is supplied in a private file.
do {
    let encoded = try String(contentsOfFile: CommandLine.arguments[1], encoding: .utf8)
    guard let seed = Data(base64Encoded: encoded.trimmingCharacters(in: .whitespacesAndNewlines)), seed.count == 32 else {
        exit(1)
    }
    let key = try Curve25519.Signing.PrivateKey(rawRepresentation: seed)
    print(key.publicKey.rawRepresentation.base64EncodedString())
} catch {
    exit(1)
}
