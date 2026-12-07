import PhotosUI
import SwiftUI
import UniformTypeIdentifiers

/// The message field and its buttons (docs/design/iphone.md, "A project's hub"): it takes text, dictation (the
/// keyboard's microphone, which needs nothing of the app), photos from the library and from the camera; Stop is where
/// Send was while the agent works, and Send comes back beside it once something is written, to steer or queue.
struct ConversationComposer: View {
    @Bindable var draft: MessageField
    let pictures: ConversationPictures
    let status: ConversationStatus
    @Binding var steer: Bool
    let answerNotice: Binding<Bool>?
    /// Whether the client is connected to the engine: sending waits for it.
    let connected: Bool
    let send: () -> Void
    let stop: () -> Void
    /// A project's side chat's field (#1364): what is written goes by `ask` alone, on the channel, never by the ordinary
    /// sender or the Outbox; out of reach, the field keeps what was written and takes nothing.
    var sideChat: SideChat? = nil

    struct SideChat {
        /// The field, Attach, Send and Stop act now.
        let available: Bool
        /// Why they do not, under the field.
        let line: String?
        /// Sends a question with what it carries, steered or as a follow-up: nil once the Mac took it, else the sentence
        /// that came back, which the screen shows. Everything goes back in the field when it is not taken.
        let ask: @MainActor (_ text: String, _ attachments: [[String: Any]], _ steer: Bool) async -> String?
    }

    @State private var choosingPhotos = false
    @State private var chosen: [PhotosPickerItem] = []
    @State private var usingCamera = false
    @Environment(AppSession.self) private var session
    @Environment(PhoneLink.self) private var macLink: PhoneLink?
    @State private var choosingFiles = false
    @State private var files = ConversationDraftFiles()
    @State private var fileProblems: [String] = []
    @State private var readingFiles = false
    @State private var sendingFiles = false
    #if DEBUG
    @State private var picturingAttach = false
    @State private var picturingHandoff: ConversationHandoffPicture?
    #endif
    @FocusState private var focused: Bool

    // The footer already gives us the exact EngineKit draft. Resolve its conversation by identity, never by title.
    private var conversationID: Int? { session.engine.open.first { $0.value.draft === draft }?.key }
    private var hasContent: Bool {
        !draft.text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty || !pictures.ready.isEmpty || !files.isEmpty
    }
    private var attachmentCount: Int { pictures.entries.count + files.entries.count }
    private var photoRoom: Int { files.photoRoom(photos: pictures.entries.count) }
    private var fileRoom: Int { files.shareRoom(photos: pictures.entries.count) }
    private var live: Bool {
        if let sideChat { return sideChat.available }
        return ConversationMenuRequests.liveNow(in: session, attachedNow: ConversationMenuRequests.parityAttachedNow(macLink))
    }

    /// Why the message cannot go as it is, if it cannot: in words under the field.
    private var holdBack: String? {
        // The engine's own sentence (#924), before Send, so that what was typed stays in the field.
        if let tooLong = TypedTextLimit.refusal(draft.text) { return tooLong }
        // A side chat's question is never kept to go later: out of reach, the field says so and keeps it.
        if let sideChat, !sideChat.available { return sideChat.line }
        if !live, !files.isEmpty { return AppShareSender.waitsForTheMac }
        if !connected { return "Not connected to your Mac. You can write now, and send once it is back." }
        if !live, !pictures.entries.isEmpty { return AppShareSender.waitsForTheMac }
        if status.blindModel != nil, !pictures.entries.isEmpty || files.entries.contains(where: { $0.attachment.isPicture }) {
            return "\(status.blindModel ?? "This model") cannot see pictures. Take them off to send."
        }
        if pictures.entries.contains(where: { if case .failed = $0.content { true } else { false } }) {
            return "A picture could not be prepared for sending. Take it off to send."
        }
        return nil
    }

