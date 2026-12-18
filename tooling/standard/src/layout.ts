import { join } from "node:path";

export const STANDARD_DIR = "tooling/standard";
export const ENTRY = "tooling/check.ts";
export const RELEASE_FILE = `${STANDARD_DIR}/release.json`;
export const TOOLS_FILE = `${STANDARD_DIR}/tools.json`;
export const PROFILE_FILE = "tooling/profile.json";
export const WORKFLOW_FILE = ".github/workflows/tooling.yml";
export const REUSABLE_WORKFLOW = ".github/workflows/tooling.yml";
export const REPAIR_SOCKET = "/run/jaysues-tooling/repair.sock";
export const REPAIR_HEADLINE = "style: apply standard formatting";
export const PROVISIONED_HOME = "/opt/jaysues-tooling";

export const GENERATED = {
  biome: "biome.json",
  ruff: "ruff.toml",
  prettier: "tooling/config/prettier.json",
  markdownlint: "tooling/config/.markdownlint-cli2.jsonc",
  commitlint: "tooling/config/commitlint.json",
} as const;

export const CONFIG_PATHS = [
  ENTRY,
  `${STANDARD_DIR}/`,
  PROFILE_FILE,
  "tooling/config/",
  WORKFLOW_FILE,
  GENERATED.biome,
  GENERATED.ruff,
];

export const BUILTIN_EXCLUDE = [
  ENTRY,
  `${STANDARD_DIR}/**`,
  "tooling/config/**",
  PROFILE_FILE,
  WORKFLOW_FILE,
  GENERATED.biome,
  GENERATED.ruff,
];

export const isConfigPath = (path: string) =>
  CONFIG_PATHS.some((entry) => (entry.endsWith("/") ? path.startsWith(entry) : path === entry));

export const standardPath = (root: string, ...parts: string[]) => join(root, STANDARD_DIR, ...parts);
