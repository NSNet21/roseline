import * as ts from "typescript";
import * as fs from "fs";
import * as path from "path";
import * as vscode from "vscode";
import { findNearestTsConfig, resolveImportPath, TsConfigInfo } from "./tsconfig-resolver";
import { cache } from "./graph-cache";
import { parentIndex } from "./parent-index";

export interface ComponentRef {
  name: string;
  filePath: string;
}

const EXTENSIONS = [".tsx", ".jsx", ".ts", ".js"];

function scriptKindOf(filePath: string): ts.ScriptKind {
  switch (path.extname(filePath).toLowerCase()) {
    case ".tsx": return ts.ScriptKind.TSX;
    case ".jsx": return ts.ScriptKind.JSX;
    case ".ts":  return ts.ScriptKind.TS;
    default:     return ts.ScriptKind.JS;
  }
}

const NODE_MODULES_FRAGMENT = `${path.sep}node_modules${path.sep}`;

function resolveToFile(basePath: string): string | undefined {
  // Defensive: never trace into node_modules. Roseline maps the user's components,
  // not their dependencies — external libs (react-icons, framer-motion, MUI, etc.)
  // and bundled package code should never appear in the graph.
  if (basePath.includes(NODE_MODULES_FRAGMENT)) return undefined;

  try {
    const stat = fs.statSync(basePath);
    if (stat.isFile()) return basePath;
  } catch { /* not found */ }

  for (const ext of EXTENSIONS) {
    const c = basePath + ext;
    if (fs.existsSync(c)) return c;
  }
  for (const ext of EXTENSIONS) {
    const c = path.join(basePath, `index${ext}`);
    if (fs.existsSync(c)) return c;
  }
  return undefined;
}

function readSourceFile(filePath: string): ts.SourceFile | undefined {
  let content: string;
  try {
    content = fs.readFileSync(filePath, "utf-8");
  } catch {
    return undefined;
  }
  return ts.createSourceFile(
    filePath,
    content,
    ts.ScriptTarget.Latest,
    true,
    scriptKindOf(filePath)
  );
}

interface FileExports {
  named: Array<{ exported: string; imported: string; source: string }>;
  wildcards: string[];
  own: string[];
}

/** Parse all exports from a file: re-exports (named + wildcards) and own exports. */
function parseFileExports(filePath: string, config: TsConfigInfo): FileExports {
  const cached = cache.getReExports(filePath);
  if (cached) return { named: cached.named, wildcards: cached.wildcards, own: cached.own };

  const sf = readSourceFile(filePath);
  if (!sf) {
    cache.setReExports(filePath, [], [], []);
    return { named: [], wildcards: [], own: [] };
  }

  const named: FileExports["named"] = [];
  const wildcards: string[] = [];
  const own: string[] = [];

  const hasExportModifier = (mods?: readonly ts.ModifierLike[]): boolean =>
    !!mods?.some((m) => m.kind === ts.SyntaxKind.ExportKeyword);

  ts.forEachChild(sf, (node) => {
    // export { X } from '...'  /  export * from '...'  /  export { X }
    if (ts.isExportDeclaration(node)) {
      if (node.moduleSpecifier && ts.isStringLiteral(node.moduleSpecifier)) {
        const resolved = resolveImportPath(node.moduleSpecifier.text, filePath, config);
        const sourceFile = resolveToFile(resolved);
        if (!sourceFile) return;

        if (!node.exportClause) {
          wildcards.push(sourceFile);
          return;
        }
        if (ts.isNamedExports(node.exportClause)) {
          for (const el of node.exportClause.elements) {
            const exported = el.name.text;
            const imported = el.propertyName?.text ?? exported;
            named.push({ exported, imported, source: sourceFile });
          }
        }
      } else if (node.exportClause && ts.isNamedExports(node.exportClause)) {
        // `export { X }` (no `from`) — own export of locally-defined name
        for (const el of node.exportClause.elements) {
          own.push(el.name.text);
        }
      }
      return;
    }

    // export function X(...) / export class X / export default function X
    if (
      (ts.isFunctionDeclaration(node) || ts.isClassDeclaration(node)) &&
      hasExportModifier(node.modifiers) &&
      node.name
    ) {
      own.push(node.name.text);
      return;
    }

    // export const X = ... / export let X = ...
    if (ts.isVariableStatement(node) && hasExportModifier(node.modifiers)) {
      for (const decl of node.declarationList.declarations) {
        if (ts.isIdentifier(decl.name)) own.push(decl.name.text);
      }
      return;
    }
  });

  cache.setReExports(filePath, named, wildcards, own);
  return { named, wildcards, own };
}

/**
 * Follow re-exports through a barrel file to find the actual source of a named export.
 * Returns the source file path, or `undefined` if not found via any re-export chain.
 */
