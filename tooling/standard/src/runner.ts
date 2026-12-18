import { readFileSync } from "node:fs";
import { join, relative } from "node:path";
import type { Source } from "./files.ts";
import { GENERATED } from "./layout.ts";
import { npmEntry, npmModule, type Toolbox } from "./tools.ts";

export type Finding = { path: string; line?: number; rule: string; message: string; format?: boolean };

type Result = { exitCode: number; stdout: string; stderr: string };

const CHUNK = 200;

const chunks = <T>(items: readonly T[]) => {
  const out: T[][] = [];
  for (let index = 0; index < items.length; index += CHUNK) out.push(items.slice(index, index + CHUNK));
  return out;
};

export function exec(argv: string[], cwd: string, stdin?: string, env?: Record<string, string>): Result {
  const result = Bun.spawnSync(argv, {
    cwd,
    stdin: stdin === undefined ? "ignore" : new TextEncoder().encode(stdin),
    stdout: "pipe",
    stderr: "pipe",
    env: { ...process.env, ...env },
  });
  return { exitCode: result.exitCode ?? 1, stdout: result.stdout.toString(), stderr: result.stderr.toString() };
}

const toolError = (tool: string, result: Result): Finding => ({
  path: "",
  rule: `${tool}/error`,
  message: `${tool} exited ${result.exitCode}: ${(result.stderr || result.stdout).trim().split("\n").slice(-5).join(" | ")}`,
});

export const formatArgs = {
  biome: (toolbox: Toolbox) => [toolbox.bun, npmEntry(toolbox, "biome"), "format", `--config-path=.`],
  prettier: (toolbox: Toolbox) => [
    toolbox.bun,
    npmEntry(toolbox, "prettier"),
    "--config",
    GENERATED.prettier,
    "--no-editorconfig",
    "--ignore-path=",
  ],
};

function githubReport(root: string, tool: string, text: string, format: boolean): Finding[] {
  const findings: Finding[] = [];
  for (const line of text.split("\n")) {
    const match = line.match(/^::(?:error|warning) title=([^,]+),file=([^,]+),line=(\d+)[^:]*::(.*)$/);
    if (!match) continue;
    const [, rule = "", path = "", number, message = ""] = match;
    const isFormat = rule === "format";
    if (isFormat !== format) continue;
    findings.push({
      path: path.startsWith("/") ? relative(root, path) : path,
      line: Number(number),
      rule: isFormat ? `${tool}/format` : rule,
      message: isFormat ? "not formatted" : message,
      format: isFormat,
    });
  }
  return findings;
}

function biome(root: string, toolbox: Toolbox, files: string[], write: boolean): Finding[] {
  const findings: Finding[] = [];
  for (const chunk of chunks(files)) {
    const base = [toolbox.bun, npmEntry(toolbox, "biome")];
    const config = "--config-path=.";
    if (write) {
      const result = exec([...base, "format", config, "--write", ...chunk], root);
      if (result.exitCode !== 0) findings.push(toolError("biome", result));
      continue;
    }
    const format = exec([...base, "format", config, "--reporter=github", ...chunk], root);
    const formatFindings = githubReport(root, "biome", format.stdout, true);
    if (format.exitCode !== 0 && formatFindings.length === 0) findings.push(toolError("biome", format));
    const lint = exec([...base, "lint", config, "--error-on-warnings", "--reporter=github", ...chunk], root);
    const lintFindings = githubReport(root, "biome", lint.stdout, false);
    if (lint.exitCode !== 0 && lintFindings.length === 0) findings.push(toolError("biome", lint));
    findings.push(...formatFindings, ...lintFindings);
  }
  return findings;
}

