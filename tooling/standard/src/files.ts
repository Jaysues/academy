import { Glob } from "bun";
import { BUILTIN_EXCLUDE } from "./layout.ts";
import type { Language } from "./profile.ts";

export type Kind = "biome" | "python" | "shell" | "yaml" | "markdown";

const EXTENSIONS: Record<string, Kind> = {
  ts: "biome",
  tsx: "biome",
  mts: "biome",
  cts: "biome",
  js: "biome",
  jsx: "biome",
  mjs: "biome",
  cjs: "biome",
  json: "biome",
  jsonc: "biome",
  css: "biome",
  py: "python",
  pyi: "python",
  sh: "shell",
  bash: "shell",
  yml: "yaml",
  yaml: "yaml",
  md: "markdown",
};

const SHELL_SHEBANG = /^#!\s*(?:\/usr\/bin\/env\s+(?:-S\s+)?)?(?:\/\S*\/)?(?:ba)?sh(?:\s|$)/;
const PYTHON_SHEBANG = /^#!\s*(?:\/usr\/bin\/env\s+(?:-S\s+)?)?(?:\/\S*\/)?python3?(?:\s|$)/;
const ENCRYPTED = [/^kind:\s*SealedSecret\s*$/m, /^sops:\s*$/m, /ENC\[AES256_GCM,/, /^-----BEGIN PGP MESSAGE-----/m];

export const extensionOf = (path: string) => {
  const name = path.slice(path.lastIndexOf("/") + 1);
  const dot = name.lastIndexOf(".");
  return dot > 0 ? name.slice(dot + 1).toLowerCase() : "";
};

export function kindOf(path: string, content: string): Kind | undefined {
  const byExtension = EXTENSIONS[extensionOf(path)];
  if (byExtension) return byExtension;
  if (extensionOf(path) !== "") return undefined;
  const first = content.split("\n", 1)[0] ?? "";
  if (SHELL_SHEBANG.test(first)) return "shell";
  if (PYTHON_SHEBANG.test(first)) return "python";
  return undefined;
}

export const isWorkflow = (path: string) => /^\.github\/workflows\/[^/]+\.ya?ml$/.test(path);

export const isEncrypted = (content: string) => ENCRYPTED.some((pattern) => pattern.test(content));

export const languageOf = (kind: Kind): Language => kind;

export function excluder(patterns: readonly string[]) {
  const globs = patterns.map((pattern) => new Glob(pattern));
  return (path: string) => globs.some((glob) => glob.match(path));
}

export type Source = { path: string; kind: Kind; workflow: boolean };

export function classify(
  entries: readonly { path: string; content: string }[],
  exclude: readonly string[],
  languages: readonly Language[],
): Source[] {
  const excluded = excluder([...BUILTIN_EXCLUDE, ...exclude]);
  const sources: Source[] = [];
  for (const { path, content } of entries) {
    if (excluded(path) || isEncrypted(content)) continue;
    const kind = kindOf(path, content);
    if (!kind || !languages.includes(languageOf(kind))) continue;
    sources.push({ path, kind, workflow: languages.includes("workflows") && isWorkflow(path) });
  }
  return sources;
}

export function missingLanguages(sources: readonly Source[], languages: readonly Language[]): Language[] {
  return languages.filter((language) =>
    language === "workflows" ? !sources.some((source) => source.workflow) : !sources.some((s) => s.kind === language),
  );
}
