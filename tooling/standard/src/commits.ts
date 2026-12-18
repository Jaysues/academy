import { readFileSync } from "node:fs";
import { join } from "node:path";
import { GENERATED } from "./layout.ts";
import type { Finding } from "./runner.ts";
import { npmModule, type Toolbox } from "./tools.ts";

type Rules = Record<string, unknown>;

export async function commitLinter(root: string, toolbox: Toolbox) {
  const lint = (await import(join(npmModule(toolbox, "@commitlint/lint"), "lib/lint.js"))).default;
  const conventional = (await import(join(npmModule(toolbox, "@commitlint/config-conventional"), "lib/index.js")))
    .default as { rules: Rules };
  const preset = await (
    await import(join(npmModule(toolbox, "conventional-changelog-conventionalcommits"), "src/index.js"))
  ).default();
  const local = JSON.parse(readFileSync(join(root, GENERATED.commitlint), "utf8")) as { rules?: Rules };
  const rules = { ...conventional.rules, ...local.rules };
  return async (message: string, label: string): Promise<Finding[]> => {
    const result = await lint(message, rules, { parserOpts: preset.parser });
    return result.errors.map((error: { name: string; message: string }) => ({
      path: label,
      rule: `commitlint/${error.name}`,
      message: error.message,
    }));
  };
}

export const stripComments = (message: string) =>
  message
    .split("\n")
    .filter((line) => !line.startsWith("#"))
    .join("\n")
    .trim();
