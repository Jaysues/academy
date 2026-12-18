import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { commitLinter } from "./commits.ts";
import { classify, missingLanguages } from "./files.ts";
import { changedPaths, commitMessage, commitsBetween, git, trackedFiles } from "./git.ts";
import { commitMsg, installHooks, preCommit } from "./hooks.ts";
import { isConfigPath, PROFILE_FILE, REPAIR_HEADLINE, REPAIR_SOCKET, WORKFLOW_FILE } from "./layout.ts";
import { LANGUAGES, type Language, loadProfile, type Profile } from "./profile.ts";
import {
  callerWorkflow,
  copyRelease,
  generatedDrift,
  releaseDrift,
  vendoredDrift,
  writeGenerated,
  writeRelease,
} from "./release.ts";
import { githubApi, readOwnRelease, repair, toolFormatter } from "./repair.ts";
import { type Finding, runTools } from "./runner.ts";
import { ensureTools, installTools, type Toolbox, userHome } from "./tools.ts";

const USAGE = `usage: bun tooling/check.ts [command] [options]

  check [--base <ref>]     check formatting, lint, docs and generated files; writes nothing (default)
  format [--base <ref>]    apply the formatters to tracked files
  generate                 rewrite the generated configs from the release and tooling/profile.json
  install-hooks            install the pre-commit and commit-msg hooks for this clone and its worktrees
  install-tools [--home]   download and verify the pinned tools
  ci                       the GitHub Actions entry point
  hook <pre-commit|commit-msg> [file]
  sync <target> --pin <sha> [--branch <name>]   materialise the release in another repository
  release                  refresh release.json and the reusable workflow (agent-workflow only)
  repair --repository <owner/name> --pull-request <n> --head <sha>   used by runner-0's repair service`;

const root = () => git(process.cwd(), ["rev-parse", "--show-toplevel"]).trim();
const releaseRoot = resolve(import.meta.dir, "../../..");

export function render(findings: readonly Finding[]) {
  return findings.map((finding) => {
    const where = finding.path ? `${finding.path}${finding.line ? `:${finding.line}` : ""} ` : "";
    return `${where}${finding.rule} ${finding.message}`;
  });
}

function report(findings: readonly Finding[], annotate = false) {
  for (const line of render(findings)) console.log(line);
  if (annotate) {
    for (const finding of findings.slice(0, 50)) {
      const file = finding.path ? ` file=${finding.path}${finding.line ? `,line=${finding.line}` : ""},` : " ";
      console.log(`::error${file}title=${finding.rule}::${finding.message.replaceAll("\n", " ")}`);
    }
  }
  if (findings.some((finding) => finding.format)) console.log("fix formatting with: bun tooling/check.ts format");
}

function selectSources(repo: string, profile: Profile, base?: string, head = "HEAD") {
  const tracked = trackedFiles(repo);
  let paths = tracked.map((entry) => entry.path);
  let scope = "all tracked files";
  if (base) {
    const changed = changedPaths(repo, base, head);
    if (changed.some(isConfigPath)) scope = "all tracked files (tooling configuration changed)";
    else {
      const wanted = new Set(changed);
      paths = paths.filter((path) => wanted.has(path));
      scope = `${paths.length} changed file(s) since ${base}`;
    }
  }
  const entries = paths
    .filter((path) => existsSync(join(repo, path)))
    .map((path) => ({ path, content: readFileSync(join(repo, path), "utf8") }));
  return { sources: classify(entries, profile.exclude, profile.languages), scope, full: scope.startsWith("all") };
}

async function checkRepository(repo: string, toolbox: Toolbox, profile: Profile, base?: string, head?: string) {
  const findings: Finding[] = [...vendoredDrift(repo), ...generatedDrift(repo, profile)];
  const { sources, scope, full } = selectSources(repo, profile, base, head);
  console.log(`tooling: checking ${scope}`);
  if (full) {
    for (const language of missingLanguages(sources, profile.languages)) {
      findings.push({
        path: PROFILE_FILE,
        rule: "tooling/empty",
        message: `declares ${language} but no tracked file is one`,
      });
    }
  }
  findings.push(...(await runTools(repo, toolbox, sources, "check")));
  for (const command of profile.commands) {
    const result = Bun.spawnSync(command.argv, { cwd: repo, stdout: "inherit", stderr: "inherit" });
    if (result.exitCode !== 0) {
      findings.push({ path: PROFILE_FILE, rule: `command/${command.name}`, message: `exited ${result.exitCode}` });
    }
  }
  return { findings, sources };
}

