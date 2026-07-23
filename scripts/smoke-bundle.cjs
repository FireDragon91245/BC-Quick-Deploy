const Module = require("node:module");
const assert = require("node:assert/strict");

const originalLoad = Module._load;
const registeredCommands = [];
const disposable = { dispose() {} };
const vscode = {
  window: {
    createOutputChannel() {
      return {
        appendLine() {},
        dispose() {},
        show() {}
      };
    }
  },
  commands: {
    registerCommand(command) {
      registeredCommands.push(command);
      return disposable;
    }
  }
};

Module._load = function load(request, parent, isMain) {
  if (request === "vscode") {
    return vscode;
  }
  return originalLoad.call(this, request, parent, isMain);
};

const extension = require("../dist/extension.js");
const context = { subscriptions: [] };
extension.activate(context);

assert.deepEqual(registeredCommands, [
  "bcQuickDeploy.build",
  "bcQuickDeploy.patch",
  "bcQuickDeploy.minor",
  "bcQuickDeploy.major"
]);
