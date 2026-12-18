import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { classify } from "./files.ts";
import { GENERATED, isConfigPath, PROFILE_FILE, RELEASE_FILE, REPAIR_HEADLINE } from "./layout.ts";
import { type Profile, parseProfile } from "./profile.ts";
import { formatText } from "./runner.ts";
import type { Toolbox } from "./tools.ts";

type PullRequest = {
  state: string;
  head: { sha: string; ref: string; repo?: { full_name?: string } | null };
  base: { sha: string; repo?: { default_branch?: string } };
};
type TreeItem = { path: string; mode: string; type: string; sha: string };
type Tree = { truncated?: boolean; tree: TreeItem[] };

export type Api = {
  get: <T>(path: string) => Promise<T>;
  post: <T>(path: string, body: unknown) => Promise<T>;
  patch: (path: string, body: unknown) => Promise<{ ok: boolean; status: number }>;
};

export type RepairRequest = { repository: string; pullRequest: number; head: string };
export type RepairResult = { outcome: "repaired" | "clean" | "refused" | "abandoned"; detail: string; commit?: string };

export type Formatter = (
  configRoot: string,
  source: Parameters<typeof formatText>[2],
  text: string,
) => ReturnType<typeof formatText>;

const MAX_FILES = 300;
const decoder = new TextDecoder("utf-8", { fatal: true });

const decode = (base64: string) => {
  try {
    return decoder.decode(Buffer.from(base64, "base64"));
  } catch {
    return undefined;
  }
};

