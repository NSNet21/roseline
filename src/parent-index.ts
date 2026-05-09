/**
 * Reverse parent index — child filePath → set of parent filePaths.
 *
 * Maintained as a *side effect* of `getChildren` so populating it costs nothing extra
 * once the forward children cache is warm. Lookups for `getParents` then go from
 * O(N files in scope) to O(1).
 *
 * Invariant: every entry in `byChild` was added because the parent file was parsed
 * and we observed it imported the child. When a parent file is re-parsed (or
 * deleted), {@link forgetParent} sweeps stale links before the new ones are added.
 */
export class ParentIndex {
  /** child filePath → set of parents (files that import the child). */
  private byChild = new Map<string, Set<string>>();
  /** parent filePath → set of children (so we can clean up on invalidation). */
  private byParent = new Map<string, Set<string>>();
  /** Project roots whose entire file set has been parsed at least once. */
  private indexedScopes = new Set<string>();

  /** Drop everything we know about `parent` — both directions. */
  forgetParent(parent: string): void {
    const oldChildren = this.byParent.get(parent);
    if (oldChildren) {
      for (const child of oldChildren) {
        const parents = this.byChild.get(child);
        if (parents) {
          parents.delete(parent);
          if (parents.size === 0) this.byChild.delete(child);
        }
      }
      this.byParent.delete(parent);
    }
  }

  /** Replace the children of `parent` with the given list, updating both directions. */
  recordChildren(parent: string, children: readonly string[]): void {
    this.forgetParent(parent);
    if (children.length === 0) return;
    const childSet = new Set(children);
    this.byParent.set(parent, childSet);
    for (const child of childSet) {
      let parents = this.byChild.get(child);
      if (!parents) {
        parents = new Set();
        this.byChild.set(child, parents);
      }
      parents.add(parent);
    }
  }

  /** O(1) lookup of all known parents that import `child`. */
  parentsOf(child: string): string[] {
    const set = this.byChild.get(child);
    return set ? Array.from(set) : [];
  }

  isScopeIndexed(scopeRoot: string): boolean {
    return this.indexedScopes.has(scopeRoot);
  }

  markScopeIndexed(scopeRoot: string): void {
    this.indexedScopes.add(scopeRoot);
  }

  /** A scope's contents may have moved/changed wholesale — force a fresh scan next time. */
  invalidateScope(scopeRoot: string): void {
    this.indexedScopes.delete(scopeRoot);
  }

  /** Wipe everything (used by `clear cache` command). */
  clear(): void {
    this.byChild.clear();
    this.byParent.clear();
    this.indexedScopes.clear();
  }

  /** Stat helpers for diagnostics. */
  size(): { children: number; parents: number; scopes: number } {
    return {
      children: this.byChild.size,
      parents: this.byParent.size,
      scopes: this.indexedScopes.size,
    };
  }
}

export const parentIndex = new ParentIndex();
