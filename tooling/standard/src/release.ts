import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { ENTRY, RELEASE_FILE, REUSABLE_WORKFLOW, STANDARD_DIR, WORKFLOW_FILE } from "./layout.ts";
import { generatedConfigs, type Profile } from "./profile.ts";
import type { Finding } from "./runner.ts";
import { readPins, sha256 } from "./tools.ts";

export type Release = { version: string; files: Record<string, { sha256: string; executable: boolean }> };

const SKIP = new Set(["node_modules", "release.json"]);

function walk(root: string, dir: string, out: string[]) {
  for (const name of readdirSync(join(root, dir)).sort()) {
    if (SKIP.has(name)) continue;
    const path = `${dir}/${name}`;
    if (statSync(join(root, path)).isDirectory()) walk(root, path, out);
    else out.push(path);
  }
  return out;
}

export const releaseFiles = (root: string) => [ENTRY, ...walk(root, STANDARD_DIR, [])];

export function buildRelease(root: string): Release {
  const files: Release["files"] = {};
  for (const path of releaseFiles(root)) {
    const full = join(root, path);
    files[path] = { sha256: sha256(readFileSync(full)), executable: (statSync(full).mode & 0o111) !== 0 };
  }
  const version = sha256(JSON.stringify(files)).slice(0, 12);
  return { version, files };
}

export const releaseText = (release: Release) => `${JSON.stringify(release, null, 2)}\n`;

export const readRelease = (root: string): Release => JSON.parse(readFileSync(join(root, RELEASE_FILE), "utf8"));

export function reusableWorkflow(root: string, releaseDigest: string) {
  const { bun } = readPins(root);
  return `name: tooling

on:
  workflow_call:

permissions:
  contents: read

jobs:
  check:
    runs-on: [self-hosted, Linux, X64, homelab, factory-ci]
    timeout-minutes: 15
    steps:
      - uses: actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1 # v7.0.1
        with:
          persist-credentials: false
          fetch-depth: 0
      - name: Select Bun
        run: setup-ci-bun ${bun}
      - name: The vendored release is the one this workflow pins
        run: echo "${releaseDigest}  ${RELEASE_FILE}" | sha256sum -c -
      - name: Format, lint, docs and commits
        run: bun ${ENTRY} ci
`;
}

export function callerWorkflow(pin: string, branch: string) {
  return `name: tooling

on:
  pull_request:
    types: [opened, synchronize, reopened, edited]
  push:
    branches: [${branch}]

permissions:
  contents: read

concurrency:
  group: tooling-\${{ github.event.pull_request.number || github.sha }}
  cancel-in-progress: \${{ github.event_name == 'pull_request' }}

jobs:
  tooling:
    if: \${{ github.event_name != 'pull_request' || github.event.pull_request.head.repo.full_name == github.repository }}
    uses: Jaysues/agent-workflow/${REUSABLE_WORKFLOW}@${pin}
`;
}

export function parseCaller(text: string) {
  const pin = text.match(/uses: Jaysues\/agent-workflow\/\.github\/workflows\/tooling\.yml@([0-9a-f]{40})\n/)?.[1];
  const branch = text.match(/ {2}push:\n {4}branches: \[([^\]]+)\]\n/)?.[1];
  return pin && branch ? { pin, branch } : undefined;
}

export function writeRelease(root: string) {
  const release = buildRelease(root);
  const text = releaseText(release);
  writeFileSync(join(root, RELEASE_FILE), text);
  writeFileSync(join(root, REUSABLE_WORKFLOW), reusableWorkflow(root, sha256(text)));
  return release;
}

export function releaseDrift(root: string): Finding[] {
  const findings: Finding[] = [];
  const expected = buildRelease(root);
  const recorded = existsSync(join(root, RELEASE_FILE)) ? readFileSync(join(root, RELEASE_FILE), "utf8") : "";
  if (recorded !== releaseText(expected)) {
    findings.push({ path: RELEASE_FILE, rule: "tooling/release", message: "differs from the files it lists" });
  }
  return findings;
}

export function vendoredDrift(root: string): Finding[] {
  const findings: Finding[] = [];
  if (!existsSync(join(root, RELEASE_FILE))) {
    return [{ path: RELEASE_FILE, rule: "tooling/release", message: "missing; sync the release from agent-workflow" }];
  }
  const release = readRelease(root);
  const present = new Set(releaseFiles(root));
  for (const [path, { sha256: digest }] of Object.entries(release.files)) {
    if (!present.has(path))
      findings.push({ path, rule: "tooling/release", message: "missing from the vendored release" });
    else if (sha256(readFileSync(join(root, path))) !== digest) {
      findings.push({ path, rule: "tooling/release", message: "edited; the release's copy differs" });
    }
  }
  for (const path of present) {
    if (!(path in release.files)) findings.push({ path, rule: "tooling/release", message: "not part of the release" });
  }
  if (sha256(JSON.stringify(release.files)).slice(0, 12) !== release.version) {
    findings.push({ path: RELEASE_FILE, rule: "tooling/release", message: "version does not match its file list" });
  }
  return findings;
}

export function generatedDrift(root: string, profile: Profile): Finding[] {
  const findings: Finding[] = [];
  for (const [path, text] of generatedConfigs(root, profile)) {
    const current = existsSync(join(root, path)) ? readFileSync(join(root, path), "utf8") : undefined;
    if (current !== text) {
      findings.push({
        path,
        rule: "tooling/generated",
        message:
          current === undefined
            ? "missing; run bun tooling/check.ts generate"
            : "differs from the release and profile; run bun tooling/check.ts generate",
      });
    }
  }
  const workflow = existsSync(join(root, WORKFLOW_FILE)) ? readFileSync(join(root, WORKFLOW_FILE), "utf8") : "";
  const caller = parseCaller(workflow);
  if (!caller || workflow !== callerWorkflow(caller.pin, caller.branch)) {
    findings.push({ path: WORKFLOW_FILE, rule: "tooling/generated", message: "is not the standard caller workflow" });
  }
  return findings;
}

export function writeGenerated(root: string, profile: Profile) {
  const written: string[] = [];
  for (const [path, text] of generatedConfigs(root, profile)) {
    const full = join(root, path);
    if (existsSync(full) && readFileSync(full, "utf8") === text) continue;
    mkdirSync(dirname(full), { recursive: true });
    writeFileSync(full, text);
    written.push(path);
  }
  return written;
}

export function copyRelease(source: string, target: string) {
  const release = readRelease(source);
  if (existsSync(join(target, STANDARD_DIR))) {
    for (const path of releaseFiles(target)) {
      if (!(path in release.files) && path !== RELEASE_FILE) rmSync(join(target, path));
    }
  }
  for (const [path, { executable }] of [
    ...Object.entries(release.files),
    [RELEASE_FILE, { executable: false }] as const,
  ]) {
    const full = join(target, path);
    mkdirSync(dirname(full), { recursive: true });
    writeFileSync(full, readFileSync(join(source, path)));
    chmodSync(full, executable ? 0o755 : 0o644);
  }
  return release;
}