export function githubApi(token: string, base = "https://api.github.com"): Api {
  const headers = {
    authorization: `Bearer ${token}`,
    accept: "application/vnd.github+json",
    "x-github-api-version": "2022-11-28",
    "content-type": "application/json",
  };
  const call = async (method: string, path: string, body?: unknown) => {
    const response = await fetch(`${base}${path}`, {
      method,
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    return response;
  };
  return {
    get: async (path) => {
      const response = await call("GET", path);
      if (!response.ok) throw new Error(`GET ${path}: HTTP ${response.status}`);
      return response.json();
    },
    post: async (path, body) => {
      const response = await call("POST", path, body);
      if (!response.ok) throw new Error(`POST ${path}: HTTP ${response.status}`);
      return response.json();
    },
    patch: async (path, body) => {
      const response = await call("PATCH", path, body);
      return { ok: response.ok, status: response.status };
    },
  };
}

export const toolFormatter =
  (toolbox: Toolbox): Formatter =>
  (configRoot, source, text) =>
    formatText(configRoot, toolbox, source, text);

const refused = (detail: string): RepairResult => ({ outcome: "refused", detail });

export async function repair(
  api: Api,
  request: RepairRequest,
  ownRelease: string,
  format: Formatter,
): Promise<RepairResult> {
  const repo = `/repos/${request.repository}`;
  const pr = await api.get<PullRequest>(`${repo}/pulls/${request.pullRequest}`);
  if (pr.state !== "open") return refused("the pull request is not open");
  if (pr.head.repo?.full_name !== request.repository) return refused("the pull request comes from a fork");
  if (pr.head.sha !== request.head)
    return { outcome: "abandoned", detail: "the pull request moved past the requested head" };
  if (pr.head.ref === pr.base.repo?.default_branch) return refused("the head is the default branch");
  const headCommit = await api.get<{ message: string; tree: { sha: string } }>(`${repo}/git/commits/${request.head}`);
  if (String(headCommit.message).split("\n", 1)[0] === REPAIR_HEADLINE) {
    return refused("the head is already a formatting repair; the check must pass without a second write");
  }
  const compare = await api.get<{ files: { filename: string; status: string }[]; merge_base_commit: { sha: string } }>(
    `${repo}/compare/${pr.base.sha}...${request.head}`,
  );
  const files = compare.files as { filename: string; status: string }[];
  if (files.length >= MAX_FILES) return refused(`the pull request changes ${MAX_FILES} or more files`);
  const config = files.find((file) => isConfigPath(file.filename));
  if (config) return refused(`the pull request changes tooling configuration (${config.filename})`);
  const mergeBase = compare.merge_base_commit.sha as string;
  const baseTree = await api.get<Tree>(`${repo}/git/trees/${mergeBase}?recursive=1`);
  const headTree = await api.get<Tree>(`${repo}/git/trees/${headCommit.tree.sha}?recursive=1`);
  if (baseTree.truncated || headTree.truncated)
    return refused("the repository tree is too large to read in one request");
  const entry = (tree: Tree, path: string) => tree.tree.find((item) => item.path === path);
  const readBlob = async (sha: string) =>
    decode((await api.get<{ content: string }>(`${repo}/git/blobs/${sha}`)).content);
  const releaseEntry = entry(baseTree, RELEASE_FILE);
  const baseRelease = releaseEntry ? await readBlob(releaseEntry.sha) : undefined;
  if (!baseRelease) return refused("the base branch has no tooling release");
  if ((JSON.parse(baseRelease) as { version: string }).version !== ownRelease) {
    return refused("the base branch pins a different tooling release than this repairer runs");
  }
  const profileEntry = entry(baseTree, PROFILE_FILE);
  const profileText = profileEntry ? await readBlob(profileEntry.sha) : undefined;
  if (!profileText) return refused(`the base branch has no ${PROFILE_FILE}`);
  let profile: Profile;
  try {
    profile = parseProfile(profileText);
  } catch (error) {
    return refused((error as Error).message);
  }
  const scratch = mkdtempSync(join(tmpdir(), "tooling-repair-"));
  try {
    for (const path of Object.values(GENERATED)) {
      const item = entry(baseTree, path);
      if (!item) continue;
      const text = await readBlob(item.sha);
      if (text === undefined) return refused(`${path} on the base branch is not text`);
      mkdirSync(dirname(join(scratch, path)), { recursive: true });
      writeFileSync(join(scratch, path), text);
    }
    const candidates: { path: string; mode: string; text: string }[] = [];
    for (const file of files) {
      if (file.status === "removed") continue;
      const item = entry(headTree, file.filename);
      if (item?.type !== "blob" || (item.mode !== "100644" && item.mode !== "100755")) continue;
      const text = await readBlob(item.sha);
      if (text !== undefined) candidates.push({ path: file.filename, mode: item.mode, text });
    }
    const sources = classify(
      candidates.map(({ path, text }) => ({ path, content: text })),
      profile.exclude,
      profile.languages,
    );
    const changes: { path: string; mode: string; content: string }[] = [];
    for (const source of sources) {
      const candidate = candidates.find((item) => item.path === source.path);
      if (!candidate) continue;
      const once = format(scratch, source, candidate.text);
      if (typeof once !== "string") return refused(`${source.path}: ${once.message}`);
      const twice = format(scratch, source, once);
      if (twice !== once) return refused(`${source.path}: a second formatting pass changes it again`);
      if (once !== candidate.text) changes.push({ path: source.path, mode: candidate.mode, content: once });
    }
    if (changes.length === 0) return { outcome: "clean", detail: "every changed file is already formatted" };
    const tree = await api.post<{ sha: string }>(`${repo}/git/trees`, {
      base_tree: headCommit.tree.sha,
      tree: changes.map((change) => ({ path: change.path, mode: change.mode, type: "blob", content: change.content })),
    });
    const message = `${REPAIR_HEADLINE}\n\n${changes.map((change) => `- ${change.path}`).join("\n")}\n`;
    const commit = await api.post<{ sha: string }>(`${repo}/git/commits`, {
      message,
      tree: tree.sha,
      parents: [request.head],
    });
    const current = await api.get<PullRequest>(`${repo}/pulls/${request.pullRequest}`);
    if (current.state !== "open" || current.head.sha !== request.head) {
      return { outcome: "abandoned", detail: "the pull request changed while the repair was prepared" };
    }
    const update = await api.patch(
      `${repo}/git/refs/heads/${String(pr.head.ref).split("/").map(encodeURIComponent).join("/")}`,
      {
        sha: commit.sha,
        force: false,
      },
    );
    if (!update.ok)
      return { outcome: "abandoned", detail: `the branch moved before the repair landed (HTTP ${update.status})` };
    return { outcome: "repaired", detail: `formatted ${changes.length} file(s)`, commit: commit.sha };
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

export const readOwnRelease = (root: string) =>
  (JSON.parse(readFileSync(join(root, RELEASE_FILE), "utf8")) as { version: string }).version;
