import * as path from "path";
import * as vscode from "vscode";
import { ComponentRef, getChildren } from "./component-graph";
import { ReactProject, findReactProjects, isInsideProject } from "./project-detector";

/** When the workspace has more than this many React projects, "auto" scope narrows to the active one. */
const AUTO_SCOPE_THRESHOLD = 5;

type ProjectScope = "auto" | "all" | "active";

type NodeKind =
  | "section"
  | "component"
  | "project"
  | "empty"
  | "cycle"
  | "loading";

export type ViewMode = "active" | "project";

export class ComponentNode extends vscode.TreeItem {
  constructor(
    label: string,
    public readonly kind: NodeKind,
    public readonly filePath?: string,
    collapsibleState = vscode.TreeItemCollapsibleState.None,
    /** Ancestor file paths leading to this node — used for cycle detection in project mode. */
    public readonly ancestorPath: readonly string[] = [],
    /** Project root the node belongs to — needed to scope deeper expansions. */
    public readonly projectRoot?: string,
    /** Parent node — required by VS Code for {@link vscode.TreeView.reveal} to work on nested elements. */
    public readonly parent?: ComponentNode
  ) {
    super(label, collapsibleState);

    // contextValue gates `view/item/context` menu entries in package.json.
    this.contextValue = kind;

    if (kind === "component" && filePath) {
      this.description = vscode.workspace.asRelativePath(filePath);
      this.tooltip = filePath;
      // resourceUri lets VS Code apply the user's File Icon Theme — falls back to file-code icon.
      this.resourceUri = vscode.Uri.file(filePath);
      this.iconPath = vscode.ThemeIcon.File;
      this.command = {
        command: "vscode.open",
        title: "Open File",
        arguments: [vscode.Uri.file(filePath)],
      };
    } else if (kind === "cycle" && filePath) {
      this.description = vscode.workspace.asRelativePath(filePath);
      this.iconPath = new vscode.ThemeIcon("sync"); // ↻ marker
      this.tooltip = `Cycle — ${filePath}\n(already on this branch; click to open anyway)`;
      this.command = {
        command: "vscode.open",
        title: "Open File",
        arguments: [vscode.Uri.file(filePath)],
      };
    } else if (kind === "project") {
      this.iconPath = new vscode.ThemeIcon("folder-library");
      this.tooltip = filePath ? `Project root: ${filePath}` : undefined;
    } else if (kind === "section") {
      this.iconPath = new vscode.ThemeIcon(
        label === "Parents" ? "arrow-circle-up" : "arrow-circle-down"
      );
    } else if (kind === "loading") {
      this.iconPath = new vscode.ThemeIcon("loading~spin");
    } else {
      this.iconPath = new vscode.ThemeIcon("info");
    }
  }
}

export class ComponentGraphProvider implements vscode.TreeDataProvider<ComponentNode> {
  private _onDidChangeTreeData = new vscode.EventEmitter<void>();
  readonly onDidChangeTreeData = this._onDidChangeTreeData.event;

  private mode: ViewMode = "active";

  // Active-file mode state
  private parents: ComponentRef[] = [];
  private children: ComponentRef[] = [];
  private ready = false;

  // Project-tree mode state
  private projects: ReactProject[] | undefined;
  private projectsLoading = false;
  /** Active editor's file path — used by `projectScope` to narrow the tree to one project. */
  private activeFilePath: string | undefined;

  setMode(mode: ViewMode) {
    if (this.mode === mode) return;
    this.mode = mode;
    // Lazy-load projects when entering project mode for the first time
    if (mode === "project" && !this.projects) {
      this.refreshProjects();
    }
    this._onDidChangeTreeData.fire();
  }

  getMode(): ViewMode {
    return this.mode;
  }

  /** Re-detect projects from disk. Called on toggle-into-project mode and on workspace change. */
  async refreshProjects() {
    this.projectsLoading = true;
    this._onDidChangeTreeData.fire();
    try {
      this.projects = await findReactProjects();
    } finally {
      this.projectsLoading = false;
      this._onDidChangeTreeData.fire();
    }
  }

  refresh(parents: ComponentRef[], children: ComponentRef[]) {
    this.parents = parents;
    this.children = children;
    this.ready = true;
    if (this.mode === "active") {
      this._onDidChangeTreeData.fire();
    }
  }

  clear() {
    this.parents = [];
    this.children = [];
    this.ready = false;
    if (this.mode === "active") {
      this._onDidChangeTreeData.fire();
    }
  }

  /** Drop project list cache so the next project-mode render refetches. */
  invalidateProjects() {
    this.projects = undefined;
    if (this.mode === "project") {
      this._onDidChangeTreeData.fire();
    }
  }

  /**
   * Lightweight refresh — fire tree-change without clearing the project list.
   * Use when individual file contents changed: structure stays, children re-fetch via cache.
   */
  notifyContentChange() {
    if (this.mode === "project") {
      this._onDidChangeTreeData.fire();
    }
  }

