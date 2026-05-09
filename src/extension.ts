import * as fs from "fs";
import * as path from "path";
import * as vscode from "vscode";
import { getChildren, getParents } from "./component-graph";
import { showComponentGraph } from "./quickpick";
import { ComponentGraphProvider, ComponentNode, ViewMode } from "./tree-provider";
import { cache } from "./graph-cache";
import { parentIndex } from "./parent-index";
import { findReactProjects, isInsideProject } from "./project-detector";
import { findNearestTsConfig } from "./tsconfig-resolver";
import { logError, logInfo, showOutput, disposeLogger } from "./logger";
import { showProgress, hideProgress, disposeStatusBar } from "./status-bar";

const SUPPORTED_EXT = new Set([".tsx", ".jsx", ".ts", ".js"]);

function isSupported(filePath: string): boolean {
  return SUPPORTED_EXT.has(filePath.slice(filePath.lastIndexOf(".")));
}

function initCache(config: vscode.WorkspaceConfiguration): void {
  // Apply LRU cap regardless of mode — bounds in-memory size on big workspaces.
  cache.setMaxEntries(config.get<number>("cacheMaxEntries", 5000));

  const mode = config.get<string>("cacheMode", "memory");
  if (mode !== "custom") return;

  const cachePath = config.get<string>("cachePath", "E:\\roseline-cache");
  const maxAgeDays = config.get<number>("cacheMaxAgeDays", 7);

  try {
    cache.load(cachePath);
    if (cache.isStale(maxAgeDays)) {
      cache.clear();
      vscode.window.setStatusBarMessage("Roseline: cache expired — rebuilding", 3000);
    }
  } catch (err) {
    logError("initCache", err);
  }
}

/**
 * Pre-index the project containing `filePath` in the background — yielding to the
 * UI between batches so we don't spin the CPU and heat up the user's machine.
 *
 * For each component file we call `getChildren`, which side-effects:
 *   - populates the forward children cache,
 *   - populates the reverse parent index,
 *   - parses re-exports for barrel resolution.
 *
 * Once every file is touched, `parentIndex.markScopeIndexed(scopeRoot)` flips the
 * fast-path so subsequent `getParents` calls are O(1) lookups.
 */
async function backgroundPreIndex(scopeRoot: string): Promise<void> {
  if (parentIndex.isScopeIndexed(scopeRoot)) return;

  const pattern = new vscode.RelativePattern(scopeRoot, "**/*.{tsx,jsx,ts,js}");
  const uris = await vscode.workspace.findFiles(pattern, "**/node_modules/**");
  if (uris.length === 0) {
    parentIndex.markScopeIndexed(scopeRoot);
    return;
  }

  const total = uris.length;
  const BATCH = 40;
  let done = 0;

  showProgress(`indexing 0/${total} files…`);
  for (let i = 0; i < uris.length; i += BATCH) {
    const slice = uris.slice(i, i + BATCH);
    for (const u of slice) {
      try {
        getChildren(u.fsPath);
      } catch (err) {
        logError(`preIndex(${u.fsPath})`, err);
      }
      done++;
    }
    showProgress(`indexing ${done}/${total} files`);
    // Yield to the UI thread so editor stays responsive and CPU stays cool.
    await new Promise((r) => setImmediate(r));
  }

  parentIndex.markScopeIndexed(scopeRoot);
  hideProgress();
  logInfo(`Pre-indexed scope ${scopeRoot} (${total} files, parentIndex size: ${JSON.stringify(parentIndex.size())})`);
}

function setTreeModeContext(mode: ViewMode) {
  vscode.commands.executeCommand("setContext", "roseline.treeMode", mode);
}