    private var canSend: Bool {
        hasContent && connected && !pictures.isReading && !readingFiles && !sendingFiles && holdBack == nil
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            if let conversationID, sideChat == nil { ConversationHandoffLinks(conversationID: conversationID) }
            if !files.isEmpty { ConversationFileStrip(files: files.entries) { files.remove($0) } }
            if readingFiles { ProgressView("Reading files…").padding(.horizontal, 16) }
            if !pictures.entries.isEmpty {
                ConversationPictureStrip(pictures: pictures)
            }
            // A chat's messages always wait for its answer, as on the Mac: nothing to steer.
            if status.busy, !status.isChat {
                Picker("When \(status.agentName) reads it", selection: $steer) {
                    Text("Steer").tag(true)
                    Text("Queue").tag(false)
                }
                .pickerStyle(.segmented)
                .padding(.horizontal, 16)
                .accessibilityHint("Steer: read after its current step. Queue: read once it has answered.")
            }
            field
            if let answerNotice {
                Toggle("Tell me when it answers", isOn: answerNotice)
                    .font(.footnote)
                    .padding(.horizontal, 16)
                    .accessibilityHint("For the next message, if answer notifications are on for this project.")
            }
            if let holdBack {
                Text(holdBack)
                    .font(.footnote)
                    .foregroundStyle(.secondary)
                    .padding(.horizontal, 16)
            }
        }
        .fileImporter(isPresented: $choosingFiles, allowedContentTypes: [.data], allowsMultipleSelection: true) { result in
            switch result {
            case .success(let urls): chooseFiles(urls)
            case .failure(let error): fileProblems = [error.localizedDescription]
            }
        }
        .alert("Files", isPresented: Binding(get: { !fileProblems.isEmpty }, set: { if !$0 { fileProblems = [] } })) {
            Button("OK", role: .cancel) { fileProblems = [] }
        } message: {
            Text(fileProblems.joined(separator: "\n\n"))
        }
        .photosPicker(isPresented: $choosingPhotos, selection: $chosen, maxSelectionCount: max(1, photoRoom), matching: .images)
        .onChange(of: chosen) { _, items in
            guard !items.isEmpty else { return }
            chosen = []
            for (index, item) in items.enumerated() {
                Task {
                    guard let data = try? await item.loadTransferable(type: Data.self) else { return }
                    if !files.isEmpty, photoRoom == 0 { fileProblems = [ConversationFileSelection.countRefusal]; return }
                    pictures.add(data, name: "Photo \(index + 1)")
                }
            }
        }
        #if DEBUG
        .task {
            try? await Task.sleep(for: .seconds(1.5))
            if ConversationSample.opensPhotos { choosingPhotos = true }
        }
        .task(id: conversationID) {
            guard conversationID != nil, session.connection == .demo else { return }
            if ConversationParityPicture.attach { picturingAttach = true }
            else { picturingHandoff = ConversationParityPicture.handoff }
        }
        .sheet(item: $picturingHandoff) { picture in
            ConversationHandoffSheet(requests: ConversationMenuRequests(session: session, conversationID: conversationID ?? 0),
                                     finish: { _ in picturingHandoff = nil }, picture: picture)
                .environment(session)
        }
        #endif
        .fullScreenCover(isPresented: $usingCamera) {
            ConversationCameraPicker { image in
                usingCamera = false
                if let image, photoRoom > 0 { pictures.add(image, name: "Photo") }
            }
            .ignoresSafeArea()
        }
    }

    private var field: some View {
        HStack(alignment: .bottom, spacing: 8) {
            attachMenu
            TextField(status.placeholder(steer: steer), text: $draft.text, axis: .vertical)
                .lineLimit(1...6)
                .focused($focused)
                .disabled(sideChat.map { !$0.available || sendingFiles } ?? false)
                .padding(.vertical, 7)
                .accessibilityLabel("Message")
            if status.busy {
                Button(action: stop) {
                    Image(systemName: "stop.circle.fill")
                        .font(.title)
                        .symbolRenderingMode(.palette)
                        .foregroundStyle(.white, .red)
                }
                .buttonStyle(.plain)
                .disabled(sideChat?.available == false)
                .accessibilityLabel("Stop")
                .accessibilityHint(status.isSideChat ? "Stops the side chat’s answer." : "Stops the run and everything it started.")
            }
            if !status.busy || hasContent {
                Button(action: sendDraft) {
                    Image(systemName: "arrow.up.circle.fill")
                        .font(.title)
                        .symbolRenderingMode(.palette)
                        .foregroundStyle(Color(uiColor: ConversationColors.onAccent), Color.pi2Accent)
                        .opacity(canSend ? 1 : 0.35)
                }
                .buttonStyle(.plain)
                .disabled(!canSend)
                .accessibilityLabel(status.busy ? (steer ? "Send to steer" : "Send to the queue") : "Send")
            }
        }
        .dynamicTypeSize(...DynamicTypeSize.accessibility3)
        .padding(.leading, 6)
        .padding(.trailing, 4)
        .padding(.vertical, 3)
        .background(Color(uiColor: .secondarySystemBackground), in: RoundedRectangle(cornerRadius: 22, style: .continuous))
        .overlay(RoundedRectangle(cornerRadius: 22, style: .continuous).strokeBorder(focused ? Color.pi2Accent.opacity(0.6) : Color(uiColor: .separator)))
        .padding(.horizontal, 12)
    }

    private var attachMenu: some View {
        Menu { attachItems } label: {
            Image(systemName: "plus.circle.fill")
                .font(.title)
                .symbolRenderingMode(.hierarchical)
                .foregroundStyle(.secondary)
        }
        .accessibilityLabel("Attach")
        .accessibilityHint("Adds photos from your library or the camera, or a file from Files.")
        .disabled(readingFiles || sendingFiles || sideChat?.available == false)
        #if DEBUG
        .popover(isPresented: $picturingAttach, arrowEdge: .bottom) {
            VStack(alignment: .leading, spacing: 16) { attachItems }
                .padding(18)
                .presentationCompactAdaptation(.popover)
        }
        #endif
    }

    @ViewBuilder private var attachItems: some View {
        Button("Photo Library", systemImage: "photo.on.rectangle") { choosingPhotos = true }
            .disabled(photoRoom == 0)
        let camera = ConversationCamera.availability
        Button {
            usingCamera = true
        } label: {
            if let reason = camera.reason {
                Label { Text("Take Photo"); Text(reason) } icon: { Image(systemName: "camera") }
            } else {
                Label("Take Photo", systemImage: "camera")
            }
        }
        .disabled(camera != .available || photoRoom == 0)
        Button("Choose File", systemImage: "doc") { choosingFiles = true }
            .disabled(fileRoom == 0)
    }

    private func chooseFiles(_ urls: [URL]) {
        readingFiles = true
        Task {
            let selection = await ConversationFileSelection.read(urls, alreadyAttached: attachmentCount)
            let room = fileRoom
            files.append(selection.attachments.prefix(room))
            fileProblems = selection.problems
            if room < selection.attachments.count, !fileProblems.contains(ConversationFileSelection.countRefusal) {
                fileProblems.append(ConversationFileSelection.countRefusal)
            }
            readingFiles = false
        }
    }

    private func sendDraft() {
        if let sideChat { return ask(sideChat) }
        if !files.isEmpty, !live { fileProblems = [AppShareSender.waitsForTheMac]; return }
        guard canSend else { return }
        files.send(ordinary: send, withFiles: sendWithFiles)
    }

    /// A side chat's question, with its files and photos inline: everything goes back in the field unless the Mac took it.
    private func ask(_ sideChat: SideChat) {
        guard canSend else { return }
        let text = draft.text
        let carried = files
        let photos = pictures.takeReady()
        let attachments = carried.entries.map(\.attachment.payload) + photos.map(\.payload)
        let steered = status.busy && steer
        sendingFiles = true
        draft.text = ""
        files = ConversationDraftFiles()
        Task {
            defer { sendingFiles = false }
            guard await sideChat.ask(text, attachments, steered) != nil else { return }
            if !text.isEmpty { draft.text = draft.text.isEmpty ? text : text + "\n\n" + draft.text }
            files = carried
            pictures.restore(photos)
        }
    }

    private func sendWithFiles(_ attachments: [ShareAttachment]) {
        guard let id = conversationID else { return }
        let requests = ConversationMenuRequests(session: session, conversationID: id,
                                               attachedNow: ConversationMenuRequests.parityAttachedNow(macLink))
        let notify = answerNotice?.wrappedValue == true
        guard !notify || ConversationRequests.answerNoticeAvailable(id, in: session) else {
            fileProblems = [ConversationRequests.answerNoticeUnavailable]
            return
        }
        let text = draft.text
        let carried = files
        let photos = pictures.takeReady()
        let message = ConversationFileMessage(id: id, text: text, files: attachments, photos: photos,
                                              steer: status.busy && !status.isChat && steer, tellWhenAnswered: notify)
        sendingFiles = true
        draft.text = ""
        files = ConversationDraftFiles()
        answerNotice?.wrappedValue = false
        Task {
            defer { sendingFiles = false }
            switch await message.deliver(on: requests) {
            case .sent: break
            case .refused(let why):
                if !text.isEmpty { draft.text = draft.text.isEmpty ? text : text + "\n\n" + draft.text }
                files = carried
                pictures.restore(photos)
                fileProblems = [why]
            case .unconfirmed(let why): fileProblems = [why]
            }
        }
    }
}

