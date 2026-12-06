import ImageIO
import PhotosUI
import SwiftUI
import UniformTypeIdentifiers

/// The terminal prompt bar's `+`: photos, a camera shot or files to send into the terminal, where
/// the Mac takes uploads, and this phone's clipboard text onto the Mac's pasteboard, where it takes
/// that. Files wait while others are on their way.
struct TerminalSendMenu: View {
    let uploads: Bool
    let clipboard: Bool
    let sending: Bool
    let pick: ([PickedFile]) -> Void
    let sendClipboard: () -> Void
    @State private var choosingPhotos = false
    @State private var photos: [PhotosPickerItem] = []
    @State private var shooting = false
    @State private var choosingFiles = false

    var body: some View {
        Menu {
            if uploads {
                Section {
                    Button("Photo Library", systemImage: "photo.on.rectangle") { choosingPhotos = true }
                    if UIImagePickerController.isSourceTypeAvailable(.camera) {
                        Button("Camera", systemImage: "camera") { shooting = true }
                    }
                    Button("Choose File", systemImage: "folder") { choosingFiles = true }
                }
                .disabled(sending)
            }
            if clipboard {
                Button("Send Clipboard to Mac", systemImage: "doc.on.clipboard", action: sendClipboard)
            }
        } label: {
            ComposerPlus()
        }
        .buttonStyle(.plain)
        .accessibilityLabel("Send to Mac")
        .accessibilityIdentifier("terminal.send")
        .photosPicker(isPresented: $choosingPhotos, selection: $photos, maxSelectionCount: 10, matching: .images)
        .onChange(of: photos) { _, items in
            guard !items.isEmpty else { return }
            photos = []
            pick(PickedFile.photos(items))
        }
        .fullScreenCover(isPresented: $shooting) {
            CameraPicker { image in pick([PickedFile.shot(image)]) }.ignoresSafeArea()
        }
        .fileImporter(isPresented: $choosingFiles, allowedContentTypes: [.item], allowsMultipleSelection: true) { result in
            if case .success(let urls) = result { pick(urls.map(PickedFile.file)) }
        }
    }
}

extension PickedFile {
    /// Most a terminal takes: the core's `MAX_UPLOAD_BYTES`, which the facade does not export. A
    /// larger file is refused before it is read into memory.
    static let maxBytes = 25 * 1_048_576

    /// A file from Files, read inside its security scope once its turn comes.
    static func file(_ url: URL) -> PickedFile {
        PickedFile { () throws(WorkspaceProblem) in
            let scoped = url.startAccessingSecurityScopedResource()
            defer { if scoped { url.stopAccessingSecurityScopedResource() } }
            let size = (try? url.resourceValues(forKeys: [.fileSizeKey]))?.fileSize ?? 0
            guard size <= maxBytes else { throw .fileTooBig }
            guard let data = try? Data(contentsOf: url) else { throw .fileUnreadable }
            return Contents(name: url.lastPathComponent, data: data)
        }
    }

    static func photos(_ items: [PhotosPickerItem]) -> [PickedFile] {
        let stamp = PickedFile.stamp()
        return items.enumerated().map { index, item in
            PickedFile { () async throws(WorkspaceProblem) in
                guard let data = try? await item.loadTransferable(type: Data.self) else { throw .fileUnreadable }
                return try photo(data, named: items.count > 1 ? "photo-\(stamp)-\(index + 1)" : "photo-\(stamp)")
            }
        }
    }

    /// A photo's bytes as agents read them: PNG, JPEG and GIF as they are, any other form (HEIC, which
    /// the library may hand over as it keeps it) made a JPEG; named for what the bytes are, a JPEG
    /// `.jpg` as a camera's shot is.
    static func photo(_ data: Data, named base: String) throws(WorkspaceProblem) -> Contents {
        let kept: [UTType: String] = [.png: "png", .jpeg: "jpg", .gif: "gif"]
        let type = CGImageSourceCreateWithData(data as CFData, nil).flatMap(CGImageSourceGetType).flatMap { UTType($0 as String) }
        if let type, let suffix = kept[type] {
            guard data.count <= maxBytes else { throw .fileTooBig }
            return Contents(name: "\(base).\(suffix)", data: data)
        }
        guard let jpeg = UIImage(data: data)?.jpegData(compressionQuality: 0.9) else { throw .fileUnreadable }
        guard jpeg.count <= maxBytes else { throw .fileTooBig }
        return Contents(name: "\(base).jpg", data: jpeg)
    }

    static func shot(_ image: UIImage) -> PickedFile {
        let name = "photo-\(stamp()).jpg"
        return PickedFile { () throws(WorkspaceProblem) in
            guard let data = image.jpegData(compressionQuality: 0.9) else { throw .fileUnreadable }
            return Contents(name: name, data: data)
        }
    }

    /// "20261206-153012": a photo has no name of its own, so it is named for when it was sent.
    private static func stamp() -> String {
        let formatter = DateFormatter()
        formatter.locale = Locale(identifier: "en_US_POSIX")
        formatter.dateFormat = "yyyyMMdd-HHmmss"
        return formatter.string(from: .now)
    }
}
