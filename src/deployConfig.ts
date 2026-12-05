import {
  findNodeAtLocation,
  parseTree,
  type Node,
  type ParseError,
  printParseErrorCode
} from "jsonc-parser";

export interface DeploymentConfiguration {
  name: string;
  environmentType: "Sandbox" | "Production";
  environmentName: string;
  tenant: string;
  clientID: string;
  schemaUpdateMode: "Synchronize" | "ForceSync";
}

/** A problem in deploy.json, located by text offset so editors can underline it. */
export interface DeployIssue {
  message: string;
  offset: number;
  length: number;
}

export interface DeployTargetEntry {
  index: number;
  /** Offset of the configuration object in the deploy.json text. */
  offset: number;
  length: number;
  configuration?: DeploymentConfiguration;
  issues: DeployIssue[];
  /** All issue messages joined, when the target is invalid. */
  error?: string;
}

export interface DeployTargetsDocument {
  /** File-level problems (syntax, missing "configurations"); no targets are returned then. */
  issues: DeployIssue[];
  error?: string;
  targets: DeployTargetEntry[];
}

const CONFIGURATION_PROPERTIES: ReadonlyArray<keyof DeploymentConfiguration> = [
  "name",
  "environmentType",
  "environmentName",
  "tenant",
  "clientID",
  "schemaUpdateMode"
];
const ENVIRONMENT_TYPES = ["Sandbox", "Production"] as const;
const SCHEMA_UPDATE_MODES = ["Synchronize", "ForceSync"] as const;
const GUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const MAX_SYNTAX_ERRORS = 5;

/** Strict parser for deployments: throws a readable error (with line number) for the first problem. */
export function parseDeployFile(text: string): DeploymentConfiguration[] {
  const document = parseDeployTargets(text);
  const fileIssue = document.issues[0];
  if (fileIssue) {
    throw new Error(`.vscode/deploy.json line ${lineOf(text, fileIssue.offset)}: ${fileIssue.message}`);
  }
  const invalid = document.targets.find((target) => !target.configuration);
  if (invalid) {
    const details = invalid.issues
      .map((issue) => `line ${lineOf(text, issue.offset)}: ${issue.message}`)
      .join("\n");
    throw new Error(`.vscode/deploy.json deploy target ${invalid.index + 1} is invalid:\n${details}`);
  }
  return document.targets.map((target) => target.configuration as DeploymentConfiguration);
}

/**
 * Parses deploy.json for editor features: keeps the location of every deploy target and reports
 * every problem with its exact location instead of failing on the first one.
 */
export function parseDeployTargets(text: string): DeployTargetsDocument {
  const errors: ParseError[] = [];
  const root = parseTree(text, errors, { allowTrailingComma: true });
  if (errors.length > 0 || !root) {
    const issues = errors.slice(0, MAX_SYNTAX_ERRORS).map((error) => ({
      message: `JSON syntax error: ${humanize(printParseErrorCode(error.error))}.`,
      offset: error.offset,
      length: Math.max(error.length, 1)
    }));
    return fileProblem(issues.length > 0 ? issues : [{ message: "deploy.json is empty.", offset: 0, length: 1 }]);
  }
  if (root.type !== "object") {
    return fileProblem([issueAt(root, "deploy.json must contain a JSON object.")]);
  }

  const configurations = findNodeAtLocation(root, ["configurations"]);
  if (!configurations) {
    return fileProblem([
      { message: 'Missing required property "configurations" (the list of deploy targets).', offset: root.offset, length: 1 }
    ]);
  }
  if (configurations.type !== "array") {
    return fileProblem([issueAt(configurations, '"configurations" must be an array of deploy targets.')]);
  }
  if (!configurations.children?.length) {
    return fileProblem([issueAt(configurations, '"configurations" must contain at least one deploy target.')]);
  }

  return {
    issues: [],
    targets: configurations.children.map((node, index) => {
      const { configuration, issues: unsorted } = validateTarget(node);
      const issues = [...unsorted].sort((left, right) => left.offset - right.offset);
      return {
        index,
        offset: node.offset,
        length: node.length,
        configuration,
        issues,
        error: issues.length > 0 ? issues.map((issue) => issue.message).join("\n") : undefined
      };
    })
  };
}

export function toAutomationSchemaSyncMode(
  schemaUpdateMode: DeploymentConfiguration["schemaUpdateMode"]
): "Add" | "Force Sync" {
  return schemaUpdateMode === "ForceSync" ? "Force Sync" : "Add";
}

export function deploymentLabel(configuration: DeploymentConfiguration): string {
  return configuration.environmentName;
}

export function deploymentDescription(configuration: DeploymentConfiguration): string {
  return `${configuration.name} · ${configuration.tenant}`;
}

