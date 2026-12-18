import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { commitLinter, stripComments } from "./commits.ts";
import { classify } from "./files.ts";
import { git, isRegular, parseIndex } from "./git.ts";
import { standardPath } from "./layout.ts";
import { loadProfile } from "./profile.ts";
import { exec, type Finding, formatText } from "./runner.ts";
import { ensureTools } from "./tools.ts";

export const HOOKS = ["pre-commit", "commit-msg"] as const;

export function installHooks(root: string) {
  const hooksDir = resolve(root, git(root, ["rev-parse", "--git-path", "hooks"]).trim());
  mkdirSync(hooksDir, { recursive: true });
  const report: string[] = [];
  for (const name of HOOKS) {
    const shim = readFileSync(standardPath(root, "hooks", name), "utf8");
    const target = join(hooksDir, name);
    const local = `${target}.local`;
    if (existsSync(target) && readFileSync(target, "utf8") === shim) {
      report.push(`${name}: already installed`);
      continue;
    }
    if (existsSync(target)) {
      if (existsSync(local)) throw new Error(`${target} and ${local} both exist; merge them by hand first`);
      renameSync(target, local);
      report.push(`${name}: kept the existing hook as ${name}.local, which runs after the standard one`);
    }
    writeFileSync(target, shim);
    chmodSync(target, 0o755);
    report.push(`${name}: installed in ${hooksDir}`);
  }
  return report;
}

const blob = (root: string, object: string) => git(root, ["cat-file", "blob", object]);

function mergeWorking(working: string, base: string, formatted: string): string | undefined {
  const dir = mkdtempSync(join(tmpdir(), "tooling-merge-"));
  try {
    const files: [string, string][] = [
      [join(dir, "working"), working],
      [join(dir, "base"), base],
      [join(dir, "formatted"), formatted],
    ];
    for (const [path, text] of files) writeFileSync(path, text);
    const result = exec(["git", "merge-file", "-p", ...files.map(([path]) => path)], dir);
    return result.exitCode === 0 ? result.stdout : undefined;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

export type PreCommitReport = { formatted: string[]; skipped: Finding[] };

export async function preCommit(root: string): Promise<PreCommitReport> {
  const staged = git(root, ["diff", "--cached", "--name-only", "-z", "--diff-filter=ACMR"]).split("\0").filter(Boolean);
  const report: PreCommitReport = { formatted: [], skipped: [] };
  if (staged.length === 0) return report;
  const profile = loadProfile(root);
  const entries = parseIndex(git(root, ["--literal-pathspecs", "ls-files", "-s", "-z", "--", ...staged])).filter((e) =>
    isRegular(e.mode),
  );
  const indexed = entries.map((entry) => ({ ...entry, content: blob(root, entry.object) }));
  const sources = classify(
    indexed.map(({ path, content }) => ({ path, content })),
    profile.exclude,
    profile.languages,
  );
  if (sources.length === 0) return report;
  const toolbox = await ensureTools(root, false);
  const byPath = new Map(indexed.map((entry) => [entry.path, entry]));
  for (const source of sources) {
    const entry = byPath.get(source.path);
    if (!entry) continue;
    const original = entry.content;
    const formatted = formatText(root, toolbox, source, original);
    if (typeof formatted !== "string") {
      report.skipped.push({ ...formatted, path: source.path });
      continue;
    }
    if (formatted === original) continue;
    const workingPath = join(root, source.path);
    const working = existsSync(workingPath) ? readFileSync(workingPath, "utf8") : undefined;
    let nextWorking: string | undefined;
    if (working !== undefined && working !== original) {
      nextWorking = mergeWorking(working, original, formatted);
      if (nextWorking === undefined) {
        const whole = formatText(root, toolbox, source, working);
        if (typeof whole === "string") nextWorking = whole;
      }
      if (nextWorking === undefined) {
        report.skipped.push({
          path: source.path,
          rule: "pre-commit/unstaged-overlap",
          message:
            "left unformatted: unstaged edits overlap the formatting; CI's repair or bun tooling/check.ts format will fix it",
        });
        continue;
      }
    } else if (working !== undefined) {
      nextWorking = formatted;
    }
    const object = git(root, ["hash-object", "-w", "--no-filters", "--stdin"], formatted).trim();
    git(root, ["update-index", "--cacheinfo", `${entry.mode},${object},${source.path}`]);
    if (nextWorking !== undefined) {
      const mode = statSync(workingPath).mode;
      writeFileSync(workingPath, nextWorking);
      chmodSync(workingPath, mode & 0o7777);
    }
    report.formatted.push(source.path);
  }
  return report;
}

export async function commitMsg(root: string, file: string): Promise<Finding[]> {
  const message = stripComments(readFileSync(file, "utf8"));
  if (message === "" || /^(Merge |Revert "|fixup! |squash! |amend! )/.test(message)) return [];
  const toolbox = await ensureTools(root, false);
  const lint = await commitLinter(root, toolbox);
  return lint(message, "commit message");
}
