import BroskiCore
import SwiftUI
import UIKit

/// One folder: the repository it is in and the Mac's terminals running in it, then its entries a
/// page at a time, search by name under it, and a terminal opened here. Loading, a problem, the entries and
/// the matches all show in one list under a search field that stays put: swapping the scroll view
/// beneath a search field is what makes it show, then fold away.
struct FolderScreen: View {
    let machineId: String
    @State private var model: FolderModel
    @State private var repository: RepositoryModel
    let terminals: MachineTerminals
    @State private var closing: MuxTerminal?
    @State private var query = ""
    @Environment(\.workspaceReachable) private var reachable
    @Environment(AppModel.self) private var app

    init(machineId: String, path: String, requests: WorkspaceRequests, terminals: MachineTerminals) {
        self.machineId = machineId
        self.terminals = terminals
        _model = State(initialValue: FolderModel(path: path, requests: requests))
        _repository = State(initialValue: RepositoryModel(cwd: path, requests: requests))
    }

    var body: some View {
        content
            .navigationTitle(model.path.lastPathComponent)
            .navigationBarTitleDisplayMode(.inline)
            .searchable(
                text: $query, placement: .navigationBarDrawer(displayMode: .always),
                prompt: "Search names in \(model.path.lastPathComponent)")
            .toolbar { toolbar }
            .task(id: reachable) {
                guard reachable, model.phase != .loaded else { return }
                async let listed: Void = model.load()
                async let checked: Void = repository.check()
                _ = await (listed, checked)
            }
            .task { await terminals.hold(previews: false) }
            .terminalClosing(terminals, confirming: $closing)
            .task(id: query) {
                guard reachable else { return }
                try? await Task.sleep(for: .milliseconds(250))
                guard !Task.isCancelled else { return }
                await model.search(query)
            }
            .onChange(of: model.showsHidden) {
                Task { await model.load() }
            }
    }

    private var content: some View {
        List {
            if model.phase == .loaded {
                if let matches, !query.isEmpty {
                    SearchResults(machineId: machineId, model: model, matches: matches)
                } else {
                    entries
                }
            }
        }
        .listStyle(.insetGrouped)
        .overlay { placeholder }
        .pullToRefresh {
            async let listed: Void = model.load()
            async let checked: Void = repository.check()
            _ = await (listed, checked)
        }
    }

    private var matches: [FileMatch]? { model.matches }

    @ViewBuilder
    private var placeholder: some View {
        switch model.phase {
        case .loading:
            LoadingOrb(side: 64)
        case .failed(let problem):
            ProblemView(problem: problem) { await model.load() }
        case .loaded:
            if let matches, !query.isEmpty {
                if matches.isEmpty { ContentUnavailableView.search }
            } else if model.entries.isEmpty, isBare {
                ContentUnavailableView("Empty folder", systemImage: "folder")
            }
        }
    }

    @ViewBuilder
    private var entries: some View {
        if let status = repository.status {
            Section {
                NavigationLink(value: Route.workspace(machineId: machineId, place: .git(cwd: model.path))) {
                    RepositoryRow(status: status)
                }
            }
        }
        FolderTerminalsSection(machineId: machineId, terminals: terminals, listed: folderTerminals, closing: $closing)
        Section {
            if model.entries.isEmpty, !model.hasMore, !isBare {
                Text("Nothing in this folder")
                    .foregroundStyle(.secondary)
            }
            ForEach(model.entries, id: \.name) { entry in
                EntryLink(machineId: machineId, entry: entry, path: model.childPath(entry))
            }
            if let problem = model.pageProblem {
                Banner(problem: problem)
                Button("Load More") { Task { await model.loadMore() } }
            } else if model.hasMore {
                LoadingOrb()
                    .frame(maxWidth: .infinity)
                    .task { await model.loadMore() }
            }
        }
    }

    /// Nothing above the entries either, so an empty folder can say so over the whole screen.
    private var isBare: Bool { repository.status == nil && folderTerminals.isEmpty }

    /// The terminals running here or below, by the folder as written and with its links resolved.
    private var folderTerminals: [MuxTerminal] {
        terminals.snapshot?.terminals(within: [model.path, model.canonicalPath].compactMap(\.self)) ?? []
    }

    @ToolbarContentBuilder
    private var toolbar: some ToolbarContent {
        ToolbarItem(placement: .primaryAction) {
            Menu {
                if let machine = app.machine(id: machineId) {
                    let terminal = WorkspacePlace.newMuxTerminal(cwd: model.path, provider: nil)
                    NavigationLink(value: Route.workspace(machineId: machineId, place: terminal)) {
                        Label("Open Terminal Here", systemImage: "apple.terminal")
                    }
                    .disabled(!terminal.isReachable(on: machine))
                }
                Toggle("Show Hidden Files", systemImage: "eye", isOn: $model.showsHidden)
                Button("Copy Path", systemImage: "doc.on.doc") {
                    UIPasteboard.general.string = model.path
                }
            } label: {
                Label("More", systemImage: "ellipsis")
            }
        }
    }
}

private struct SearchResults: View {
    let machineId: String
    let model: FolderModel
    let matches: [FileMatch]

    var body: some View {
        Section {
            if let problem = model.searchProblem {
                Banner(problem: problem)
            }
            ForEach(matches, id: \.path) { match in
                let entry = FileEntry(name: match.path, kind: match.kind, size: nil, modifiedAt: nil)
                EntryLink(machineId: machineId, entry: entry, path: model.matchPath(match))
            }
        }
    }
}