  /** Track the active editor so project scope can narrow to it. */
  setActiveFile(filePath: string | undefined) {
    if (this.activeFilePath === filePath) return;
    this.activeFilePath = filePath;
    // Project scope narrowing depends on this — re-fire when in project mode
    if (this.mode === "project" && this.projects) {
      this._onDidChangeTreeData.fire();
    }
  }

  getTreeItem(element: ComponentNode): vscode.TreeItem {
    return element;
  }

  getChildren(element?: ComponentNode): ComponentNode[] {
    return this.mode === "active"
      ? this.getActiveChildren(element)
      : this.getProjectChildren(element);
  }

  /** Required by VS Code's TreeView.reveal() API to traverse nested elements. */
  getParent(element: ComponentNode): ComponentNode | undefined {
    return element.parent;
  }

  /** Public accessor for the current visible roots — used by Expand All. */
  getRoots(): ComponentNode[] {
    return this.getChildren(undefined);
  }

  // ── Active-file mode ────────────────────────────────────────────────

  private getActiveChildren(element?: ComponentNode): ComponentNode[] {
    if (!element) {
      if (!this.ready) return [];
      const roots: ComponentNode[] = [];
      if (this.parents.length > 0) {
        roots.push(
          new ComponentNode("Parents", "section", undefined, vscode.TreeItemCollapsibleState.Expanded)
        );
      }
      if (this.children.length > 0) {
        roots.push(
          new ComponentNode("Children", "section", undefined, vscode.TreeItemCollapsibleState.Expanded)
        );
      }
      return roots.length > 0
        ? roots
        : [new ComponentNode("No components found", "empty")];
    }

    if (element.label === "Parents") {
      return this.parents.map(
        (p) => new ComponentNode(p.name, "component", p.filePath, undefined, [], undefined, element)
      );
    }
    if (element.label === "Children") {
      return this.children.map(
        (c) => new ComponentNode(c.name, "component", c.filePath, undefined, [], undefined, element)
      );
    }
    return [];
  }

  // ── Project-tree mode ───────────────────────────────────────────────

  private getProjectChildren(element?: ComponentNode): ComponentNode[] {
    if (!element) {
      if (this.projectsLoading) {
        return [new ComponentNode("Detecting projects…", "loading")];
      }
      if (!this.projects || this.projects.length === 0) {
        return [new ComponentNode("No React project detected", "empty")];
      }

      const visible = this.applyScope(this.projects);
      if (visible.length === 0) {
        return [
          new ComponentNode(
            this.activeFilePath
              ? "Active file is outside any detected project"
              : "Open a file to focus its project",
            "empty"
          ),
        ];
      }

      // Single visible project auto-expands for instant overview.
      // Multiple visible projects stay collapsed so a 30-app monorepo doesn't
      // trigger orphan walks across every sub-project at once.
      const initialState =
        visible.length > 1
          ? vscode.TreeItemCollapsibleState.Collapsed
          : vscode.TreeItemCollapsibleState.Expanded;
      return visible.map(
        (p) =>
          new ComponentNode(
            p.name,
            "project",
            p.rootDir,
            initialState,
            [],
            p.rootDir
          )
      );
    }

    if (element.kind === "project") {
      return this.getProjectRoots(element);
    }

    if (element.kind === "component" && element.filePath && element.projectRoot) {
      return this.getComponentDescendants(element);
    }

    return [];
  }

  /**
   * Filter the detected project list by the configured `roseline.projectScope`.
   *   - "all"    → every project
   *   - "active" → just the one containing the active file
   *   - "auto"   → "active" when there are many projects, else "all"
   */
  private applyScope(all: ReactProject[]): ReactProject[] {
    const setting = vscode.workspace
      .getConfiguration("roseline")
      .get<ProjectScope>("projectScope", "auto");

    const narrow =
      setting === "active" ||
      (setting === "auto" && all.length > AUTO_SCOPE_THRESHOLD);

    if (!narrow || !this.activeFilePath) return all;

    // Pick the deepest project whose rootDir is an ancestor of the active file —
    // handles nested boundaries (parent + sub-project) correctly.
    let best: ReactProject | undefined;
    for (const p of all) {
      if (!isInsideProject(this.activeFilePath, p.rootDir)) continue;
      if (!best || p.rootDir.length > best.rootDir.length) best = p;
    }
    return best ? [best] : [];
  }

