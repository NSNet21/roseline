import * as fs from "fs";
import * as path from "path";
import * as vscode from "vscode";

export interface ReactProject {
  /** Display name — relative path from workspace root, or basename if not in any folder */
  name: string;
  /** Project root directory (where its tsconfig.json lives) */
  rootDir: string;
  /** Entry component files — used as tree roots when present */
  entryFiles: string[];
}

const ENTRY_CANDIDATES = [
  "src/main.tsx", "src/main.jsx", "src/main.ts", "src/main.js",
  "src/index.tsx", "src/index.jsx", "src/index.ts", "src/index.js",
  "src/App.tsx", "src/App.jsx",
  "App.tsx", "App.jsx",
  "main.tsx", "main.jsx",
  "index.tsx", "index.jsx",
];

const REACT_EXTENSIONS = [".tsx", ".jsx"];

function hasReactFiles(rootDir: string, otherProjectDirs: string[]): boolean {
  // Walk rootDir for any .tsx/.jsx file, but skip subdirs that belong to other projects
  const stack: string[] = [rootDir];
  const skipPrefixes = otherProjectDirs
    .filter((d) => d !== rootDir && d.startsWith(rootDir + path.sep))
    .map((d) => d + path.sep);

  while (stack.length > 0) {
    const dir = stack.pop()!;
    if (path.basename(dir) === "node_modules") continue;
    if (skipPrefixes.some((p) => (dir + path.sep).startsWith(p))) continue;

    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      continue;
    }

    for (const e of entries) {
      const full = path.join(dir, e.name);
      if (e.isDirectory()) {
        stack.push(full);
      } else if (e.isFile() && REACT_EXTENSIONS.includes(path.extname(e.name).toLowerCase())) {
        return true;
      }
    }
  }
  return false;
}

function findEntryFiles(rootDir: string): string[] {
  const found: string[] = [];
  for (const rel of ENTRY_CANDIDATES) {
    const full = path.join(rootDir, rel);
    if (fs.existsSync(full)) {
      found.push(full);
    }
  }
  return found;
}

function relativeProjectName(rootDir: string): string {
  const folders = vscode.workspace.workspaceFolders;
  if (folders) {
    for (const f of folders) {
      const fRoot = f.uri.fsPath;
      if (rootDir === fRoot) return f.name;
      if (rootDir.startsWith(fRoot + path.sep)) {
        return path.relative(fRoot, rootDir).split(path.sep).join("/");
      }
    }
  }
  return path.basename(rootDir);
}

/** True if a package.json declares `react` in dependencies/devDependencies/peerDependencies. */
function packageJsonDeclaresReact(pkgPath: string): boolean {
  try {
    const raw = JSON.parse(fs.readFileSync(pkgPath, "utf-8"));
    const buckets = [raw.dependencies, raw.devDependencies, raw.peerDependencies];
    return buckets.some((b) => b && typeof b === "object" && "react" in b);
  } catch {
    return false;
  }
}

/**
 * Common React build-tool config files that, when present alongside a `package.json`,
 * indicate a React (or React-flavoured) project — even if the package.json itself
 * doesn't declare `react` (the dep may be hoisted via npm/yarn/pnpm workspaces).
 */
const REACT_TOOL_CONFIGS = [
  "vite.config.js",  "vite.config.ts",  "vite.config.mjs",  "vite.config.cjs",
  "next.config.js",  "next.config.ts",  "next.config.mjs",
  "remix.config.js", "remix.config.mjs",
  "rsbuild.config.js", "rsbuild.config.ts",
  "webpack.config.js", "webpack.config.ts",
];

function hasReactToolConfig(dir: string): boolean {
  for (const name of REACT_TOOL_CONFIGS) {
    if (fs.existsSync(path.join(dir, name))) return true;
  }
  return false;
}

/**
 * A directory with a `package.json` is a React project boundary if either:
 *   - the package.json declares react itself, OR
 *   - it sits next to a Vite/Next/Remix/Webpack config (workspaces hoist the react dep upward,
 *     so the leaf package.json may not list it but the build config still pins the framework).
 *
 * `hasReactFiles` later filters out anything without `.tsx/.jsx` files anyway, so
 * a Vue+Vite project here gets discarded gracefully.
 */
function isReactPackageDir(pkgPath: string): boolean {
  if (packageJsonDeclaresReact(pkgPath)) return true;
  return hasReactToolConfig(path.dirname(pkgPath));
}

