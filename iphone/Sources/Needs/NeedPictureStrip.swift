import PiModels
import SwiftUI

/// The same small pictures under Needs you and on an answer card over a conversation.
struct NeedPictureStrip: View {
    let needID: String
    let presentation: NeedItem.Presentation
    let opened: Bool
    let sample: Bool

    @Environment(AppSession.self) private var session
    @State private var pictures = NeedPictures()
    @State private var appeared = false
    @State private var stripVisible = false
    @State private var thumbnails: Set<Int> = []
    @State private var fullScreen = false
    @State private var selection = 0
    #if DEBUG
    @State private var closeForPicture = false
    #endif

    private var reachable: Bool {
        PresentedReach.macReachable(session.connection, engineConnected: session.engine.status == .connected)
    }

    private var requests: NeedPictures.Requests {
        let session = session
        #if DEBUG
        if sample { return NeedsSamples.pictureRequests(session) }
        #endif
        return .init(reachable: {
            PresentedReach.macReachable(session.connection, engineConnected: session.engine.status == .connected)
        }, list: { conversation in
            try await ConversationRequests(engine: session.engine, conversationID: conversation).presentedList()
        }, picture: { conversation, ref in
            await ConversationRequests(engine: session.engine, conversationID: conversation).presentedPicture(ref)
        })
    }

    var body: some View {
        Group {
            if !reachable || pictures.state == .unavailable {
                Text("Pictures come when your Mac can be reached")
                    .font(.footnote)
                    .foregroundStyle(.secondary)
            } else if pictures.state == .loading {
                ProgressView().controlSize(.small)
                    .accessibilityLabel("Loading pictures")
            } else {
                ScrollView(.horizontal) {
                    HStack(alignment: .top, spacing: 8) {
                        ForEach(pictures.rows) { row in
                            thumbnail(row.item, at: row.index)
                                .onScrollVisibilityChange(threshold: 0.01) { visible in
                                    if visible { thumbnails.insert(row.index) } else { thumbnails.remove(row.index) }
                                    seePictures()
                                }
                        }
                    }
                    .padding(.vertical, 2)
                }
                .scrollIndicators(.hidden)
            }
        }
        // The thumbnail itself knows the horizontal viewport. Also check the card's enclosing vertical scroll view.
        .onScrollVisibilityChange(threshold: 0.01) { visible in
            stripVisible = visible
            seePictures()
        }
        .onAppear {
            appeared = true
            if !fullScreen { read() }
        }
        .onDisappear {
            appeared = false
            if !fullScreen { pictures.stop() }
        }
        .onChange(of: reachable) {
            if reachable, appeared { read() } else { pictures.stop(); fullScreen = false }
        }
        .onChange(of: presentation) {
            fullScreen = false
            if appeared { read() } else { pictures.stop() }
        }
        // Another card's pictures, a reload or the demo's new chat can make the list shorter while a row or the
        // pager still stands: keep neither of them pointing past the end (#1417).
        .onChange(of: pictures.items.count) {
            if !pictures.items.indices.contains(selection) {
                selection = max(0, pictures.items.count - 1)
            }
            thumbnails.formIntersection(pictures.items.indices)
            seePictures()
        }
        .onChange(of: selection) { seePictures() }
        .fullScreenCover(isPresented: $fullScreen, onDismiss: {
            if appeared { seePictures() } else { pictures.stop() }
            #if DEBUG
            closeForPicture = false
            #endif
        }) {
            NeedPictureCover(pictures: pictures, selection: $selection, close: close)
                #if DEBUG
                .task {
                    guard closeForPicture else { return }
                    do { try await Task.sleep(for: .seconds(2)) } catch { return }
                    close()
                }
                #endif
        }
        #if DEBUG
        .onChange(of: pictures.state) {
            guard pictures.state == .ready, let action = NeedsSamples.pictureAction(for: needID, opened: opened),
                  pictures.item(at: action.index) != nil else { return }
            NeedsSamples.pictureOpened = true
            closeForPicture = action.closes
            open(action.index)
        }
        #endif
    }

    private func read() {
        thumbnails = []
        pictures.show(presentation, requests: requests)
    }

    private func seePictures() {
        // A swipe is an explicit look at that item. The selected page shows its thumbnail placeholder until it
        // comes; the pager's preloaded neighbors do not request anything.
        pictures.seeing(fullScreen ? [selection] : (appeared && stripVisible ? thumbnails : []))
    }

    private func open(_ index: Int) {
        selection = index
        fullScreen = true
        seePictures()
    }

    private func close() { fullScreen = false }

