import { exec } from "./runner.ts";

export function git(root: string, args: string[], stdin?: string) {
  const result = exec(["git", ...args], root, stdin);
  if (result.exitCode !== 0) throw new Error(`git ${args.join(" ")} failed: ${result.stderr.trim()}`);
  return result.stdout;
}

export type Entry = { mode: string; object: string; path: string };

export function parseIndex(output: string): Entry[] {
  return output
    .split("\0")
    .filter(Boolean)
    .map((record) => {
      const tab = record.indexOf("\t");
      const [mode = "", object = ""] = record.slice(0, tab).split(" ");
      return { mode, object, path: record.slice(tab + 1) };
    });
}

export const isRegular = (mode: string) => mode === "100644" || mode === "100755";

export const trackedFiles = (root: string) =>
  parseIndex(git(root, ["ls-files", "-s", "-z"])).filter((entry) => isRegular(entry.mode));

export function changedPaths(root: string, base: string, head: string): string[] {
  const mergeBase = git(root, ["merge-base", base, head]).trim();
  return git(root, ["diff", "--name-only", "-z", "--no-renames", "--diff-filter=ACMRT", mergeBase, head])
    .split("\0")
    .filter(Boolean);
}

export const commitsBetween = (root: string, base: string, head: string) =>
  git(root, ["rev-list", "--no-merges", "--reverse", `${base}..${head}`])
    .split("\n")
    .filter(Boolean);

export const commitMessage = (root: string, sha: string) => git(root, ["log", "-1", "--format=%B", sha]);
