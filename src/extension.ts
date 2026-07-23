import * as vscode from "vscode";
import type { IncrementKind } from "./versioning";
import { QuickDeployWorkflow } from "./workflow";

const COMMANDS: ReadonlyArray<readonly [string, IncrementKind]> = [
  ["bcQuickDeploy.build", "build"],
  ["bcQuickDeploy.patch", "patch"],
  ["bcQuickDeploy.minor", "minor"],
  ["bcQuickDeploy.major", "major"]
];

export function activate(context: vscode.ExtensionContext): void {
  const output = vscode.window.createOutputChannel("BC Quick Deploy");
  const workflow = new QuickDeployWorkflow(output);
  context.subscriptions.push(output);

  for (const [command, kind] of COMMANDS) {
    context.subscriptions.push(
      vscode.commands.registerCommand(command, async () => {
        await workflow.run(kind);
      })
    );
  }
}

export function deactivate(): void {}