function findExportSource(
  filePath: string,
  exportedName: string,
  config: TsConfigInfo,
  visited: Set<string> = new Set()
): string | undefined {
  if (visited.has(filePath)) return undefined;
  visited.add(filePath);

  const info = parseFileExports(filePath, config);

  // The file itself defines the name → it IS the source
  if (info.own.includes(exportedName)) return filePath;

  // Match named re-export by exported name
  const hit = info.named.find((n) => n.exported === exportedName);
  if (hit) {
    // Recurse with the *imported* name (handles `export { X as Y }` chains).
    // If the deeper search fails, fall back to `hit.source` — it's still closer to truth than the barrel.
    return findExportSource(hit.source, hit.imported, config, visited) ?? hit.source;
  }

  // Try wildcard re-exports
  for (const wc of info.wildcards) {
    const wcConfig = findNearestTsConfig(wc);
    const result = findExportSource(wc, exportedName, wcConfig, visited);
    if (result) return result;
  }

  return undefined;
}

/** Public wrapper: returns the resolved source, or the original file if no match. */
function resolveBarrelExport(
  filePath: string,
  exportedName: string,
  config: TsConfigInfo
): string {
  return findExportSource(filePath, exportedName, config) ?? filePath;
}

function parseImports(filePath: string, config: TsConfigInfo): ComponentRef[] {
  const sf = readSourceFile(filePath);
  if (!sf) return [];

  const result: ComponentRef[] = [];

  ts.forEachChild(sf, (node) => {
    if (!ts.isImportDeclaration(node)) return;
    const spec = node.moduleSpecifier;
    if (!ts.isStringLiteral(spec)) return;

    const resolved = resolveImportPath(spec.text, filePath, config);
    const resolvedFile = resolveToFile(resolved);
    if (!resolvedFile) return;

    const clause = node.importClause;
    if (!clause) return;

    if (clause.name && /^[A-Z]/.test(clause.name.text)) {
      // Default import — barrel re-exports `default` rarely matter here, keep as-is
      result.push({ name: clause.name.text, filePath: resolvedFile });
    }

    if (clause.namedBindings && ts.isNamedImports(clause.namedBindings)) {
      for (const el of clause.namedBindings.elements) {
        const localName = el.name.text;
        if (!/^[A-Z]/.test(localName)) continue;
        // `import { X as Y }` — `propertyName` is X, `name` is Y. The exported name is X.
        const importedName = el.propertyName?.text ?? localName;
        const trueSource = resolveBarrelExport(resolvedFile, importedName, config);
        result.push({ name: localName, filePath: trueSource });
      }
    }
  });

  return result;
}

export function getChildren(filePath: string): ComponentRef[] {
  const cached = cache.getChildren(filePath);
  if (cached) return cached;
  const config = findNearestTsConfig(filePath);
  const result = parseImports(filePath, config);
  cache.setChildren(filePath, result);
  return result;
}

export async function getParents(
  filePath: string,
  scope: "project" | "workspace"
): Promise<ComponentRef[]> {
  const config = findNearestTsConfig(filePath);

  const searchBase =
    scope === "project"
      ? config.configDir
      : vscode.workspace.workspaceFolders?.[0]?.uri.fsPath ?? config.configDir;

  // Fast path: scope already fully indexed → reverse-index lookup is O(1).
  // The forward children cache + reverse parent index are kept in sync by
  // GraphCache.setChildren / invalidate, so the answer is fresh as long as
  // the scope hasn't been invalidated.
  if (parentIndex.isScopeIndexed(searchBase)) {
    return parentIndex
      .parentsOf(filePath)
      .map((fp) => ({ name: path.basename(fp, path.extname(fp)), filePath: fp }));
  }

  // Slow path: full scan. Side effect — populating the forward cache through
  // `getChildren` automatically populates the reverse index via setChildren.
  const pattern = new vscode.RelativePattern(searchBase, "**/*.{tsx,jsx,ts,js}");
  const uris = await vscode.workspace.findFiles(pattern, "**/node_modules/**");

  const targetBase = filePath.replace(/\.(tsx|jsx|ts|js)$/, "");
  const targetName = path.basename(filePath, path.extname(filePath));
  const parents: ComponentRef[] = [];

  for (const uri of uris) {
    const fp = uri.fsPath;
    if (fp === filePath) continue;

    // Use cached children when available — avoids re-reading + re-parsing.
    let imports = cache.getChildren(fp);
    if (!imports) {
      let content: string;
      try {
        content = fs.readFileSync(fp, "utf-8");
      } catch {
        continue;
      }
      // fast pre-filter: parent's source must mention the target name to even
      // be a candidate. (Barrel-imported components still match because the
      // importer references the component's local name.)
      if (!content.includes(targetName)) continue;

      const fileConfig = findNearestTsConfig(fp);
      imports = parseImports(fp, fileConfig);
      // Populate the cache so future getChildren on this file is instant
      // and the reverse index gets `fp` linked to its imports.
      cache.setChildren(fp, imports);
    }

    const hit = imports.find(
      (c) =>
        c.filePath === filePath ||
        c.filePath.replace(/\.(tsx|jsx|ts|js)$/, "") === targetBase
    );
    if (hit) {
      parents.push({ name: path.basename(fp, path.extname(fp)), filePath: fp });
    }
  }

  // We just walked every file in scope and recorded each one's children →
  // the reverse index is now complete for this scope.
  parentIndex.markScopeIndexed(searchBase);
  return parents;
}
