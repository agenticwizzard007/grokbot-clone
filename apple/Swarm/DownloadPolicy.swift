import Foundation

enum DownloadPolicy {
    /// True when a Content-Disposition header asks the client to save the body
    /// as a file ("attachment", optionally followed by parameters such as a
    /// filename). Only the disposition type counts, so `inline; filename="attachment.png"`
    /// stays inline.
    static func isAttachment(_ contentDisposition: String?) -> Bool {
        guard let value = contentDisposition,
              let type = value.split(separator: ";", maxSplits: 1, omittingEmptySubsequences: false).first else { return false }
        return type.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() == "attachment"
    }
}