/**
 * Detect React project boundaries in the workspace.
 *
 * Boundary signals (any one promotes a directory to its own project):
 *   - `tsconfig.json`
 *   - `jsconfig.json`
 *   - `package.json` that declares `react` as a dependency (covers monorepos of bare CRA/Vite apps)
 *
 * Strategy:
 * 1. Collect every dir containing a boundary signal (excluding node_modules).
 * 2. For each, check whether it has `.tsx/.jsx` files **outside any descendant boundary's subtree**.
 *    A nested boundary carves out its own project; the parent still owns everything else.
 *    Non-React dirs (Node CLI, the extension source itself) are filtered out automatically.
 * 3. Fallback: a workspace folder with JSX but no boundary file of its own becomes a project too —
 *    handles bare React projects with neither config nor package.json.
 */
export async function findReactProjects(): Promise<ReactProject[]> {
  // Run the three workspace scans in parallel — they're independent and each can
  // be slow on big monorepos.
  const [configUris, pkgUris] = await Promise.all([
    vscode.workspace.findFiles("**/{tsconfig.json,jsconfig.json}", "**/node_modules/**"),
    vscode.workspace.findFiles("**/package.json", "**/node_modules/**"),
  ]);

  const configDirs = configUris.map((u) => path.dirname(u.fsPath));
  // package.json promotes its dir to a project boundary iff it either declares react
  // OR sits next to a React-flavoured build config (handles npm/yarn workspaces where
  // the react dep is hoisted to the parent — common for teaching/exercise repos).
  const reactPkgDirs = pkgUris
    .map((u) => u.fsPath)
    .filter(isReactPackageDir)
    .map((p) => path.dirname(p));

  // Union, deduplicated. These are the candidate project boundaries.
  const boundaryDirs = Array.from(new Set([...configDirs, ...reactPkgDirs]));

  const projects: ReactProject[] = [];
  const seenRoots = new Set<string>();

  for (const dir of boundaryDirs) {
    if (seenRoots.has(dir)) continue;
    // hasReactFiles already skips into descendant boundary subtrees,
    // so a parent dir keeps the JSX it owns even when a child boundary exists.
    if (!hasReactFiles(dir, boundaryDirs)) continue;
    seenRoots.add(dir);
    projects.push({
      name: relativeProjectName(dir),
      rootDir: dir,
      entryFiles: findEntryFiles(dir),
    });
  }

  // Fallback: workspace folders with JSX but no boundary file (rare — bare React with no package.json)
  const folders = vscode.workspace.workspaceFolders ?? [];
  for (const f of folders) {
    const fRoot = f.uri.fsPath;
    if (seenRoots.has(fRoot)) continue;
    if (boundaryDirs.some((d) => d === fRoot || d.startsWith(fRoot + path.sep))) continue;
    if (!hasReactFiles(fRoot, [])) continue;
    seenRoots.add(fRoot);
    projects.push({
      name: f.name,
      rootDir: fRoot,
      entryFiles: findEntryFiles(fRoot),
    });
  }

  return projects.sort((a, b) => a.name.localeCompare(b.name));
}

/** True if `childPath` lives inside (or equals) `projectRoot`. */
export function isInsideProject(childPath: string, projectRoot: string): boolean {
  return childPath === projectRoot || childPath.startsWith(projectRoot + path.sep);
}

/**
 * Lazy single-project detection — for huge workspaces where scanning every boundary
 * up-front is wasteful. Walks up from `filePath` looking for the nearest boundary
 * signal (any of: tsconfig, jsconfig, package.json with react/build-config) and
 * returns just that project. Stops at workspace folder roots.
 *
 * Returns `undefined` if `filePath` doesn't live inside any detectable project.
 */
export function findActiveProject(filePath: string): ReactProject | undefined {
  let dir = path.dirname(filePath);
  const wsFolders = (vscode.workspace.workspaceFolders ?? []).map((f) => f.uri.fsPath);
  while (true) {
    const ts = path.join(dir, "tsconfig.json");
    const js = path.join(dir, "jsconfig.json");
    const pkg = path.join(dir, "package.json");
    if (fs.existsSync(ts) || fs.existsSync(js) || hasReactToolConfig(dir)) {
      return {
        name: relativeProjectName(dir),
        rootDir: dir,
        entryFiles: findEntryFiles(dir),
      };
    }
    if (fs.existsSync(pkg) && isReactPackageDir(pkg)) {
      return {
        name: relativeProjectName(dir),
        rootDir: dir,
        entryFiles: findEntryFiles(dir),
      };
    }
    // Stop at workspace folder root — never escape upward into the user's whole drive.
    if (wsFolders.includes(dir)) {
      // Workspace folder fallback: if the folder itself has React files, use it.
      if (hasReactFiles(dir, [])) {
        return {
          name: path.basename(dir),
          rootDir: dir,
          entryFiles: findEntryFiles(dir),
        };
      }
      return undefined;
    }
    const parent = path.dirname(dir);
    if (parent === dir) return undefined;
    dir = parent;
  }
}
