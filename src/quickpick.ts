import * as vscode from "vscode";
import { ComponentRef } from "./component-graph";

interface ComponentItem extends vscode.QuickPickItem {
  filePath?: string;
}

export async function showComponentGraph(
  parents: ComponentRef[],
  children: ComponentRef[]
): Promise<void> {
  if (parents.length === 0 && children.length === 0) {
    vscode.window.showInformationMessage("Roseline: no components found in scope");
    return;
  }

  const items: ComponentItem[] = [];

  if (parents.length > 0) {
    items.push({ label: "Parents", kind: vscode.QuickPickItemKind.Separator });
    for (const p of parents) {
      items.push({
        label: p.name,
        description: vscode.workspace.asRelativePath(p.filePath),
        filePath: p.filePath,
      });
    }
  }

  if (children.length > 0) {
    items.push({ label: "Children", kind: vscode.QuickPickItemKind.Separator });
    for (const c of children) {
      items.push({
        label: c.name,
        description: vscode.workspace.asRelativePath(c.filePath),
        filePath: c.filePath,
      });
    }
  }

  const picked = await vscode.window.showQuickPick(items, {
    title: "Roseline — Component Graph",
    placeHolder: "Jump to component...",
    matchOnDescription: true,
  });

  if (picked?.filePath) {
    const doc = await vscode.workspace.openTextDocument(picked.filePath);
    await vscode.window.showTextDocument(doc);
  }
}