function validateTarget(node: Node): { configuration?: DeploymentConfiguration; issues: DeployIssue[] } {
  if (node.type !== "object") {
    return { issues: [issueAt(node, "A deploy target must be a JSON object.")] };
  }

  const issues: DeployIssue[] = [];
  const values = new Map<string, Node>();
  for (const property of node.children ?? []) {
    const [keyNode, valueNode] = property.children ?? [];
    if (!keyNode || typeof keyNode.value !== "string") {
      continue;
    }
    const key = keyNode.value;
    if (!(CONFIGURATION_PROPERTIES as readonly string[]).includes(key)) {
      const suggestion = CONFIGURATION_PROPERTIES.find(
        (candidate) => candidate.toLocaleLowerCase() === key.toLocaleLowerCase()
      );
      issues.push(
        issueAt(
          keyNode,
          suggestion
            ? `Unknown property "${key}". Did you mean "${suggestion}"? Property names are case-sensitive.`
            : `Unknown property "${key}". Allowed: ${CONFIGURATION_PROPERTIES.map((name) => `"${name}"`).join(", ")}.`
        )
      );
    } else if (values.has(key)) {
      issues.push(issueAt(keyNode, `Duplicate property "${key}".`));
    } else if (valueNode) {
      values.set(key, valueNode);
    }
  }

  const missing = CONFIGURATION_PROPERTIES.filter((property) => !values.has(property));
  if (missing.length > 0) {
    issues.push({
      message:
        missing.length === 1
          ? `Missing required property "${missing[0]}".`
          : `Missing required properties: ${missing.map((property) => `"${property}"`).join(", ")}.`,
      offset: node.offset,
      length: 1
    });
  }

  const text = (property: keyof DeploymentConfiguration): string | undefined => {
    const valueNode = values.get(property);
    if (!valueNode) {
      return undefined;
    }
    if (valueNode.type !== "string" || String(valueNode.value).trim().length === 0) {
      issues.push(issueAt(valueNode, `"${property}" must be a non-empty string.`));
      return undefined;
    }
    return String(valueNode.value).trim();
  };

  const name = text("name");
  const environmentName = text("environmentName");
  const tenant = text("tenant");

  const clientID = text("clientID");
  if (clientID && !GUID_PATTERN.test(clientID)) {
    issues.push(
      issueAt(
        values.get("clientID") as Node,
        `"clientID" must be the Application (client) ID of the Entra app registration, a GUID like "00000000-0000-0000-0000-000000000000".`
      )
    );
  }

  const environmentTypeValue = text("environmentType");
  const environmentType = environmentTypeValue
    ? checkEnumValue(environmentTypeValue, ENVIRONMENT_TYPES, values.get("environmentType") as Node, issues, (value) =>
        value.toLocaleLowerCase() === "onprem"
          ? `environmentType "${value}" is not supported: BC Quick Deploy deploys to Business Central SaaS only. Use "Sandbox" or "Production".`
          : undefined
      )
    : undefined;

  const schemaUpdateModeValue = text("schemaUpdateMode");
  const schemaUpdateMode = schemaUpdateModeValue
    ? checkEnumValue(schemaUpdateModeValue, SCHEMA_UPDATE_MODES, values.get("schemaUpdateMode") as Node, issues, (value) =>
        value.toLocaleLowerCase() === "recreate"
          ? `schemaUpdateMode "${value}" is not supported by the Business Central SaaS Automation API. Use "Synchronize" or "ForceSync".`
          : undefined
      )
    : undefined;

  if (issues.length > 0 || !name || !environmentName || !tenant || !clientID || !environmentType || !schemaUpdateMode) {
    return { issues };
  }
  return {
    configuration: { name, environmentType, environmentName, tenant, clientID, schemaUpdateMode },
    issues
  };
}

function checkEnumValue<T extends string>(
  value: string,
  allowed: readonly T[],
  node: Node,
  issues: DeployIssue[],
  specialMessage: (value: string) => string | undefined
): T | undefined {
  const exact = allowed.find((candidate) => candidate === value);
  if (exact) {
    return exact;
  }
  const property = node.parent?.children?.[0]?.value as string;
  const caseInsensitive = allowed.find((candidate) => candidate.toLocaleLowerCase() === value.toLocaleLowerCase());
  issues.push(
    issueAt(
      node,
      specialMessage(value) ??
        (caseInsensitive
          ? `Invalid ${property} "${value}". Did you mean "${caseInsensitive}"? Values are case-sensitive.`
          : `Invalid ${property} "${value}". Use ${allowed.map((candidate) => `"${candidate}"`).join(" or ")}.`)
    )
  );
  return undefined;
}

function fileProblem(issues: DeployIssue[]): DeployTargetsDocument {
  return { issues, error: issues.map((issue) => issue.message).join("\n"), targets: [] };
}

function issueAt(node: Node, message: string): DeployIssue {
  return { message, offset: node.offset, length: Math.max(node.length, 1) };
}

function humanize(code: string): string {
  const words = code.replace(/([a-z])([A-Z])/g, "$1 $2").toLocaleLowerCase();
  return words.charAt(0).toLocaleUpperCase() + words.slice(1);
}

function lineOf(text: string, offset: number): number {
  let line = 1;
  for (let index = 0; index < offset && index < text.length; index += 1) {
    if (text.charCodeAt(index) === 10) {
      line += 1;
    }
  }
  return line;
}