  private getProjectRoots(projectNode: ComponentNode): ComponentNode[] {
    const project = this.projects?.find((p) => p.rootDir === projectNode.projectRoot);
    if (!project) return [];

    const roots: ComponentNode[] = [];
    const seen = new Set<string>();

    // Use entry files first; trace through them to their first uppercase import
    for (const entry of project.entryFiles) {
      const expanded = expandEntry(entry, project.rootDir);
      for (const ref of expanded) {
        if (seen.has(ref.filePath)) continue;
        seen.add(ref.filePath);
        roots.push(this.toComponentNode(ref, [], project.rootDir, projectNode));
      }
    }

    // Fallback / supplement: orphan components (no parent inside the project)
    if (roots.length === 0) {
      const orphans = findOrphans(project.rootDir);
      for (const orphan of orphans) {
        if (seen.has(orphan.filePath)) continue;
        seen.add(orphan.filePath);
        roots.push(this.toComponentNode(orphan, [], project.rootDir, projectNode));
      }
    }

    return roots.length > 0
      ? roots
      : [new ComponentNode("(no components)", "empty")];
  }

  private getComponentDescendants(element: ComponentNode): ComponentNode[] {
    const filePath = element.filePath!;
    const projectRoot = element.projectRoot!;
    const ancestors = element.ancestorPath;
    const newAncestors = [...ancestors, filePath];

    const all = getChildren(filePath);
    const scoped = all.filter((c) => isInsideProject(c.filePath, projectRoot));

    if (scoped.length === 0) {
      return [];
    }

    return scoped.map((ref) => {
      // Cycle: this file already appears in our ancestor path
      if (ancestors.includes(ref.filePath) || ref.filePath === filePath) {
        return new ComponentNode(
          ref.name,
          "cycle",
          ref.filePath,
          vscode.TreeItemCollapsibleState.None,
          newAncestors,
          projectRoot,
          element
        );
      }
      return this.toComponentNode(ref, newAncestors, projectRoot, element);
    });
  }

  private toComponentNode(
    ref: ComponentRef,
    ancestorPath: readonly string[],
    projectRoot: string,
    parent?: ComponentNode
  ): ComponentNode {
    // Pre-peek: if it has scoped children, mark expandable; else leaf.
    const peek = getChildren(ref.filePath).filter((c) =>
      isInsideProject(c.filePath, projectRoot)
    );
    const collapsible =
      peek.length > 0
        ? vscode.TreeItemCollapsibleState.Collapsed
        : vscode.TreeItemCollapsibleState.None;
    return new ComponentNode(
      ref.name,
      "component",
      ref.filePath,
      collapsible,
      ancestorPath,
      projectRoot,
      parent
    );
  }
}

// ── Project-tree helpers ──────────────────────────────────────────────

/**
 * For an entry file like `main.tsx` or `index.jsx`, follow its first uppercase JSX import
 * to find the *real* root (e.g. App). If the entry IS the root (App.jsx), use it directly.
 */
function expandEntry(entry: string, projectRoot: string): ComponentRef[] {
  const baseName = path.basename(entry, path.extname(entry));
  // App-named entries are themselves the root
  if (/^app$/i.test(baseName)) {
    return [{ name: baseName, filePath: entry }];
  }
  // main / index — follow their first component import
  const imports = getChildren(entry).filter((c) =>
    isInsideProject(c.filePath, projectRoot)
  );
  if (imports.length > 0) return imports;
  // No component import found — treat the entry itself as a root anyway
  return [{ name: baseName, filePath: entry }];
}

/**
 * List `.jsx/.tsx` files inside a project that are not imported by any other file in the project.
 * Synchronous, file-system based — for fallback roots when no entry exists (UI library style).
 */
function findOrphans(projectRoot: string): ComponentRef[] {
  const files = collectComponentFiles(projectRoot);
  if (files.length === 0) return [];

  const importedSet = new Set<string>();
  for (const fp of files) {
    const children = getChildren(fp);
    for (const c of children) {
      if (isInsideProject(c.filePath, projectRoot)) importedSet.add(c.filePath);
    }
  }

  const orphans = files.filter((fp) => !importedSet.has(fp));
  return orphans.map((fp) => ({
    name: path.basename(fp, path.extname(fp)),
    filePath: fp,
  }));
}

const COMPONENT_EXTS = new Set([".tsx", ".jsx"]);

function collectComponentFiles(rootDir: string): string[] {
  const result: string[] = [];
  const stack: string[] = [rootDir];
  // Lazy-required to avoid circular import with project-detector helpers
  // (we keep this file's deps minimal; reuse fs via dynamic import would be awkward).
  // Use require-style dynamic since fs is a node builtin.
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  const fs = require("fs") as typeof import("fs");

  while (stack.length > 0) {
    const dir = stack.pop()!;
    if (path.basename(dir) === "node_modules") continue;
    let entries: import("fs").Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const e of entries) {
      const full = path.join(dir, e.name);
      if (e.isDirectory()) stack.push(full);
      else if (e.isFile() && COMPONENT_EXTS.has(path.extname(e.name).toLowerCase())) {
        // Only include files starting with uppercase (component naming heuristic)
        const name = path.basename(e.name, path.extname(e.name));
        if (/^[A-Z]/.test(name)) result.push(full);
      }
    }
  }
  return result;
}
