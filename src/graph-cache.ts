import * as fs from "fs";
import * as path from "path";
import { ComponentRef } from "./component-graph";
import { parentIndex } from "./parent-index";

interface CacheEntry {
  mtime: number;
  children: ComponentRef[];
}

/** Re-exports + own exports parsed from a file (used for barrel resolution). */
export interface ReExportEntry {
  mtime: number;
  /** `export { X } from './path'` or `export { X as Y } from './path'` */
  named: Array<{ exported: string; imported: string; source: string }>;
  /** `export * from './path'` */
  wildcards: string[];
  /** Names defined and exported by the file itself (NOT re-exports). */
  own: string[];
}

interface CacheFile {
  version: number;
  createdAt: number;
  entries: Record<string, CacheEntry>;
  reExports?: Record<string, ReExportEntry>;
}

/**
 * In-memory + optionally-persistent graph cache.
 *
 * Memory bound:
 *   - {@link maxEntries} caps the children map at N entries (LRU eviction).
 *   - `JS Map` keeps insertion order, so we promote on read by delete+set, and
 *     evict the oldest key once the map grows past the cap.
 *   - The re-exports map is small (only barrels/leaves with own exports),
 *     so it's not capped — leak risk is negligible.
 *
 * Freshness bound:
 *   - {@link isStale} compares wall-clock against {@link createdAt}.
 *   - mtime check on each get drops individually-stale entries.
 */
export class GraphCache {
  private memory = new Map<string, CacheEntry>();
  private reExports = new Map<string, ReExportEntry>();
  private filePath?: string;
  private createdAt = Date.now();
  /** LRU cap. Tunable via `roseline.cacheMaxEntries` setting; 0 = unbounded. */
  private maxEntries = 5000;

  setMaxEntries(n: number): void {
    this.maxEntries = Math.max(0, n | 0);
    this.evictOverflow();
  }

  load(cacheDir: string): void {
    this.filePath = path.join(cacheDir, "roseline-cache.json");
    try {
      if (!fs.existsSync(this.filePath)) return;
      const data: CacheFile = JSON.parse(fs.readFileSync(this.filePath, "utf-8"));
      // v3 = LRU + parentIndex hookup. Older versions are dropped silently —
      // they only cost a one-time rebuild at next use.
      if (data.version !== 3) return;
      this.createdAt = data.createdAt;
      for (const [k, v] of Object.entries(data.entries)) {
        this.memory.set(k, v);
        // Rebuild reverse index from the persisted forward map.
        parentIndex.recordChildren(k, v.children.map((c) => c.filePath));
      }
      if (data.reExports) {
        for (const [k, v] of Object.entries(data.reExports)) {
          this.reExports.set(k, {
            mtime: v.mtime,
            named: v.named ?? [],
            wildcards: v.wildcards ?? [],
            own: v.own ?? [],
          });
        }
      }
      this.evictOverflow();
    } catch {
      // corrupt cache — start fresh
    }
  }

  isStale(maxAgeDays: number): boolean {
    if (maxAgeDays === 0) return false;
    return Date.now() - this.createdAt > maxAgeDays * 86_400_000;
  }

  getChildren(filePath: string): ComponentRef[] | undefined {
    const entry = this.memory.get(filePath);
    if (!entry) return undefined;
    try {
      if (fs.statSync(filePath).mtimeMs !== entry.mtime) {
        this.invalidate(filePath);
        return undefined;
      }
    } catch {
      this.invalidate(filePath);
      return undefined;
    }
    // LRU promote: re-insert to move to most-recent position
    this.memory.delete(filePath);
    this.memory.set(filePath, entry);
    return entry.children;
  }

  setChildren(filePath: string, children: ComponentRef[]): void {
    try {
      // If we already had this file, drop the old reverse-index links first.
      // (recordChildren also does forgetParent internally, but doing it here keeps
      // the cache map tidy even if the new children list is empty.)
      this.memory.set(filePath, { mtime: fs.statSync(filePath).mtimeMs, children });
      parentIndex.recordChildren(filePath, children.map((c) => c.filePath));
      this.evictOverflow();
    } catch { /* ignore */ }
  }

  getReExports(filePath: string): ReExportEntry | undefined {
    const entry = this.reExports.get(filePath);
    if (!entry) return undefined;
    try {
      if (fs.statSync(filePath).mtimeMs !== entry.mtime) {
        this.reExports.delete(filePath);
        return undefined;
      }
    } catch {
      this.reExports.delete(filePath);
      return undefined;
    }
    return entry;
  }

  setReExports(
    filePath: string,
    named: ReExportEntry["named"],
    wildcards: string[],
    own: string[]
  ): void {
    try {
      this.reExports.set(filePath, {
        mtime: fs.statSync(filePath).mtimeMs,
        named,
        wildcards,
        own,
      });
    } catch { /* ignore */ }
  }

  /** Drop a single file's entries — used by FileSystemWatcher on change/delete. */
  invalidate(filePath: string): void {
    this.memory.delete(filePath);
    this.reExports.delete(filePath);
    parentIndex.forgetParent(filePath);
  }

  /** Number of children entries currently held. */
  size(): number {
    return this.memory.size;
  }

  save(): void {
    if (!this.filePath) return;
    try {
      fs.mkdirSync(path.dirname(this.filePath), { recursive: true });
      const data: CacheFile = {
        version: 3,
        createdAt: this.createdAt,
        entries: Object.fromEntries(this.memory),
        reExports: Object.fromEntries(this.reExports),
      };
      fs.writeFileSync(this.filePath, JSON.stringify(data), "utf-8");
    } catch { /* ignore write errors */ }
  }

  clear(): void {
    this.memory.clear();
    this.reExports.clear();
    this.createdAt = Date.now();
    parentIndex.clear();
    if (this.filePath) {
      try { fs.unlinkSync(this.filePath); } catch { /* ignore */ }
    }
  }

  /** Evict the oldest entries (Map iteration order = insertion order) until under cap. */
  private evictOverflow(): void {
    if (this.maxEntries === 0) return;
    let evicted = 0;
    while (this.memory.size > this.maxEntries) {
      const oldest = this.memory.keys().next().value;
      if (oldest === undefined) break;
      this.memory.delete(oldest);
      parentIndex.forgetParent(oldest);
      evicted++;
    }
    if (evicted > 0) this.lastEvictionCount += evicted;
  }

  /** Cumulative count of LRU evictions since process start — surfaced via Diagnose. */
  lastEvictionCount = 0;
}

export const cache = new GraphCache();
