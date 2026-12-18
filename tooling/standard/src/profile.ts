import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { GENERATED, PROFILE_FILE, standardPath } from "./layout.ts";

export const LANGUAGES = ["biome", "python", "shell", "yaml", "markdown", "workflows"] as const;
export type Language = (typeof LANGUAGES)[number];

export type Command = { name: string; argv: string[] };

export type Profile = {
  languages: Language[];
  exclude: string[];
  overrides: Partial<Record<keyof typeof GENERATED, Record<string, unknown>>>;
  commands: Command[];
};

type Json = null | boolean | number | string | Json[] | { [key: string]: Json };

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

export function merge(base: unknown, override: unknown): unknown {
  if (!isObject(base) || !isObject(override)) return override === undefined ? base : override;
  const out: Record<string, unknown> = { ...base };
  for (const [key, value] of Object.entries(override)) {
    out[key] = value === null ? undefined : merge(base[key], value);
    if (out[key] === undefined) delete out[key];
  }
  return out;
}

export function parseProfile(text: string): Profile {
  const raw = JSON.parse(text) as Record<string, unknown>;
  const known = new Set(["languages", "exclude", "overrides", "commands"]);
  for (const key of Object.keys(raw)) if (!known.has(key)) throw new Error(`${PROFILE_FILE}: unknown key ${key}`);
  const languages = (raw.languages ?? []) as string[];
  for (const language of languages) {
    if (!(LANGUAGES as readonly string[]).includes(language)) {
      throw new Error(`${PROFILE_FILE}: unknown language ${language} (known: ${LANGUAGES.join(", ")})`);
    }
  }
  const overrides = (raw.overrides ?? {}) as Profile["overrides"];
  for (const key of Object.keys(overrides)) {
    if (!(key in GENERATED)) throw new Error(`${PROFILE_FILE}: unknown override ${key}`);
  }
  const commands = (raw.commands ?? []) as Command[];
  for (const command of commands) {
    if (typeof command.name !== "string" || !Array.isArray(command.argv) || command.argv.length === 0) {
      throw new Error(`${PROFILE_FILE}: each command needs a name and a non-empty argv`);
    }
  }
  return { languages: languages as Language[], exclude: (raw.exclude ?? []) as string[], overrides, commands };
}

export function loadProfile(root: string): Profile {
  const path = join(root, PROFILE_FILE);
  if (!existsSync(path))
    throw new Error(`${PROFILE_FILE} is missing; run bun tooling/check.ts sync from agent-workflow`);
  return parseProfile(readFileSync(path, "utf8"));
}

const tomlKey = (key: string) => (/^[A-Za-z0-9_-]+$/.test(key) ? key : JSON.stringify(key));

const tomlValue = (value: unknown): string => {
  if (Array.isArray(value)) return `[${value.map(tomlValue).join(", ")}]`;
  if (typeof value === "string") return JSON.stringify(value);
  if (typeof value === "number" || typeof value === "boolean") return String(value);
  if (isObject(value)) {
    return `{ ${Object.entries(value)
      .map(([key, inner]) => `${tomlKey(key)} = ${tomlValue(inner)}`)
      .join(", ")} }`;
  }
  throw new Error(`cannot write ${JSON.stringify(value)} as TOML`);
};

export function toToml(document: Record<string, unknown>, path: string[] = []): string {
  const scalars: string[] = [];
  const tables: string[] = [];
  for (const [key, value] of Object.entries(document)) {
    if (isObject(value)) tables.push(toToml(value, [...path, key]));
    else scalars.push(`${tomlKey(key)} = ${tomlValue(value)}`);
  }
  const header = path.length > 0 && scalars.length > 0 ? `[${path.map(tomlKey).join(".")}]\n` : "";
  const body = scalars.length > 0 ? `${header}${scalars.join("\n")}\n` : "";
  return [body, ...tables].filter(Boolean).join("\n");
}

const readBase = (root: string, name: string) =>
  JSON.parse(readFileSync(standardPath(root, "config", name), "utf8")) as Record<string, unknown>;

const json = (value: unknown) => `${JSON.stringify(value as Json, null, 2)}\n`;

export function generatedConfigs(root: string, profile: Profile): Map<string, string> {
  const files = new Map<string, string>();
  const has = (language: Language) => profile.languages.includes(language);
  const merged = (tool: keyof typeof GENERATED, base: string) => merge(readBase(root, base), profile.overrides[tool]);
  if (has("biome")) files.set(GENERATED.biome, json(merged("biome", "biome.base.json")));
  if (has("python")) files.set(GENERATED.ruff, toToml(merged("ruff", "ruff.base.json") as Record<string, unknown>));
  if (has("yaml") || has("markdown")) files.set(GENERATED.prettier, json(merged("prettier", "prettier.base.json")));
  if (has("markdown")) files.set(GENERATED.markdownlint, json(merged("markdownlint", "markdownlint.base.json")));
  files.set(GENERATED.commitlint, json(merged("commitlint", "commitlint.base.json")));
  return files;
}
