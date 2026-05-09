import * as vscode from "vscode";

const channel = vscode.window.createOutputChannel("Roseline");

function timestamp(): string {
  return new Date().toISOString().replace("T", " ").slice(0, 19);
}

export function logInfo(msg: string): void {
  channel.appendLine(`[${timestamp()}] [info] ${msg}`);
}

export function logError(context: string, err: unknown): void {
  const detail =
    err instanceof Error ? `${err.message}\n${err.stack ?? ""}` : String(err);
  channel.appendLine(`[${timestamp()}] [error] ${context}: ${detail}`);
}

/** Surface the output channel — bound to a command for the user to inspect. */
export function showOutput(): void {
  channel.show(true);
}

export function disposeLogger(): void {
  channel.dispose();
}
