import * as fs from "fs";
import * as path from "path";
import * as vscode from "vscode";

export interface TsConfigInfo {
  configDir: string;
  baseUrl?: string;
  paths?: Record<string, string[]>;
}

const REACT_TOOL_CONFIGS = [
  "vite.config.js",  "vite.config.ts",  "vite.config.mjs",  "vite.config.cjs",
  "next.config.js",  "next.config.ts",  "next.config.mjs",
  "remix.config.js", "remix.config.mjs",
  "rsbuild.config.js", "rsbuild.config.ts",
  "webpack.config.js", "webpack.config.ts",
];

function isProjectBoundaryDir(dir: string): boolean {
  // Any of these signals → project boundary
  if (fs.existsSync(path.join(dir, "tsconfig.json"))) return true;
  if (fs.existsSync(path.join(dir, "jsconfig.json"))) return true;
  if (fs.existsSync(path.join(dir, "package.json"))) return true;
  for (const cfg of REACT_TOOL_CONFIGS) {
    if (fs.existsSync(path.join(dir, cfg))) return true;
  }
  return false;
}

function isWorkspaceFolder(dir: string): boolean {
  return (vscode.workspace.workspaceFolders ?? []).some(
    (f) => f.uri.fsPath === dir
  );
}

/**
 * Walk up from `filePath` looking for the nearest project boundary.
 *
 * Resolution order at each directory:
 *   1. `tsconfig.json` — full path-alias support extracted
 *   2. `jsconfig.json` — same shape as tsconfig, alias support too
 *   3. `package.json` / build-tool config / workspace folder — boundary only,
 *      no aliases (relative imports still work)
 *
 * Hard stops on a workspace-folder root so we never run away to the drive root
 * (which would make `getParents` scan the entire disk).
 */
export function findNearestTsConfig(filePath: string): TsConfigInfo {
  let dir = path.dirname(filePath);
  while (true) {
    // 1. tsconfig.json — extract aliases
    const ts = path.join(dir, "tsconfig.json");
    if (fs.existsSync(ts)) {
      return readAliasConfig(ts, dir);
    }
    // 2. jsconfig.json — same shape
    const js = path.join(dir, "jsconfig.json");
    if (fs.existsSync(js)) {
      return readAliasConfig(js, dir);
    }
    // 3. Other boundary signal — stop here, no aliases
    if (
      fs.existsSync(path.join(dir, "package.json")) ||
      REACT_TOOL_CONFIGS.some((cfg) => fs.existsSync(path.join(dir, cfg)))
    ) {
      return { configDir: dir };
    }
    // 4. Workspace folder root — final stop
    if (isWorkspaceFolder(dir)) {
      return { configDir: dir };
    }

    const parent = path.dirname(dir);
    if (parent === dir) return { configDir: dir };
    dir = parent;
  }
}

function readAliasConfig(configPath: string, dir: string): TsConfigInfo {
  try {
    const raw = JSON.parse(fs.readFileSync(configPath, "utf-8"));
    const opts = raw.compilerOptions ?? {};
    const baseUrl = opts.baseUrl ? path.resolve(dir, opts.baseUrl) : dir;
    return { configDir: dir, baseUrl, paths: opts.paths };
  } catch {
    return { configDir: dir };
  }
}

export function resolveImportPath(
  importPath: string,
  fromFile: string,
  config: TsConfigInfo
): string {
  if (importPath.startsWith(".")) {
    return path.resolve(path.dirname(fromFile), importPath);
  }

  if (config.paths) {
    for (const [alias, targets] of Object.entries(config.paths)) {
      if (alias.endsWith("/*")) {
        const prefix = alias.slice(0, -2);
        if (importPath.startsWith(prefix + "/")) {
          const rest = importPath.slice(prefix.length + 1);
          const targetBase = targets[0].replace(/\/\*$/, "");
          return path.resolve(config.baseUrl ?? config.configDir, targetBase, rest);
        }
      } else if (importPath === alias) {
        return path.resolve(config.baseUrl ?? config.configDir, targets[0]);
      }
    }
  }

  if (config.baseUrl) {
    return path.resolve(config.baseUrl, importPath);
  }

  return importPath;
}

// Mark `isProjectBoundaryDir` as exported for any future callers / tests
export { isProjectBoundaryDir };