/// The pictures waiting to go with the next message, each with a way to take it off.
struct ConversationPictureStrip: View {
    let pictures: ConversationPictures

    var body: some View {
        ScrollView(.horizontal, showsIndicators: false) {
            HStack(spacing: 8) {
                ForEach(pictures.entries) { entry in
                    ZStack(alignment: .topTrailing) {
                        thumbnail(entry)
                            .frame(width: 64, height: 64)
                            .clipShape(RoundedRectangle(cornerRadius: 10, style: .continuous))
                        Button {
                            pictures.remove(entry.id)
                        } label: {
                            Image(systemName: "xmark.circle.fill")
                                .symbolRenderingMode(.palette)
                                .foregroundStyle(.white, .black.opacity(0.6))
                                .frame(width: 30, height: 30)
                                .contentShape(.rect)
                        }
                        .buttonStyle(.plain)
                        .offset(x: 8, y: -8)
                        .accessibilityLabel("Take off \(entry.name)")
                    }
                    .accessibilityElement(children: .contain)
                    .accessibilityLabel(label(entry))
                }
            }
            .padding(.horizontal, 16)
            .padding(.top, 8)
        }
    }

    @ViewBuilder
    private func thumbnail(_ entry: ConversationPictures.Entry) -> some View {
        switch entry.content {
        case .reading:
            ProgressView()
                .frame(maxWidth: .infinity, maxHeight: .infinity)
                .background(.fill.tertiary)
        case .ready(let picture):
            if let image = UIImage(data: picture.thumbnail) {
                Image(uiImage: image).resizable().scaledToFill()
            } else {
                Color.secondary.opacity(0.2)
            }
        case .failed:
            Image(systemName: "exclamationmark.triangle.fill")
                .foregroundStyle(.red)
                .frame(maxWidth: .infinity, maxHeight: .infinity)
                .background(.fill.tertiary)
        }
    }

    private func label(_ entry: ConversationPictures.Entry) -> String {
        switch entry.content {
        case .reading: "\(entry.name), being prepared"
        case .ready: entry.name
        case .failed(let why): "\(entry.name): \(why)"
        }
    }
}