function ruff(root: string, toolbox: Toolbox, files: string[], write: boolean): Finding[] {
  const findings: Finding[] = [];
  const config = ["--config", GENERATED.ruff];
  for (const chunk of chunks(files)) {
    if (write) {
      const result = exec([toolbox.binary.ruff, "format", "--no-cache", ...config, ...chunk], root);
      if (result.exitCode !== 0) findings.push(toolError("ruff", result));
      continue;
    }
    const format = exec(
      [toolbox.binary.ruff, "format", "--check", "--no-cache", "--output-format=json", ...config, ...chunk],
      root,
    );
    if (format.exitCode > 1) findings.push(toolError("ruff", format));
    else {
      for (const item of JSON.parse(format.stdout || "[]") as { filename: string; location?: { row: number } }[]) {
        findings.push({
          path: relative(root, item.filename),
          line: item.location?.row,
          rule: "ruff/format",
          message: "not formatted",
          format: true,
        });
      }
    }
    const lint = exec(
      [toolbox.binary.ruff, "check", "--no-cache", "--output-format=json", "--no-fix", ...config, ...chunk],
      root,
    );
    if (lint.exitCode > 1) {
      findings.push(toolError("ruff", lint));
      continue;
    }
    for (const item of JSON.parse(lint.stdout || "[]") as {
      filename: string;
      location: { row: number };
      code: string | null;
      message: string;
    }[]) {
      findings.push({
        path: relative(root, item.filename),
        line: item.location.row,
        rule: `ruff/${item.code ?? "syntax"}`,
        message: item.message,
      });
    }
  }
  return findings;
}

function shell(root: string, toolbox: Toolbox, files: string[], write: boolean): Finding[] {
  const findings: Finding[] = [];
  for (const chunk of chunks(files)) {
    if (write) {
      const result = exec([toolbox.binary.shfmt, "-i", "2", "-w", ...chunk], root);
      if (result.exitCode !== 0) findings.push(toolError("shfmt", result));
      continue;
    }
    const format = exec([toolbox.binary.shfmt, "-i", "2", "-l", ...chunk], root);
    if (format.exitCode !== 0 && format.stderr.trim()) findings.push(toolError("shfmt", format));
    for (const path of format.stdout.split("\n").filter(Boolean)) {
      findings.push({ path, rule: "shfmt/format", message: "not formatted", format: true });
    }
    const lint = exec([toolbox.binary.shellcheck, "--severity=warning", "--format=json1", ...chunk], root);
    if (lint.exitCode > 1) {
      findings.push(toolError("shellcheck", lint));
      continue;
    }
    for (const comment of (
      JSON.parse(lint.stdout || '{"comments":[]}') as {
        comments: { file: string; line: number; code: number; message: string }[];
      }
    ).comments) {
      findings.push({
        path: comment.file,
        line: comment.line,
        rule: `shellcheck/SC${comment.code}`,
        message: comment.message,
      });
    }
  }
  return findings;
}

function prettier(root: string, toolbox: Toolbox, files: string[], write: boolean): Finding[] {
  const findings: Finding[] = [];
  for (const chunk of chunks(files)) {
    const result = exec([...formatArgs.prettier(toolbox), write ? "--write" : "--check", ...chunk], root);
    for (const line of `${result.stdout}\n${result.stderr}`.split("\n")) {
      const error = line.match(/^\[error\] ([^:]+): (.*)$/);
      if (error) {
        findings.push({ path: error[1] ?? "", rule: "prettier/syntax", message: error[2] ?? "" });
        continue;
      }
      const warn = line.match(/^\[warn\] (.+)$/);
      const warned = warn?.[1];
      if (!write && warned && !warned.startsWith("Code style issues")) {
        findings.push({ path: warned, rule: "prettier/format", message: "not formatted", format: true });
      }
    }
    if (result.exitCode > 2 || (result.exitCode === 2 && !findings.some((f) => f.rule === "prettier/syntax"))) {
      findings.push(toolError("prettier", result));
    }
  }
  return findings;
}

function markdownlint(root: string, toolbox: Toolbox, files: string[]): Finding[] {
  const findings: Finding[] = [];
  for (const chunk of chunks(files)) {
    const result = exec(
      [toolbox.bun, npmEntry(toolbox, "markdownlint"), "--config", GENERATED.markdownlint, "--no-globs", ...chunk],
      root,
    );
    if (result.exitCode > 1) {
      findings.push(toolError("markdownlint", result));
      continue;
    }
    for (const line of `${result.stdout}\n${result.stderr}`.split("\n")) {
      const match = line.match(/^(.+?):(\d+)(?::\d+)? (?:error|warning) (\S+) (.*)$/);
      if (match)
        findings.push({
          path: match[1] ?? "",
          line: Number(match[2]),
          rule: `markdownlint/${match[3]}`,
          message: match[4] ?? "",
        });
    }
  }
  return findings;
}

