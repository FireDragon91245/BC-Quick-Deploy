import { parse, type ParseError, printParseErrorCode } from "jsonc-parser";

export interface DeploymentConfiguration {
  name: string;
  tenant: string;
  environmentName: string;
  startupCompany: string;
  environmentType?: string;
  schemaUpdateMode?: string;
}

interface DeployFile {
  version?: unknown;
  configurations?: unknown;
}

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

  const deployFile = parsed as DeployFile;
  if (!Array.isArray(deployFile.configurations) || deployFile.configurations.length === 0) {
    throw new Error(".vscode/deploy.json must contain at least one configuration.");
  }

  return deployFile.configurations.map((value, index) => parseConfiguration(value, index));
}

export function toAutomationSchemaSyncMode(schemaUpdateMode: string | undefined): "Add" | "Force Sync" {
  switch (schemaUpdateMode?.toLocaleLowerCase()) {
    case undefined:
    case "synchronize":
    case "add":
      return "Add";
    case "forcesync":
    case "force sync":
      return "Force Sync";
    case "recreate":
      throw new Error(
        'schemaUpdateMode "Recreate" is not supported by the Business Central SaaS Automation API.'
      );
    default:
      throw new Error(
        `Unsupported schemaUpdateMode "${schemaUpdateMode}". Use "Synchronize" or "ForceSync".`
      );
  }
}

export function deploymentLabel(configuration: DeploymentConfiguration): string {
  return `${configuration.environmentName} — ${configuration.startupCompany}`;
}

export function deploymentDescription(configuration: DeploymentConfiguration): string {
  return `${configuration.name} · ${configuration.tenant}`;
}

function parseConfiguration(value: unknown, index: number): DeploymentConfiguration {
  if (!isRecord(value)) {
    throw new Error(`deploy.json configuration ${index + 1} must be an object.`);
  }

  const environmentType = optionalString(value, "environmentType");
  if (environmentType?.toLowerCase() === "onprem") {
    throw new Error(`deploy.json configuration "${displayName(value, index)}" is on-premises; BC Quick Deploy supports SaaS only.`);
  }

  return {
    name: optionalString(value, "name") ?? `Configuration ${index + 1}`,
    tenant: requiredString(value, "tenant", index),
    environmentName: requiredString(value, "environmentName", index),
    startupCompany: requiredString(value, "startupCompany", index),
    environmentType,
    schemaUpdateMode: optionalString(value, "schemaUpdateMode")
  };
}

function requiredString(record: Record<string, unknown>, property: string, index: number): string {
  const value = optionalString(record, property);
  if (!value) {
    throw new Error(`deploy.json configuration ${index + 1} requires a non-empty "${property}" property.`);
  }
  return value;
}

function optionalString(record: Record<string, unknown>, property: string): string | undefined {
  const value = record[property];
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : undefined;
}

function displayName(record: Record<string, unknown>, index: number): string {
  return optionalString(record, "name") ?? `${index + 1}`;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
