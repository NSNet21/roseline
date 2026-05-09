import * as vscode from "vscode";

/**
 * Lightweight status-bar item used to surface long-running background work.
 *
 * Hidden by default. Visible only while a job is reporting progress, so we
 * never claim a permanent slice of the user's status bar.
 *
 * Minimum visible duration: when a job finishes faster than the eye can
 * register the flash, we still keep the item shown for {@link MIN_VISIBLE_MS}
 * total so the user gets feedback. Without this, indexing 8 files in 30 ms
 * would render and disappear before the user notices anything happened.
 */
const item = vscode.window.createStatusBarItem(
  vscode.StatusBarAlignment.Right,
  100
);
item.name = "Roseline";

const MIN_VISIBLE_MS = 600;
let shownAt: number | undefined;
let hideTimer: ReturnType<typeof setTimeout> | undefined;

/** Show a transient progress message — call this on each tick of a long op. */
export function showProgress(text: string): void {
  if (hideTimer) {
    clearTimeout(hideTimer);
    hideTimer = undefined;
  }
  // `$(loading~spin)` is VS Code's standard animated codicon for "in progress" — it
  // tilde-spins continuously, so users immediately see indexing is alive (not stuck).
  // The literal "Roseline:" prefix carries the brand.
  item.text = `$(loading~spin) Roseline: ${text}`;
  if (shownAt === undefined) shownAt = Date.now();
  item.show();
}

/** Hide the item; call when the job ends. Safe to call repeatedly. */
export function hideProgress(): void {
  if (shownAt === undefined) {
    item.hide();
    return;
  }
  const elapsed = Date.now() - shownAt;
  const remaining = Math.max(0, MIN_VISIBLE_MS - elapsed);
  if (hideTimer) clearTimeout(hideTimer);
  hideTimer = setTimeout(() => {
    item.hide();
    shownAt = undefined;
    hideTimer = undefined;
  }, remaining);
}

export function disposeStatusBar(): void {
  if (hideTimer) clearTimeout(hideTimer);
  item.dispose();
}