async function requestRepair(request: { repository: string; pullRequest: number; head: string }) {
  if (!existsSync(REPAIR_SOCKET)) return "the repair service is not on this runner";
  let reply = "";
  const done = new Promise<void>((resolveDone, reject) => {
    Bun.connect({
      unix: REPAIR_SOCKET,
      socket: {
        open: (socket) => {
          socket.write(`${JSON.stringify(request)}\n`);
          socket.flush();
        },
        data: (_socket, data) => {
          reply += data.toString();
        },
        close: () => resolveDone(),
        error: (_socket, error) => reject(error),
      },
    }).catch(reject);
  });
  await done;
  return reply.trim() || "the repair service closed without an answer";
}

async function ci(repo: string) {
  const event = process.env.GITHUB_EVENT_NAME ?? "";
  const payload = JSON.parse(readFileSync(process.env.GITHUB_EVENT_PATH ?? "/dev/null", "utf8") || "{}");
  const profile = loadProfile(repo);
  const toolbox = await ensureTools(repo, false);
  const pr = event === "pull_request" ? payload.pull_request : undefined;
  const base = pr?.base?.sha as string | undefined;
  const head = (pr?.head?.sha as string | undefined) ?? "HEAD";
  const parents = pr ? git(repo, ["rev-list", "--parents", "-n", "1", "HEAD"]).trim().split(" ").slice(1) : [];
  const mergedBase = parents.length === 2 && parents[1] === head ? parents[0] : base;
  const { findings } = await checkRepository(repo, toolbox, profile, mergedBase, "HEAD");
  if (pr) {
    const lint = await commitLinter(repo, toolbox);
    findings.push(...(await lint(pr.title, "pull request title")));
    for (const sha of base ? commitsBetween(repo, base, head) : []) {
      findings.push(...(await lint(commitMessage(repo, sha).trim(), `commit ${sha.slice(0, 12)}`)));
    }
  }
  report(findings, true);
  const summary = process.env.GITHUB_STEP_SUMMARY;
  if (summary) {
    appendFileSync(
      summary,
      findings.length === 0
        ? "tooling: clean\n"
        : `tooling: ${findings.length} finding(s)\n\n\`\`\`\n${render(findings).join("\n")}\n\`\`\`\n`,
    );
  }
  const formatting = findings.some((finding) => finding.format);
  const repository = process.env.GITHUB_REPOSITORY;
  if (pr && formatting && repository && pr.head?.repo?.full_name === repository) {
    const headline = commitMessage(repo, head).split("\n", 1)[0];
    if (headline === REPAIR_HEADLINE) console.log("tooling: the head is already a formatting repair; not asking again");
    else {
      const answer = await requestRepair({ repository, pullRequest: pr.number, head });
      console.log(`tooling: repair request: ${answer}`);
    }
  }
  return findings.length === 0 ? 0 : 1;
}

function detectLanguages(target: string): Language[] {
  const entries = trackedFiles(target)
    .filter((entry) => existsSync(join(target, entry.path)))
    .map((entry) => ({ path: entry.path, content: readFileSync(join(target, entry.path), "utf8") }));
  const sources = classify(entries, [], [...LANGUAGES]);
  return LANGUAGES.filter((language) => !missingLanguages(sources, [language]).length);
}

