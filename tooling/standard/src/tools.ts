import { createHash } from "node:crypto";
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { PROVISIONED_HOME, standardPath, TOOLS_FILE } from "./layout.ts";

export type BinaryTool = "ruff" | "shfmt" | "shellcheck" | "actionlint" | "lychee";
export type NpmTool = "biome" | "prettier" | "markdownlint";

type Asset = { url: string; sha256: string; member?: string; binarySha256: string };
type Pins = { bun: string; binaries: Record<BinaryTool, { version: string; platforms: Record<string, Asset> }> };

export const NPM_ENTRIES: Record<NpmTool, string> = {
  biome: "node_modules/@biomejs/biome/bin/biome",
  prettier: "node_modules/prettier/bin/prettier.cjs",
  markdownlint: "node_modules/markdownlint-cli2/markdownlint-cli2-bin.mjs",
};

export const BINARY_TOOLS: BinaryTool[] = ["ruff", "shfmt", "shellcheck", "actionlint", "lychee"];

export const platform = () => `${process.platform}-${process.arch}`;

export const sha256 = (data: string | Uint8Array) => createHash("sha256").update(data).digest("hex");

export const readPins = (root: string): Pins => JSON.parse(readFileSync(join(root, TOOLS_FILE), "utf8"));

export const lockKey = (root: string) =>
  sha256(
    readFileSync(standardPath(root, "package.json")) +
      "\0" +
      readFileSync(standardPath(root, "bun.lock")) +
      "\0" +
      platform(),
  ).slice(0, 16);

export function userHome() {
  const cache = process.env.XDG_CACHE_HOME || join(homedir(), ".cache");
  return join(cache, "jaysues-tooling");
}

export function homes(): string[] {
  const configured = process.env.JAYSUES_TOOLING_HOME;
  return configured ? [configured] : [PROVISIONED_HOME, userHome()];
}

const binaryDir = (home: string, tool: BinaryTool, version: string) => join(home, "bin", tool, version);
const npmDir = (home: string, key: string) => join(home, "npm", key);
const complete = (dir: string) => existsSync(join(dir, ".complete"));

export type Toolbox = {
  binary: Record<BinaryTool, string>;
  npm: string;
  bun: string;
};

export type Resolution = { toolbox?: Toolbox; missing: string[] };

export function resolveTools(root: string, searched = homes()): Resolution {
  const pins = readPins(root);
  const missing: string[] = [];
  const binary = {} as Record<BinaryTool, string>;
  for (const tool of BINARY_TOOLS) {
    const { version } = pins.binaries[tool];
    const dir = searched.map((home) => binaryDir(home, tool, version)).find(complete);
    if (dir) binary[tool] = join(dir, tool);
    else missing.push(`${tool} ${version}`);
  }
  const key = lockKey(root);
  const npm = searched.map((home) => npmDir(home, key)).find(complete);
  if (!npm) missing.push(`npm tools ${key}`);
  if (missing.length > 0 || !npm) return { missing };
  return { toolbox: { binary, npm, bun: process.execPath }, missing };
}

const run = (argv: string[], cwd?: string) => {
  const result = Bun.spawnSync(argv, { cwd, stdout: "pipe", stderr: "pipe" });
  if (result.exitCode !== 0) {
    throw new Error(`${argv.join(" ")} failed (${result.exitCode}): ${result.stderr.toString().trim()}`);
  }
  return result;
};

const publish = (staging: string, target: string) => {
  writeFileSync(join(staging, ".complete"), "");
  chmodSync(staging, 0o755);
  mkdirSync(dirname(target), { recursive: true });
  try {
    renameSync(staging, target);
  } catch (error) {
    rmSync(staging, { recursive: true, force: true });
    if (!complete(target)) throw error;
  }
};

async function installBinary(home: string, tool: BinaryTool, version: string, asset: Asset) {
  const target = binaryDir(home, tool, version);
  if (complete(target)) return false;
  mkdirSync(join(home, "bin"), { recursive: true });
  const staging = mkdtempSync(join(home, "bin", `.${tool}-`));
  try {
    const response = await fetch(asset.url);
    if (!response.ok) throw new Error(`${tool}: download failed with HTTP ${response.status}: ${asset.url}`);
    const archive = new Uint8Array(await response.arrayBuffer());
    if (sha256(archive) !== asset.sha256) throw new Error(`${tool}: ${asset.url} does not match its pinned SHA-256`);
    const binary = join(staging, tool);
    if (asset.member) {
      const archivePath = join(staging, "archive.tar.gz");
      writeFileSync(archivePath, archive);
      run(["tar", "-xzf", archivePath, "-C", staging, asset.member]);
      renameSync(join(staging, asset.member), binary);
      rmSync(archivePath);
      const top = asset.member.split("/")[0];
      if (top && top !== tool) rmSync(join(staging, top), { recursive: true, force: true });
    } else {
      writeFileSync(binary, archive);
    }
    if (sha256(readFileSync(binary)) !== asset.binarySha256) throw new Error(`${tool}: unpacked binary digest differs`);
    chmodSync(binary, 0o555);
    publish(staging, target);
    return true;
  } catch (error) {
    rmSync(staging, { recursive: true, force: true });
    throw error;
  }
}

function installNpm(root: string, home: string) {
  const target = npmDir(home, lockKey(root));
  if (complete(target)) return false;
  mkdirSync(join(home, "npm"), { recursive: true });
  const staging = mkdtempSync(join(home, "npm", ".install-"));
  try {
    copyFileSync(standardPath(root, "package.json"), join(staging, "package.json"));
    copyFileSync(standardPath(root, "bun.lock"), join(staging, "bun.lock"));
    run([process.execPath, "install", "--frozen-lockfile", "--production"], staging);
    publish(staging, target);
    return true;
  } catch (error) {
    rmSync(staging, { recursive: true, force: true });
    throw error;
  }
}

export async function installTools(root: string, home: string) {
  const pins = readPins(root);
  const installed: string[] = [];
  for (const tool of BINARY_TOOLS) {
    const { version, platforms } = pins.binaries[tool];
    const asset = platforms[platform()];
    if (!asset) throw new Error(`${tool} ${version} has no pinned build for ${platform()}`);
    if (await installBinary(home, tool, version, asset)) installed.push(`${tool} ${version}`);
  }
  if (installNpm(root, home)) installed.push(`npm tools ${lockKey(root)}`);
  return installed;
}

export async function ensureTools(root: string, offline: boolean): Promise<Toolbox> {
  const found = resolveTools(root);
  if (found.toolbox) return found.toolbox;
  if (offline) throw new Error(`missing tools: ${found.missing.join(", ")}; run bun tooling/check.ts install-tools`);
  const home = process.env.JAYSUES_TOOLING_HOME || userHome();
  await installTools(root, home);
  const again = resolveTools(root);
  if (!again.toolbox) throw new Error(`missing tools after install: ${again.missing.join(", ")}`);
  return again.toolbox;
}

export const npmEntry = (toolbox: Toolbox, tool: NpmTool) => join(toolbox.npm, NPM_ENTRIES[tool]);
export const npmModule = (toolbox: Toolbox, name: string) => join(toolbox.npm, "node_modules", name);
