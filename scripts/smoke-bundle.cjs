const Module = require("node:module");
const assert = require("node:assert/strict");
const packageJson = require("../package.json");

const originalLoad = Module._load;
const registeredCommands = [];
const codeLensSelectors = [];
const disposable = { dispose() {} };
const event = () => disposable;

class EventEmitter {
  constructor() {
    this.event = event;
  }
  fire() {}
  dispose() {}
}

function testItemCollection() {
  const items = new Map();
  return {
    get: (id) => items.get(id),
    replace(next) {
      items.clear();
      for (const item of next) {
        items.set(item.id, item);
      }
    }
  };
}

const vscode = {
  EventEmitter,
  TestRunProfileKind: { Run: 1, Debug: 2, Coverage: 3 },
  window: {
    createOutputChannel() {
      return {
        appendLine() {},
        dispose() {},
        show() {}
      };
    }
  },
  authentication: { onDidChangeSessions: event },
  tests: {
    createTestController() {
      return {
        items: testItemCollection(),
        createRunProfile() {
          return disposable;
        },
        createTestItem(id, label, uri) {
          return { id, label, uri, children: testItemCollection() };
        },
        dispose() {}
      };
    }
  },
  workspace: {
    workspaceFolders: [],
    createFileSystemWatcher() {
      return { onDidCreate: event, onDidChange: event, onDidDelete: event, dispose() {} };
    },
    onDidChangeTextDocument: event,
    onDidCloseTextDocument: event,
    onDidChangeWorkspaceFolders: event
  },
  DiagnosticSeverity: { Error: 0 },
  languages: {
    createDiagnosticCollection() {
      return { clear() {}, set() {}, dispose() {} };
    },
    registerCodeLensProvider(selector) {
      codeLensSelectors.push(selector);
      return disposable;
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
const context = { subscriptions: [], globalState: { get: (_key, fallback) => fallback, update: async () => {} } };
extension.activate(context);

const kinds = ["build", "patch", "minor", "major"];
assert.deepEqual(registeredCommands, [
  ...kinds.map((kind) => `bcQuickDeploy.${kind}`),
  ...kinds.map((kind) => `bcQuickDeploy.${kind}Multi`),
  ...kinds.map((kind) => `bcQuickDeploy.${kind}All`),
  "bcQuickDeploy.selectAccount",
  "bcQuickDeploy.refreshTargetInfo",
  "bcQuickDeploy.signIn",
  "bcQuickDeploy.showOutput"
]);
assert.deepEqual(
  packageJson.contributes.commands.map((command) => command.command).sort(),
  [...registeredCommands].sort(),
  "package.json command contributions must match the registered commands"
);
assert.deepEqual(codeLensSelectors, [{ pattern: "**/.vscode/deploy.json" }]);