export async function main(argv: string[]): Promise<number> {
  const [command = "check", ...rest] = argv;
  try {
    switch (command) {
      case "check":
      case "format": {
        const { values } = parseArgs({ args: rest, options: { base: { type: "string" } } });
        const repo = root();
        const profile = loadProfile(repo);
        const toolbox = await ensureTools(repo, false);
        if (command === "format") {
          const { sources, scope } = selectSources(repo, profile, values.base);
          console.log(`tooling: formatting ${scope}`);
          const errors = await runTools(repo, toolbox, sources, "write");
          report(errors);
          return errors.length === 0 ? 0 : 2;
        }
        const { findings } = await checkRepository(repo, toolbox, profile, values.base);
        report(findings);
        if (findings.length === 0) console.log("tooling: clean");
        return findings.length === 0 ? 0 : 1;
      }
      case "generate": {
        const repo = root();
        for (const path of writeGenerated(repo, loadProfile(repo))) console.log(`wrote ${path}`);
        return 0;
      }
      case "install-hooks": {
        for (const line of installHooks(root())) console.log(line);
        return 0;
      }
      case "install-tools": {
        const { values } = parseArgs({ args: rest, options: { home: { type: "string" } } });
        const home = resolve(values.home ?? process.env.JAYSUES_TOOLING_HOME ?? userHome());
        const installed = await installTools(releaseRoot, home);
        console.log(
          installed.length ? `installed into ${home}: ${installed.join(", ")}` : `${home} already has every tool`,
        );
        return 0;
      }
      case "ci":
        return await ci(root());
      case "hook": {
        const [name, file] = rest;
        const repo = root();
        if (name === "pre-commit") {
          const result = await preCommit(repo);
          for (const path of result.formatted) console.log(`tooling: formatted ${path}`);
          for (const line of render(result.skipped)) console.error(`tooling: ${line}`);
          return 0;
        }
        if (name === "commit-msg" && file) {
          const findings = await commitMsg(repo, file);
          for (const line of render(findings)) console.error(line);
          if (findings.length)
            console.error("tooling: use a Conventional Commits message, such as `fix(scope): describe the change`");
          return findings.length === 0 ? 0 : 1;
        }
        console.error(USAGE);
        return 2;
      }
      case "release": {
        const release = writeRelease(root());
        console.log(`release ${release.version}: ${Object.keys(release.files).length} files`);
        return 0;
      }
      case "sync": {
        const { values, positionals } = parseArgs({
          args: rest,
          allowPositionals: true,
          options: { pin: { type: "string" }, branch: { type: "string", default: "main" } },
        });
        const target = positionals[0];
        if (!target || !values.pin || !/^[0-9a-f]{40}$/.test(values.pin)) {
          console.error(USAGE);
          return 2;
        }
        const source = root();
        const drift = releaseDrift(source);
        if (drift.length) {
          report(drift);
          return 1;
        }
        const targetRoot = git(resolve(target), ["rev-parse", "--show-toplevel"]).trim();
        const release = copyRelease(source, targetRoot);
        const profilePath = join(targetRoot, PROFILE_FILE);
        if (!existsSync(profilePath)) {
          writeFileSync(
            profilePath,
            `${JSON.stringify({ languages: detectLanguages(targetRoot), exclude: [] }, null, 2)}\n`,
          );
          console.log(`wrote ${PROFILE_FILE}; review its languages and exclusions`);
        }
        mkdirSync(join(targetRoot, ".github/workflows"), { recursive: true });
        writeFileSync(join(targetRoot, WORKFLOW_FILE), callerWorkflow(values.pin, values.branch ?? "main"));
        for (const path of writeGenerated(targetRoot, loadProfile(targetRoot))) console.log(`wrote ${path}`);
        console.log(`synced release ${release.version} pinned at ${values.pin}`);
        return 0;
      }
      case "repair": {
        const { values } = parseArgs({
          args: rest,
          options: { repository: { type: "string" }, "pull-request": { type: "string" }, head: { type: "string" } },
        });
        const token = process.env.GH_TOKEN;
        const number = Number(values["pull-request"]);
        const head = values.head ?? "";
        if (!token || !values.repository || !Number.isInteger(number) || !/^[0-9a-f]{40}$/.test(head)) {
          console.error(USAGE);
          return 2;
        }
        const toolbox = await ensureTools(releaseRoot, true);
        const result = await repair(
          githubApi(token),
          { repository: values.repository, pullRequest: number, head },
          readOwnRelease(releaseRoot),
          toolFormatter(toolbox),
        );
        console.log(JSON.stringify(result));
        return result.outcome === "refused" ? 1 : 0;
      }
      case "help":
      case "--help":
        console.log(USAGE);
        return 0;
      default:
        console.error(USAGE);
        return 2;
    }
  } catch (error) {
    console.error(`tooling: ${(error as Error).message}`);
    return 2;
  }
}