function links(root: string, toolbox: Toolbox, files: string[]): Finding[] {
  const findings: Finding[] = [];
  for (const chunk of chunks(files)) {
    const result = exec(
      [
        toolbox.binary.lychee,
        "--offline",
        "--include-fragments",
        "--no-progress",
        "--format",
        "json",
        "--root-dir",
        root,
        ...chunk,
      ],
      root,
    );
    if (result.exitCode !== 0 && result.exitCode !== 2) {
      findings.push(toolError("lychee", result));
      continue;
    }
    const report = JSON.parse(result.stdout || "{}") as {
      error_map?: Record<string, { url: string; status: { text: string }; span?: { line: number } }[]>;
    };
    for (const [path, errors] of Object.entries(report.error_map ?? {})) {
      for (const error of errors) {
        findings.push({
          path,
          line: error.span?.line,
          rule: "lychee/link",
          message: `${error.status.text}: ${error.url}`,
        });
      }
    }
  }
  return findings;
}

function actionlint(root: string, toolbox: Toolbox, files: string[]): Finding[] {
  if (files.length === 0) return [];
  const result = exec(
    [
      toolbox.binary.actionlint,
      "-format",
      "{{json .}}",
      "-ignore",
      'label ".+" is unknown',
      "-shellcheck",
      toolbox.binary.shellcheck,
      ...files,
    ],
    root,
  );
  if (result.exitCode > 1) return [toolError("actionlint", result)];
  return (JSON.parse(result.stdout || "[]") as { message: string; filepath: string; line: number; kind: string }[]).map(
    (error) => ({ path: error.filepath, line: error.line, rule: `actionlint/${error.kind}`, message: error.message }),
  );
}

async function yamlKeys(root: string, toolbox: Toolbox, files: string[]): Promise<Finding[]> {
  const yaml = (await import(npmModule(toolbox, "yaml"))) as typeof import("yaml");
  const findings: Finding[] = [];
  for (const path of files) {
    for (const document of yaml.parseAllDocuments(readFileSync(join(root, path), "utf8"))) {
      for (const error of "errors" in document ? document.errors : []) {
        findings.push({
          path,
          line: error.linePos?.[0]?.line,
          rule: `yaml/${error.code}`,
          message: error.message.split("\n")[0] ?? "",
        });
      }
    }
  }
  return findings;
}

export type Mode = "check" | "write";

export async function runTools(
  root: string,
  toolbox: Toolbox,
  sources: readonly Source[],
  mode: Mode,
): Promise<Finding[]> {
  const of = (kind: Source["kind"]) => sources.filter((source) => source.kind === kind).map((source) => source.path);
  const write = mode === "write";
  const findings: Finding[] = [];
  const biomeFiles = of("biome");
  const pythonFiles = of("python");
  const shellFiles = of("shell");
  const yamlFiles = of("yaml");
  const markdownFiles = of("markdown");
  if (biomeFiles.length) findings.push(...biome(root, toolbox, biomeFiles, write));
  if (pythonFiles.length) findings.push(...ruff(root, toolbox, pythonFiles, write));
  if (shellFiles.length) findings.push(...shell(root, toolbox, shellFiles, write));
  if (yamlFiles.length || markdownFiles.length)
    findings.push(...prettier(root, toolbox, [...yamlFiles, ...markdownFiles], write));
  if (write) return findings;
  if (yamlFiles.length) findings.push(...(await yamlKeys(root, toolbox, yamlFiles)));
  if (markdownFiles.length)
    findings.push(...markdownlint(root, toolbox, markdownFiles), ...links(root, toolbox, markdownFiles));
  findings.push(
    ...actionlint(
      root,
      toolbox,
      sources.filter((source) => source.workflow).map((source) => source.path),
    ),
  );
  return findings;
}

export function formatText(root: string, toolbox: Toolbox, source: Source, text: string): string | Finding {
  const run = (tool: string, argv: string[]) => {
    const result = exec(argv, root, text);
    return result.exitCode === 0 ? result.stdout : toolError(tool, result);
  };
  switch (source.kind) {
    case "biome":
      return run("biome", [...formatArgs.biome(toolbox), `--stdin-file-path=${source.path}`]);
    case "python":
      return run("ruff", [
        toolbox.binary.ruff,
        "format",
        "--no-cache",
        "--config",
        GENERATED.ruff,
        "--stdin-filename",
        source.path,
        "-",
      ]);
    case "shell":
      return run("shfmt", [toolbox.binary.shfmt, "-i", "2", "--filename", source.path]);
    case "yaml":
    case "markdown":
      return run("prettier", [...formatArgs.prettier(toolbox), "--stdin-filepath", source.path]);
  }
}
