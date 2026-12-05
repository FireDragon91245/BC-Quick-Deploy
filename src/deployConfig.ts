import { parse, type ParseError, printParseErrorCode } from "jsonc-parser";

export interface DeploymentConfiguration {
  name: string;
  environmentType: "Sandbox" | "Production";
  environmentName: string;
  tenant: string;
  clientID: string;
  schemaUpdateMode: "Synchronize" | "ForceSync";
}

const CONFIGURATION_PROPERTIES: ReadonlyArray<keyof DeploymentConfiguration> = [
  "name",
  "environmentType",
  "environmentName",
  "tenant",
  "clientID",
  "schemaUpdateMode"
];

export function parseDeployFile(text: string): DeploymentConfiguration[] {
  const errors: ParseError[] = [];
  const parsed: unknown = parse(text, errors, { allowTrailingComma: true });
  if (errors.length > 0) {
    const firstError = errors[0] as ParseError;
    throw new Error(
      `Cannot parse .vscode/deploy.json: ${printParseErrorCode(firstError.error)} at offset ${firstError.offset}.`
    );
  }
  if (!isRecord(parsed)) {
    throw new Error(".vscode/deploy.json must contain a JSON object.");
  }

  const configurations = parsed.configurations;
  if (!Array.isArray(configurations) || configurations.length === 0) {
    throw new Error(".vscode/deploy.json must contain at least one configuration.");
  }

  return configurations.map((value, index) => parseConfiguration(value, index));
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

function parseConfiguration(value: unknown, index: number): DeploymentConfiguration {
  if (!isRecord(value)) {
    throw new Error(`deploy.json configuration ${index + 1} must be an object.`);
  }

  const unknownProperties = Object.keys(value).filter(
    (property) => !(CONFIGURATION_PROPERTIES as readonly string[]).includes(property)
  );
  if (unknownProperties.length > 0) {
    throw new Error(
      `deploy.json configuration ${index + 1} has unsupported properties: ` +
        `${unknownProperties.map((property) => `"${property}"`).join(", ")}. ` +
        `Allowed: ${CONFIGURATION_PROPERTIES.map((property) => `"${property}"`).join(", ")}.`
    );
  }

  const environmentType = requiredString(value, "environmentType", index);
  if (environmentType !== "Sandbox" && environmentType !== "Production") {
    throw new Error(
      `deploy.json configuration ${index + 1} has unsupported environmentType "${environmentType}". ` +
        'Use "Sandbox" or "Production"; BC Quick Deploy supports SaaS only.'
    );
  }

  const schemaUpdateMode = requiredString(value, "schemaUpdateMode", index);
  if (schemaUpdateMode === "Recreate") {
    throw new Error(
      'schemaUpdateMode "Recreate" is not supported by the Business Central SaaS Automation API.'
    );
  }
  if (schemaUpdateMode !== "Synchronize" && schemaUpdateMode !== "ForceSync") {
    throw new Error(
      `deploy.json configuration ${index + 1} has unsupported schemaUpdateMode "${schemaUpdateMode}". ` +
        'Use "Synchronize" or "ForceSync".'
    );
  }

  return {
    name: requiredString(value, "name", index),
    environmentType,
    environmentName: requiredString(value, "environmentName", index),
    tenant: requiredString(value, "tenant", index),
    clientID: requiredString(value, "clientID", index),
    schemaUpdateMode
  };
}

function requiredString(record: Record<string, unknown>, property: string, index: number): string {
  const value = record[property];
  if (typeof value !== "string" || value.trim().length === 0) {
    throw new Error(`deploy.json configuration ${index + 1} requires a non-empty "${property}" property.`);
  }
  return value.trim();
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