    private func thumbnail(_ item: PresentedItem, at index: Int) -> some View {
        Button { open(index) } label: {
            VStack(alignment: .leading, spacing: 4) {
                NeedPictureDrawing(item: item, picture: pictures.pictures[index], small: true)
                    .frame(width: 100, height: 68)
                    .background(.fill.tertiary)
                    .clipShape(.rect(cornerRadius: 8))
                HStack(spacing: 4) {
                    Text(verbatim: item.label).font(.caption.weight(.semibold))
                    if item.kind == .page {
                        Spacer(minLength: 0)
                        Text("Page").font(.caption2).foregroundStyle(.secondary)
                    }
                }
                .padding(.horizontal, 2)
            }
            .frame(width: 100)
            .foregroundStyle(.primary)
        }
        .buttonStyle(.plain)
        .accessibilityLabel(Text(verbatim: [item.label, item.caption].compactMap { $0 }.joined(separator: ", ")))
        .accessibilityHint(Text(verbatim: NeedPictureDrawing.notice(item, picture: pictures.pictures[index]) ?? "Opens full screen"))
    }
}

private struct NeedPictureDrawing: View {
    static let refused = "This picture can't be shown here. Look at it on your Mac."
    let item: PresentedItem
    let picture: NeedPictures.Picture?
    var large: CGImage? = nil
    var small = false

    static func notice(_ item: PresentedItem, picture: NeedPictures.Picture?) -> String? {
        if item.kind == .picture, item.mimeType.lowercased() == "image/svg+xml" { return "SVG: look at it on your Mac" }
        if !PresentedForPhone.isSent(item) { return refused }
        if case .refused = picture { return refused }
        return nil
    }

    var body: some View {
        if let notice = Self.notice(item, picture: picture) {
            Text(verbatim: notice)
                .font(small ? .caption2 : .callout)
                .multilineTextAlignment(.center)
                .foregroundStyle(.secondary)
                .minimumScaleFactor(small ? 0.7 : 1)
                .padding(small ? 4 : 12)
        } else if case .drawn(let drawing) = picture {
            Image(decorative: large ?? drawing.thumbnail, scale: 1)
                .resizable()
                .scaledToFit()
        } else {
            ProgressView().controlSize(.small)
                .accessibilityLabel("Loading picture")
        }
    }
}

private struct NeedPictureCover: View {
    let pictures: NeedPictures
    @Binding var selection: Int
    let close: () -> Void
    @State private var drawing: Result?

    private struct Target: Equatable {
        let index: Int
        let ready: Bool
    }

    private struct Result {
        let index: Int
        let image: CGImage?
    }

    var body: some View {
        let target = Target(index: selection, ready: pictures.pictures[selection] != nil)
        VStack(spacing: 0) {
            HStack {
                if let item = pictures.item(at: selection) {
                    Text(verbatim: "\(item.label) · \(selection + 1) of \(pictures.items.count)")
                        .font(.headline)
                        .accessibilityAddTraits(.isHeader)
                }
                Spacer(minLength: 8)
                Button("Close", action: close).buttonStyle(.bordered)
            }
            .padding()
            TabView(selection: $selection) {
                ForEach(pictures.rows) { row in
                    page(row.item, at: row.index)
                        .tag(row.index)
                }
            }
            .tabViewStyle(.page(indexDisplayMode: .never))
        }
        .foregroundStyle(.white)
        .tint(.white)
        .background(Color.black.ignoresSafeArea())
        .environment(\.colorScheme, .dark)
        .task(id: target) {
            guard !Task.isCancelled else { return }
            drawing = nil
            if case .drawn(let picture) = pictures.pictures[target.index] {
                let image = await NeedPictureDecoder.shared.fullScreen(picture)
                guard !Task.isCancelled, selection == target.index else { return }
                drawing = Result(index: target.index, image: image)
            }
        }
    }

    private func page(_ item: PresentedItem, at index: Int) -> some View {
        let result = drawing?.index == index ? drawing : nil
        let picture: NeedPictures.Picture? = result != nil && result?.image == nil ? .refused : pictures.pictures[index]
        return VStack(spacing: 12) {
            NeedPictureDrawing(item: item, picture: picture, large: result?.image)
                .frame(maxWidth: .infinity, maxHeight: .infinity)
            if item.kind == .page || item.caption?.isEmpty == false {
                ViewThatFits(in: .vertical) {
                    caption(item).fixedSize(horizontal: false, vertical: true)
                    ScrollView { caption(item) }
                }
                .frame(maxHeight: 140)
            }
        }
        .padding(.horizontal, 16)
        .padding(.bottom, 16)
    }

    private func caption(_ item: PresentedItem) -> some View {
        VStack(spacing: 4) {
            if item.kind == .page {
                Text("Page").font(.caption.weight(.medium)).foregroundStyle(.secondary)
            }
            if let caption = item.caption, !caption.isEmpty {
                Text(verbatim: caption).font(.callout)
            }
        }
        .multilineTextAlignment(.center)
        .frame(maxWidth: .infinity)
    }
}
