import { applyEdits, modify, parse, type ParseError, printParseErrorCode } from "jsonc-parser";

export type IncrementKind = "build" | "patch" | "minor" | "major";

export interface AppManifest {
  id: string;
  name: string;
  publisher: string;
  version: string;
}

export interface VersionUpdate {
  originalText: string;
  updatedText: string;
  originalVersion: string;
  newVersion: string;
  manifest: AppManifest;
}

export function incrementVersion(version: string, kind: IncrementKind): string {
  const match = /^(\d+)\.(\d+)\.(\d+)\.(\d+)$/.exec(version);
  if (!match) {
    throw new Error(`app.json version must contain four numeric parts, but found "${version}".`);
  }

  const parts = match.slice(1).map((part) => Number(part));
  if (parts.some((part) => !Number.isSafeInteger(part))) {
    throw new Error(`app.json version contains a number outside JavaScript's safe integer range: "${version}".`);
  }

  let [major, minor, patch, build] = parts as [number, number, number, number];
  switch (kind) {
    case "build":
      build += 1;
      break;
    case "patch":
      patch += 1;
      build = 0;
      break;
    case "minor":
      minor += 1;
      patch = 0;
      build = 0;
      break;
    case "major":
      major += 1;
      minor = 0;
      patch = 0;
      build = 0;
      break;
  }

  if ([major, minor, patch, build].some((part) => !Number.isSafeInteger(part))) {
    throw new Error(`Incrementing "${version}" would exceed JavaScript's safe integer range.`);
  }

  return `${major}.${minor}.${patch}.${build}`;
}

export function compareVersions(left: string, right: string): number {
  const leftParts = parseVersionParts(left);
  const rightParts = parseVersionParts(right);
  for (let index = 0; index < Math.max(leftParts.length, rightParts.length); index += 1) {
    const difference = (leftParts[index] ?? 0) - (rightParts[index] ?? 0);
    if (difference !== 0) {
      return Math.sign(difference);
    }
  }
  return 0;
}

export function readAppManifest(text: string): AppManifest {
  const parsed = parseManifestObject(text);
  return {
    id: requireString(parsed, "id"),
    name: requireString(parsed, "name"),
    publisher: requireString(parsed, "publisher"),
    version: requireString(parsed, "version")
  };
}

export function updateAppManifest(text: string, kind: IncrementKind): VersionUpdate {
  const { id, name, publisher, version: originalVersion } = readAppManifest(text);
  const newVersion = incrementVersion(originalVersion, kind);
  const eol = text.includes("\r\n") ? "\r\n" : "\n";
  const insertSpaces = !/^\t+/m.test(text);
  const tabSize = detectIndentSize(text);
  const edits = modify(text, ["version"], newVersion, {
    formattingOptions: { insertSpaces, tabSize, eol }
  });
  if (edits.length === 0) {
    throw new Error("Could not update the version property in app.json.");
  }

  return {
    originalText: text,
    updatedText: applyEdits(text, edits),
    originalVersion,
    newVersion,
    manifest: { id, name, publisher, version: newVersion }
  };
}

function parseManifestObject(text: string): Record<string, unknown> {
  const errors: ParseError[] = [];
  const parsed: unknown = parse(text, errors, { allowTrailingComma: true });
  if (errors.length > 0) {
    const firstError = errors[0] as ParseError;
    throw new Error(
      `Cannot parse app.json: ${printParseErrorCode(firstError.error)} at offset ${firstError.offset}.`
    );
  }
  if (!isRecord(parsed)) {
    throw new Error("app.json must contain a JSON object.");
  }
  return parsed;
}

function parseVersionParts(version: string): number[] {
  const parts = version.trim().split(".").map((part) => Number(part));
  if (parts.length === 0 || parts.some((part) => !Number.isSafeInteger(part) || part < 0)) {
    throw new Error(`"${version}" is not a valid version number.`);
  }
  return parts;
}

function detectIndentSize(text: string): number {
  const match = /^( +)"/m.exec(text);
  return match?.[1]?.length ?? 2;
}

function requireString(record: Record<string, unknown>, property: string): string {
  const value = record[property];
  if (typeof value !== "string" || value.trim().length === 0) {
    throw new Error(`app.json property "${property}" must be a non-empty string.`);
  }
  return value;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