export function activate(context: vscode.ExtensionContext) {
  logInfo("Roseline activated");
  const config = vscode.workspace.getConfiguration("roseline");
  initCache(config);

  const treeProvider = new ComponentGraphProvider();
  setTreeModeContext("active");

  const treeView = vscode.window.createTreeView("roseline.componentGraph", {
    treeDataProvider: treeProvider,
    showCollapseAll: true,
  });

  function applyTreeViewTitle(mode: ViewMode) {
    treeView.title = mode === "project" ? "Project Tree" : "Component Graph";
  }
  applyTreeViewTitle("active");

  async function syncTree(filePath: string) {
    const scope = vscode.workspace
      .getConfiguration("roseline")
      .get<"project" | "workspace">("searchScope", "project");

    try {
      const [children, parents] = await Promise.all([
        Promise.resolve(getChildren(filePath)),
        getParents(filePath, scope),
      ]);
      treeProvider.refresh(parents, children);
    } catch (err) {
      logError(`syncTree(${filePath})`, err);
    }
  }

  // Auto re-sync on file switch (300ms debounce) — relevant in both modes:
  //   - active-file mode → re-fetch parents/children for the new file
  //   - project-tree mode → narrow visible projects when `projectScope` is auto/active
  let debounce: ReturnType<typeof setTimeout> | undefined;
  const onEditorChange = vscode.window.onDidChangeActiveTextEditor((editor) => {
    const fp = editor?.document.uri.fsPath;
    treeProvider.setActiveFile(fp && isSupported(fp) ? fp : undefined);

    if (treeProvider.getMode() !== "active") return;
    if (debounce) clearTimeout(debounce);
    if (!editor || !isSupported(editor.document.uri.fsPath)) {
      treeProvider.clear();
      return;
    }
    debounce = setTimeout(() => syncTree(editor.document.uri.fsPath), 300);
  });

  // Sync on activate if a supported file is already open + kick off pre-index in BG
  const active = vscode.window.activeTextEditor;
  if (active && isSupported(active.document.uri.fsPath)) {
    treeProvider.setActiveFile(active.document.uri.fsPath);
    syncTree(active.document.uri.fsPath);
    // Pre-index the active file's project so subsequent tab switches are instant
    const scope = findNearestTsConfig(active.document.uri.fsPath).configDir;
    backgroundPreIndex(scope).catch((err) => logError("backgroundPreIndex", err));
  }

  // Re-pre-index when active file moves to a different project boundary
  const onActiveProjectChange = vscode.window.onDidChangeActiveTextEditor((editor) => {
    const fp = editor?.document.uri.fsPath;
    if (!fp || !isSupported(fp)) return;
    const scope = findNearestTsConfig(fp).configDir;
    if (!parentIndex.isScopeIndexed(scope)) {
      backgroundPreIndex(scope).catch((err) => logError("backgroundPreIndex", err));
    }
  });

  // React to user changing settings at runtime
  const onConfigChange = vscode.workspace.onDidChangeConfiguration((e) => {
    if (e.affectsConfiguration("roseline.projectScope")) {
      treeProvider.notifyContentChange();
    }
    if (e.affectsConfiguration("roseline.cacheMaxEntries")) {
      const n = vscode.workspace
        .getConfiguration("roseline")
        .get<number>("cacheMaxEntries", 5000);
      cache.setMaxEntries(n);
      logInfo(`cache.maxEntries changed to ${n}`);
    }
  });

  // FileSystemWatcher — invalidate cache + refresh tree if active file affected
  let watcherDebounce: ReturnType<typeof setTimeout> | undefined;
  const watcher = vscode.workspace.createFileSystemWatcher("**/*.{tsx,jsx,ts,js}");

  function onFsEvent(uri: vscode.Uri) {
    const fp = uri.fsPath;
    cache.invalidate(fp);
    // Mark the affected scope as needing re-validation so getParents stays correct.
    const scope = findNearestTsConfig(fp).configDir;
    parentIndex.invalidateScope(scope);

    if (treeProvider.getMode() === "project") {
      // Project boundaries don't change on regular file edits — just nudge the tree
      // so expanded subtrees re-fetch children via the (now invalidated) cache.
      if (watcherDebounce) clearTimeout(watcherDebounce);
      watcherDebounce = setTimeout(() => treeProvider.notifyContentChange(), 200);
      return;
    }

    // Active mode: refresh tree if change concerns the active file
    const activeFp = vscode.window.activeTextEditor?.document.uri.fsPath;
    if (activeFp && isSupported(activeFp)) {
      if (watcherDebounce) clearTimeout(watcherDebounce);
      watcherDebounce = setTimeout(() => syncTree(activeFp), 200);
    }
  }

  // tsconfig/jsconfig changes can shift project boundaries — invalidate project list
  const configWatcher = vscode.workspace.createFileSystemWatcher(
    "**/{tsconfig.json,jsconfig.json}"
  );
  configWatcher.onDidCreate(() => treeProvider.invalidateProjects());
  configWatcher.onDidDelete(() => treeProvider.invalidateProjects());

  watcher.onDidChange(onFsEvent);
  watcher.onDidCreate(onFsEvent);
  watcher.onDidDelete(onFsEvent);

  // Refresh project list when workspace folders are added/removed
  const onFoldersChange = vscode.workspace.onDidChangeWorkspaceFolders(() => {
    treeProvider.invalidateProjects();
    if (treeProvider.getMode() === "project") {
      treeProvider.refreshProjects();
    }
  });

  // ── Mode toggle commands ──────────────────────────────────────────────
  const showProjectTree = vscode.commands.registerCommand("roseline.showProjectTree", () => {
    treeProvider.setMode("project");
    setTreeModeContext("project");
    applyTreeViewTitle("project");
  });
  const showActiveFile = vscode.commands.registerCommand("roseline.showActiveFile", () => {
    treeProvider.setMode("active");
    setTreeModeContext("active");
    applyTreeViewTitle("active");
    // Re-sync to current editor on switching back
    const ed = vscode.window.activeTextEditor;
    if (ed && isSupported(ed.document.uri.fsPath)) {
      syncTree(ed.document.uri.fsPath);
    }
  });
  const refreshProjectTree = vscode.commands.registerCommand(
    "roseline.refreshProjectTree",
    () => treeProvider.refreshProjects()
  );

  /**
   * True recursive Expand All — BFS through every node that has children, calling reveal()
   * on each. Cycle markers stop the descent (they have collapsibleState = None).
   * Bounded by `MAX_VISIT` to keep huge graphs from hanging the UI.
   */
  const expandAll = vscode.commands.registerCommand("roseline.expandAll", async () => {
    const MAX_VISIT = 5000;
    const queue: ComponentNode[] = [...treeProvider.getRoots()];
    let visited = 0;

    while (queue.length > 0 && visited < MAX_VISIT) {
      const node = queue.shift()!;
      visited++;
      if (node.collapsibleState === vscode.TreeItemCollapsibleState.None) continue;
      try {
        await treeView.reveal(node, { expand: 1, select: false, focus: false });
      } catch (err) {
        logError("expandAll.reveal", err);
        continue;
      }
      // Now safe to fetch children for the next level
      const next = treeProvider.getChildren(node);
      queue.push(...next);
    }

    if (visited >= MAX_VISIT) {
      vscode.window.showInformationMessage(
        `Roseline: Expand All stopped at ${MAX_VISIT} nodes — tree is unusually large.`
      );
    }
  });

  // Clear cache command
  const clearCache = vscode.commands.registerCommand("roseline.clearCache", () => {
    cache.clear();
    treeProvider.clear();
    treeProvider.invalidateProjects();
    vscode.window.showInformationMessage("Roseline: cache cleared");
  });

  /**
   * Show Component Graph QuickPick. Accepts an optional URI from context-menu invocations
   * so right-clicking a `.jsx/.tsx/.ts/.js` file in Explorer or editor works without first
   * focusing it as the active editor.
   */
  const showGraph = vscode.commands.registerCommand(
    "roseline.showGraph",
    async (uri?: vscode.Uri) => {
      let filePath: string | undefined;
      if (uri) {
        try {
          const doc = await vscode.workspace.openTextDocument(uri);
          await vscode.window.showTextDocument(doc, { preview: false });
        } catch (err) {
          logError("showGraph.openDocument", err);
        }
        filePath = uri.fsPath;
      } else {
        filePath = vscode.window.activeTextEditor?.document.uri.fsPath;
      }
      if (!filePath) return;
      if (!isSupported(filePath)) {
        vscode.window.showInformationMessage(
          "Roseline: not a JSX/TSX/JS/TS file."
        );
        return;
      }

      const scope = vscode.workspace
        .getConfiguration("roseline")
        .get<"project" | "workspace">("searchScope", "project");

      await vscode.window.withProgress(
        {
          location: vscode.ProgressLocation.Window,
          title: "Roseline: scanning...",
          cancellable: false,
        },
        async () => {
          try {
            const [children, parents] = await Promise.all([
              Promise.resolve(getChildren(filePath!)),
              getParents(filePath!, scope),
            ]);
            await showComponentGraph(parents, children);
          } catch (err) {
            logError("showGraph", err);
            vscode.window.showErrorMessage(
              "Roseline: failed to scan — see Output → Roseline for details."
            );
          }
        }
      );
    }
  );

  // ── Tree-item context-menu commands (right-click on a node) ─────────
  const revealInExplorer = vscode.commands.registerCommand(
    "roseline.revealInExplorer",
    async (node?: ComponentNode) => {
      const fp = node?.filePath;
      if (!fp) return;
      try {
        await vscode.commands.executeCommand("revealInExplorer", vscode.Uri.file(fp));
      } catch (err) {
        logError("revealInExplorer", err);
      }
    }
  );

  const copyPath = vscode.commands.registerCommand(
    "roseline.copyPath",
    async (node?: ComponentNode) => {
      const fp = node?.filePath;
      if (!fp) return;
      await vscode.env.clipboard.writeText(fp);
      vscode.window.setStatusBarMessage(`Roseline: copied ${fp}`, 2000);
    }
  );

  const findReferences = vscode.commands.registerCommand(
    "roseline.findReferences",
    async (node?: ComponentNode) => {
      const fp = node?.filePath;
      if (!fp) return;
      const componentName =
        typeof node?.label === "string" ? node.label : node?.label?.label ?? "";

      try {
        const doc = await vscode.workspace.openTextDocument(vscode.Uri.file(fp));
        const editor = await vscode.window.showTextDocument(doc, { preview: false });

        // Position the cursor on the component's declaration so the language server
        // resolves the right symbol. Without this, references can hit whatever was
        // under the previous cursor position (often an import or blank line),
        // making the command behave inconsistently.
        if (componentName) {
          const text = doc.getText();
          const patterns: RegExp[] = [
            new RegExp(`\\bfunction\\s+(${componentName})\\b`),
            new RegExp(`\\bclass\\s+(${componentName})\\b`),
            new RegExp(`\\b(?:const|let|var)\\s+(${componentName})\\b`),
            new RegExp(`\\bexport\\s+default\\s+(?:function|class)\\s+(${componentName})\\b`),
          ];
          for (const re of patterns) {
            const m = text.match(re);
            if (!m || m.index === undefined) continue;
            const nameStart = m.index + m[0].indexOf(componentName);
            const start = doc.positionAt(nameStart);
            const end = start.translate(0, componentName.length);
            editor.selection = new vscode.Selection(start, end);
            editor.revealRange(new vscode.Range(start, end), vscode.TextEditorRevealType.InCenterIfOutsideViewport);
            break;
          }
        }

        // Try the dedicated References View first (richer panel), fall back to the
        // built-in peek widget if the extension isn't installed/registered.
        try {
          await vscode.commands.executeCommand("references-view.findReferences");
        } catch {
          await vscode.commands.executeCommand("editor.action.referenceSearch.trigger");
        }
      } catch (err) {
        logError("findReferences", err);
        vscode.window.showErrorMessage(
          "Roseline: failed to find references — see Output → Roseline."
        );
      }
    }
  );

  const showOutputCmd = vscode.commands.registerCommand("roseline.showOutput", () =>
    showOutput()
  );

  /**
   * Diagnostic dump — answers "what does Roseline see in this workspace?".
   * Use when something looks wrong: auto-shows the Output channel and writes a
   * full snapshot of workspace folders, every config/package.json found,
   * which ones promote to a React project, and the active file's view.
   */
  const diagnose = vscode.commands.registerCommand("roseline.diagnose", async () => {
    showOutput();
    logInfo("─── DIAGNOSE START ───────────────────────────────────────");

    const folders = vscode.workspace.workspaceFolders ?? [];
    logInfo(`Workspace folders (${folders.length}):`);
    for (const f of folders) logInfo(`  • ${f.name} → ${f.uri.fsPath}`);

    const tsUris  = await vscode.workspace.findFiles("**/tsconfig.json",  "**/node_modules/**");
    const jsUris  = await vscode.workspace.findFiles("**/jsconfig.json",  "**/node_modules/**");
    const pkgUris = await vscode.workspace.findFiles("**/package.json",   "**/node_modules/**");

    logInfo(`\ntsconfig.json  (${tsUris.length}):`);
    for (const u of tsUris) logInfo(`  • ${u.fsPath}`);
    logInfo(`jsconfig.json  (${jsUris.length}):`);
    for (const u of jsUris) logInfo(`  • ${u.fsPath}`);
    logInfo(`package.json   (${pkgUris.length}):`);
    for (const u of pkgUris) {
      let hasReact = false;
      try {
        const raw = JSON.parse(fs.readFileSync(u.fsPath, "utf-8"));
        const buckets = [raw.dependencies, raw.devDependencies, raw.peerDependencies];
        hasReact = buckets.some((b) => b && typeof b === "object" && "react" in b);
      } catch { /* ignore */ }
      logInfo(`  • ${u.fsPath}  ${hasReact ? "[has react ✓]" : ""}`);
    }

    // Run the actual detection so user sees the FINAL list Roseline acts on
    const projects = await findReactProjects();
    logInfo(`\nDetected projects (${projects.length}):`);
    for (const p of projects) {
      logInfo(`  • ${p.name}`);
      logInfo(`      rootDir   : ${p.rootDir}`);
      logInfo(`      entryFiles: ${p.entryFiles.length === 0 ? "(none — will fall back to orphans)" : ""}`);
      for (const e of p.entryFiles) logInfo(`        - ${e}`);
    }

    const activeFp = vscode.window.activeTextEditor?.document.uri.fsPath;
    logInfo(`\nActive editor: ${activeFp ?? "(none)"}`);
    if (activeFp && isSupported(activeFp)) {
      try {
        const children = getChildren(activeFp);
        logInfo(`  children (${children.length}):`);
        for (const c of children) logInfo(`    - ${c.name} → ${c.filePath}`);
      } catch (err) {
        logError("diagnose.getChildren", err);
      }
    }

    // Cache & index stats — shows whether LRU eviction is active and how full
    // the reverse parent index is. Useful for verifying T53 (LRU) and T56/T57
    // (perf claims) without needing a profiler.
    const settings = vscode.workspace.getConfiguration("roseline");
    const maxEntries = settings.get<number>("cacheMaxEntries", 5000);
    const idx = parentIndex.size();
    logInfo(`\nCache & index:`);
    logInfo(`  cache.children          : ${cache.size()} entries (cap: ${maxEntries === 0 ? "unbounded" : maxEntries})`);
    logInfo(`  cache.lru.evicted       : ${cache.lastEvictionCount} (cumulative LRU evictions)`);
    logInfo(`  parentIndex.byChild     : ${idx.children} unique children referenced`);
    logInfo(`  parentIndex.byParent    : ${idx.parents} parent files indexed`);
    logInfo(`  parentIndex.indexedScopes: ${idx.scopes} scopes fully indexed`);

    logInfo("─── DIAGNOSE END ─────────────────────────────────────────\n");
  });

  // Save cache to disk on deactivate (custom mode)
  context.subscriptions.push({
    dispose: () => {
      try {
        cache.save();
      } catch (err) {
        logError("cache.save (dispose)", err);
      }
      disposeLogger();
      disposeStatusBar();
    },
  });

  context.subscriptions.push(
    showGraph,
    clearCache,
    showProjectTree,
    showActiveFile,
    refreshProjectTree,
    expandAll,
    revealInExplorer,
    copyPath,
    findReferences,
    showOutputCmd,
    diagnose,
    onEditorChange,
    onActiveProjectChange,
    onFoldersChange,
    onConfigChange,
    watcher,
    configWatcher,
    treeView
  );
}

export function deactivate() {}
