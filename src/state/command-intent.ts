import { isAbsolute, resolve } from "node:path";
import { singleLine, stripCommandBoilerplateForAnalysis } from "../engine/command-text.js";
import { expandHomePath } from "../engine/path-utils.js";

const MAX_ANALYZE_CHARS = 64_000;

export type CommandIntentKind = "read" | "file_write" | "workspace_write";

export interface CommandIntent {
  kind: CommandIntentKind;
  scope: "none" | "file" | "workspace";
  /** Absolute paths that will be written when `kind === "file_write"`. */
  paths: string[];
  reason: string;
  /** Command after stripping shell wrappers and encoding preambles. */
  cleaned: string;
}

interface SegmentClassification {
  kind: CommandIntentKind;
  paths: string[];
  reason: string;
  /** Set when the command changes the working directory (`cd`, Set-Location, ...). */
  newCwd?: string | null;
}

const READ_COMMANDS = new Set([
  "ls", "dir", "pwd", "tree", "which", "where", "whereis",
  "cat", "type", "head", "tail", "wc", "rg", "grep", "findstr", "find", "fd",
  "stat", "file", "du", "df", "echo", "printf", "write-output", "write-host",
  "sort", "uniq", "cut", "tr", "basename", "dirname", "realpath", "readlink",
  "md5sum", "sha1sum", "sha256sum", "sha512sum", "cksum", "strings", "hexdump", "xxd",
  "test", "[", "true", "false", "hostname", "whoami", "uname", "date", "sleep",
  "basename", "diff", "cmp", "comm", "jq", "yq", "less", "more",
  // PowerShell read-only cmdlets
  "get-content", "gc", "get-childitem", "gci", "ls", "dir", "get-item", "gi",
  "test-path", "resolve-path", "get-location", "gl", "pwd", "select-string", "sls",
  "get-filehash", "get-date", "get-host", "get-process", "gps", "get-command", "gcm",
  "measure-object", "measure", "select-object", "select", "where-object", "where",
  "sort-object", "sort", "format-table", "ft", "format-list", "fl",
  "convertto-json", "convertfrom-json", "convertto-csv", "convertfrom-csv",
  "get-unique", "gu", "group-object", "group", "compare-object", "diff",
]);

const DELETE_MOVE_COMMANDS = new Set([
  "rm", "rmdir", "del", "erase", "rd", "remove-item", "ri",
  "mv", "move", "move-item", "mi", "ren", "rename", "rename-item", "rni",
  "cp", "copy", "copy-item", "cpi", "xcopy", "robocopy",
  "mkdir", "md", "new-item", "ni", "touch", "ln", "mklink",
  "chmod", "chown", "chgrp", "attrib", "icacls", "takeown",
  "truncate", "shred", "dd", "mount", "umount",
]);

const SCRIPT_COMMANDS = new Set([
  "node", "nodejs", "deno", "bun", "tsx", "ts-node",
  "python", "python3", "py", "perl", "ruby", "php", "lua",
  "bash", "sh", "zsh", "fish", "dash", "cmd", "powershell", "pwsh",
  "invoke-expression", "iex", "start-process", "saps", "start-job", "sajb",
  "eval", "source", ".", "xargs", "parallel",
]);

const BUILD_TEST_COMMANDS = new Set([
  "vitest", "jest", "mocha", "ava", "tap", "karma", "cypress", "playwright",
  "pytest", "tox", "nox", "unittest", "nose2",
  "make", "cmake", "ninja", "msbuild", "gradle", "gradlew", "mvn", "mvnw",
  "cargo", "go", "dotnet", "rustc", "gcc", "g++", "clang", "clang++", "javac", "java",
  "webpack", "vite", "rollup", "esbuild", "parcel", "turbo", "nx", "next", "nuxt",
  "prettier", "biome", "ruff", "flake8", "black", "isort", "mypy", "pyright", "stylelint",
  "docker", "podman", "kubectl", "helm", "terraform",
]);

const GIT_READ_SUBCOMMANDS = new Set([
  "status", "log", "diff", "show", "rev-parse", "ls-files", "ls-tree",
  "describe", "blame", "grep", "shortlog", "whatchanged", "rev-list",
  "name-rev", "merge-base", "show-ref", "check-ignore", "check-attr",
  "version", "help", "for-each-ref", "diff-tree", "diff-files", "diff-index",
  "count-objects", "verify-commit", "verify-tag", "var", "symbolic-ref",
  "cat-file",
]);

const GIT_BRANCH_MUTATING_FLAGS = new Set([
  "-d", "-D", "-m", "-M", "-c", "-C", "-u", "--delete", "--move", "--copy",
  "--set-upstream-to", "--unset-upstream", "--edit-description", "--create-reflog",
]);

const GIT_BRANCH_VALUE_FLAGS = new Set([
  "--contains", "--no-contains", "--merged", "--no-merged", "--points-at",
  "--format", "--sort", "--column", "--abbrev",
]);

const PACKAGE_READ_SUBCOMMANDS = new Set([
  "-v", "--version", "version", "ls", "list", "ll", "la", "view", "info", "show",
  "outdated", "why", "explain", "root", "bin", "prefix", "help", "doctor",
  "config", "get", "ping", "whoami", "search",
]);

const PACKAGE_WRITE_SUBCOMMANDS = new Set([
  "install", "i", "ci", "add", "remove", "uninstall", "rm", "un", "unlink", "link",
  "update", "upgrade", "up", "publish", "prune", "dedupe", "rebuild", "rebuild",
  "patch", "init", "create", "exec", "x", "dlx", "run", "run-script", "test", "t",
  "start", "stop", "restart", "version", "pack", "audit", "setup", "install-test", "it",
]);

const SAFE_REDIRECTION_SINKS = new Set(["nul", "$null", "/dev/null", "con"]);

type Statement = string[];

/** Split a shell command into statements and pipelines, respecting quotes. */
function splitCommand(raw: string): Statement[] {
  const statements: Statement[] = [];
  let pipeline: string[] = [];
  let current = "";
  let quote: "'" | '"' | null = null;
  let i = 0;

  const pushSegment = () => {
    if (current.trim()) pipeline.push(current.trim());
    else if (current.length > 0 && current.trim() === "" && pipeline.length === 0) {
      // whitespace-only segment: ignore
    }
    current = "";
  };
  const pushStatement = () => {
    pushSegment();
    if (pipeline.length > 0) statements.push(pipeline);
    pipeline = [];
  };

  while (i < raw.length) {
    const ch = raw[i]!;
    const next = raw[i + 1];
    if (quote) {
      current += ch;
      if (ch === "\\" && quote === '"' && next !== undefined) {
        current += next;
        i += 2;
        continue;
      }
      if (ch === quote) quote = null;
      i += 1;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      current += ch;
      i += 1;
      continue;
    }
    if (ch === "`") {
      // PowerShell escape / line continuation: keep the escaped char together.
      current += ch;
      if (next !== undefined) current += next;
      i += 2;
      continue;
    }
    if (ch === "\r" && next === "\n") {
      pushStatement();
      i += 2;
      continue;
    }
    if (ch === "\n" || ch === ";") {
      pushStatement();
      i += 1;
      continue;
    }
    if (ch === "&" && next === "&") {
      pushStatement();
      i += 2;
      continue;
    }
    if (ch === "&" && raw[i - 1] !== ">" && raw[i - 1] !== "<" && next !== ">") {
      // cmd.exe / bash background or sequential `&` (but not `2>&1` or `&> file`).
      pushStatement();
      i += 1;
      continue;
    }
    if (ch === "|" && next === "|") {
      pushStatement();
      i += 2;
      continue;
    }
    if (ch === "|") {
      pushSegment();
      i += 1;
      continue;
    }
    current += ch;
    i += 1;
  }
  pushStatement();
  return statements;
}

/** Tokenize one segment while preserving Windows backslashes and quoted paths. */
function tokenize(segment: string): string[] {
  const tokens: string[] = [];
  let current = "";
  let quote: "'" | '"' | null = null;
  let hasToken = false;

  const flush = () => {
    if (hasToken) tokens.push(current);
    current = "";
    hasToken = false;
  };

  for (let i = 0; i < segment.length; i += 1) {
    const ch = segment[i]!;
    if (quote) {
      if (ch === quote) {
        quote = null;
        hasToken = true;
        continue;
      }
      if (ch === "\\" && quote === '"' && (segment[i + 1] === '"' || segment[i + 1] === "\\")) {
        current += segment[i + 1];
        i += 1;
        hasToken = true;
        continue;
      }
      current += ch;
      hasToken = true;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      hasToken = true;
      continue;
    }
    if (/\s/.test(ch)) {
      flush();
      continue;
    }
    current += ch;
    hasToken = true;
  }
  flush();
  return tokens;
}

function hasUnquotedCommandSubstitution(segment: string): boolean {
  let quote: "'" | '"' | null = null;
  for (let i = 0; i < segment.length; i += 1) {
    const ch = segment[i]!;
    if (quote) {
      if (ch === "\\" && quote === '"') {
        i += 1;
        continue;
      }
      if (ch === quote) quote = null;
      // Command substitution also executes inside double quotes in PowerShell/bash.
      if (quote === '"' && ((ch === "$" && segment[i + 1] === "(") || ch === "`")) return true;
      continue;
    }
    if (ch === "'") {
      quote = "'";
      continue;
    }
    if (ch === '"') {
      quote = '"';
      continue;
    }
    if ((ch === "$" && segment[i + 1] === "(") || ch === "`") return true;
    // Bash/zsh process substitution `>(cmd)` / `<(cmd)` executes a command.
    if ((ch === ">" || ch === "<") && segment[i + 1] === "(") return true;
  }
  return false;
}

interface RedirectionResult {
  cleaned: string;
  targets: string[];
  unsafe: boolean;
  hadRedirect: boolean;
}

/** Remove output redirections (`>`, `>>`, `2>`, `&>`) from a segment and collect file targets. */
function extractRedirections(segment: string): RedirectionResult {
  let cleaned = "";
  const targets: string[] = [];
  let unsafe = false;
  let hadRedirect = false;
  let quote: "'" | '"' | null = null;

  const skipSpaces = (start: number): number => {
    let j = start;
    while (j < segment.length && /\s/.test(segment[j]!)) j += 1;
    return j;
  };
  const readTarget = (start: number): { value: string; end: number } => {
    let j = skipSpaces(start);
    if (j >= segment.length) return { value: "", end: j };
    const q = segment[j];
    if (q === "'" || q === '"') {
      let value = "";
      j += 1;
      while (j < segment.length && segment[j] !== q) {
        if (segment[j] === "\\" && q === '"' && j + 1 < segment.length) {
          value += segment[j + 1];
          j += 2;
          continue;
        }
        value += segment[j];
        j += 1;
      }
      if (segment[j] === q) j += 1;
      return { value, end: j };
    }
    let value = "";
    while (j < segment.length && !/\s/.test(segment[j]!) && !";|&<>".includes(segment[j]!)) {
      value += segment[j];
      j += 1;
    }
    return { value, end: j };
  };

  for (let i = 0; i < segment.length; i += 1) {
    const ch = segment[i]!;
    if (quote) {
      cleaned += ch;
      if (ch === "\\" && quote === '"' && i + 1 < segment.length) {
        cleaned += segment[i + 1];
        i += 1;
        continue;
      }
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      cleaned += ch;
      continue;
    }

    let opStart = -1;
    let opLen = 0;
    let prefixDigits = 0;
    if (ch === "&" && segment[i + 1] === ">") {
      opStart = i;
      opLen = segment[i + 2] === ">" ? 3 : 2;
    } else if (ch === ">") {
      opStart = i;
      opLen = segment[i + 1] === ">" ? 2 : 1;
    } else if ((ch === "1" || ch === "2") && segment[i + 1] === ">") {
      opStart = i;
      opLen = segment[i + 2] === ">" ? 3 : 2;
      prefixDigits = 1;
    }
    if (opStart >= 0) {
      hadRedirect = true;
      let j = i + opLen;
      if (prefixDigits === 0 && opLen === 1 && segment[j] === "|") {
        j += 1; // >| clobber
      }
      // `2>&1`, `>&2` are file-descriptor duplications, not file writes.
      const afterSpaces = skipSpaces(j);
      if (segment[j] === "&" || segment[afterSpaces] === "&") {
        let k = segment[j] === "&" ? j + 1 : afterSpaces + 1;
        while (k < segment.length && /[0-9-]/.test(segment[k]!)) k += 1;
        i = k - 1;
        cleaned += " ";
        continue;
      }
      const { value, end } = readTarget(j);
      i = end - 1;
      cleaned += " ";
      if (!value) {
        unsafe = true;
        continue;
      }
      const lower = value.toLowerCase();
      if (SAFE_REDIRECTION_SINKS.has(lower)) continue;
      if (value.includes("$") || value.includes("%") || value.includes("`") || /[*?]/.test(value)) {
        unsafe = true;
        continue;
      }
      targets.push(value);
      continue;
    }
    cleaned += ch;
  }
  return { cleaned: cleaned.replace(/\s+/g, " ").trim(), targets, unsafe, hadRedirect };
}

function commandBase(token: string): { name: string; isScriptFile: boolean } {
  const parts = token.split(/[\\/]/);
  const file = (parts[parts.length - 1] ?? token).toLowerCase();
  if (file.endsWith(".ps1") || file.endsWith(".sh") || file.endsWith(".bat") || file.endsWith(".cmd")) {
    if (file.endsWith(".ps1")) return { name: file, isScriptFile: true };
  }
  const stripped = file.replace(/\.(exe|cmd|bat|com)$/i, "");
  return { name: stripped, isScriptFile: false };
}

function isDynamicToken(token: string): boolean {
  return token.includes("$") || token.includes("%") || token.includes("`") || /[*?]/.test(token);
}

/** Evaluate a CLI boolean flag with optional `=value` / `false` argument forms. */
function booleanFlagValue(args: readonly string[], flag: string): boolean {
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i]!;
    if (arg === flag) {
      const next = args[i + 1];
      if (next && /^(true|false|0|1)$/i.test(next)) {
        return next === "1" || next.toLowerCase() === "true";
      }
      return true;
    }
    if (arg.startsWith(`${flag}=`)) {
      const value = arg.slice(flag.length + 1).toLowerCase();
      return value !== "false" && value !== "0";
    }
  }
  return false;
}

function resolveIntentPath(raw: string, cwd: string | null): string | null {
  const trimmed = raw.trim();
  if (!trimmed || isDynamicToken(trimmed)) return null;
  const expanded = expandHomePath(trimmed);
  if (isAbsolute(expanded)) return resolve(expanded);
  if (!cwd) return null;
  return resolve(cwd, expanded);
}

function readResult(reason: string): SegmentClassification {
  return { kind: "read", paths: [], reason };
}

function fileWriteResult(paths: string[], reason: string): SegmentClassification {
  if (paths.length === 0) {
    return { kind: "workspace_write", paths: [], reason: `${reason}（无法确定写入路径）` };
  }
  return { kind: "file_write", paths, reason };
}

function workspaceResult(reason: string): SegmentClassification {
  return { kind: "workspace_write", paths: [], reason };
}

function normalizeSubcommand(args: string[]): { sub?: string; rest: string[] } {
  let i = 0;
  while (i < args.length) {
    const arg = args[i]!;
    if (arg === "-C" || arg === "-c" || arg === "--git-dir" || arg === "--work-tree" || arg === "--namespace") {
      i += 2;
      continue;
    }
    if (arg.startsWith("-")) {
      i += 1;
      continue;
    }
    return { sub: arg.toLowerCase(), rest: args.slice(i + 1) };
  }
  return { rest: [] };
}

function classifyGit(args: string[]): SegmentClassification {
  if (args.some((a) => a === "--version" || a === "-v")) return readResult("git version");
  const { sub, rest } = normalizeSubcommand(args);
  if (!sub) return readResult("git 无子命令");
  if (GIT_READ_SUBCOMMANDS.has(sub)) {
    // Several read subcommands accept `--output=<file>` (e.g. git diff/log/show), which writes a file.
    if (rest.some((arg) => arg === "--output" || arg.startsWith("--output="))) {
      return workspaceResult(`git ${sub} --output 写入输出文件`);
    }
    return readResult(`git ${sub} 只读`);
  }
  if (sub === "branch") {
    let positional = 0;
    for (let i = 0; i < rest.length; i += 1) {
      const arg = rest[i]!;
      if (GIT_BRANCH_MUTATING_FLAGS.has(arg)) return workspaceResult(`git branch ${arg} 修改分支`);
      if (
        arg.startsWith("--delete=")
        || arg.startsWith("--move=")
        || arg.startsWith("--copy=")
        || arg.startsWith("--set-upstream-to=")
      ) {
        return workspaceResult(`git branch ${arg} 修改分支`);
      }
      if (GIT_BRANCH_VALUE_FLAGS.has(arg)) {
        i += 1;
        continue;
      }
      if (arg.startsWith("-")) continue;
      positional += 1;
    }
    return positional > 0 ? workspaceResult("git branch 创建/修改分支") : readResult("git branch 列出分支");
  }
  if (sub === "stash") {
    const action = rest.find((a) => !a.startsWith("-"))?.toLowerCase();
    if (action === "list" || action === "show") return readResult(`git stash ${action} 只读`);
    return workspaceResult("git stash 修改工作区");
  }
  if (sub === "remote") {
    const action = rest.find((a) => !a.startsWith("-"))?.toLowerCase();
    if (!action || action === "show" || action === "get-url") return readResult("git remote 只读");
    return workspaceResult("git remote 修改配置");
  }
  if (sub === "tag") {
    const listing = rest.length === 0 || rest.every((a) => a.startsWith("-") && (a === "-l" || a === "--list" || a.startsWith("--sort") || a.startsWith("--format")));
    if (listing) return readResult("git tag 列出标签");
    return workspaceResult("git tag 修改标签");
  }
  if (sub === "config") {
    const action = rest.find((a) => !a.startsWith("-"))?.toLowerCase();
    if (rest.some((a) => a.startsWith("--get") || a === "-l" || a === "--list" || a.startsWith("--show-"))) {
      return readResult("git config 读取");
    }
    if (!action && rest.length === 0) return readResult("git config 列出");
    return workspaceResult("git config 修改配置");
  }
  if (sub === "reflog") {
    const action = rest.find((a) => !a.startsWith("-"))?.toLowerCase();
    if (!action || action === "show") return readResult("git reflog 只读");
    return workspaceResult("git reflog 修改引用日志");
  }
  return workspaceResult(`git ${sub} 可能修改仓库或工作区`);
}

function classifyPackageManager(name: string, args: string[], cwd: string | null): SegmentClassification {
  if (args.length === 0) return readResult(`${name} 无操作`);
  const first = args[0]!.toLowerCase();
  if (first === "-v" || first === "--version" || first === "version" || first === "--help" || first === "-h") {
    return readResult(`${name} 版本/帮助`);
  }
  if (first === "exec" || first === "x" || first === "dlx") {
    let i = 1;
    while (i < args.length && (args[i]!.startsWith("-") || args[i] === "--")) i += 1;
    if (i >= args.length) return workspaceResult(`${name} exec 未指定命令`);
    return classifyTokens(args.slice(i), cwd);
  }
  if (first === "config") {
    const action = args[1]?.toLowerCase();
    if (!action || action === "get" || action === "list" || action === "ls") return readResult(`${name} config 读取`);
    return workspaceResult(`${name} config 修改`);
  }
  if (PACKAGE_READ_SUBCOMMANDS.has(first)) return readResult(`${name} ${first} 只读`);
  if (PACKAGE_WRITE_SUBCOMMANDS.has(first)) return workspaceResult(`${name} ${first} 可能写入依赖或工作区`);
  // Unknown package manager subcommands (scripts, npm test, etc.) are conservatively workspace-wide.
  return workspaceResult(`${name} ${first} 可能执行脚本或写入`);
}

function classifyPowerShellFileWriter(name: string, args: string[], cwd: string | null): SegmentClassification {
  const paths: string[] = [];
  const valueFlags = new Set(["-value", "-encoding", "-inputobject", "-width", "-delimiter", "-stream"]);
  const pathFlags = new Set(["-path", "-filepath", "-literalpath", "-destination"]);
  let expectSkip = false;
  let sawPositional = false;
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i]!;
    if (expectSkip) {
      expectSkip = false;
      continue;
    }
    const lower = arg.toLowerCase();
    if (pathFlags.has(lower)) {
      const val = args[i + 1];
      if (!val) return workspaceResult(`${name} 缺少路径`);
      paths.push(val);
      i += 1;
      continue;
    }
    if (valueFlags.has(lower)) {
      expectSkip = true;
      continue;
    }
    if (lower === "-append" || lower === "-force" || lower === "-noclobber" || lower === "-nonewline") {
      continue;
    }
    if (arg.startsWith("-")) {
      // Unknown switch; if next token does not look like a switch, skip it as a value.
      if (args[i + 1] && !args[i + 1]!.startsWith("-")) expectSkip = true;
      continue;
    }
    if (!sawPositional) {
      paths.push(arg);
      sawPositional = true;
    }
  }
  const resolved: string[] = [];
  for (const raw of paths) {
    const path = resolveIntentPath(raw, cwd);
    if (!path) return workspaceResult(`${name} 写入动态路径`);
    resolved.push(path);
  }
  return fileWriteResult(resolved, `${name} 写入指定文件`);
}

function classifyCd(args: string[], currentCwd: string | null): SegmentClassification {
  let target = args.find((a) => !a.startsWith("-")) ?? "";
  const pathFlagIdx = args.findIndex((a) => a.toLowerCase() === "-path" || a.toLowerCase() === "-literalpath");
  if (pathFlagIdx >= 0) target = args[pathFlagIdx + 1] ?? "";
  if (!target || target === "-" || isDynamicToken(target)) {
    return { kind: "read", paths: [], reason: "切换目录（后续相对路径按工作区级处理）", newCwd: null };
  }
  const expanded = expandHomePath(target);
  if (isAbsolute(expanded)) {
    return { kind: "read", paths: [], reason: "切换目录", newCwd: resolve(expanded) };
  }
  if (currentCwd) {
    return { kind: "read", paths: [], reason: "切换目录", newCwd: resolve(currentCwd, expanded) };
  }
  return { kind: "read", paths: [], reason: "切换目录", newCwd: null };
}

function classifyTokens(tokens: string[], cwd: string | null): SegmentClassification {
  const args = tokens.filter((t) => t.length > 0);
  if (args.length === 0) return readResult("空命令");

  // Skip leading VAR=value environment assignments.
  let start = 0;
  while (start < args.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(args[start]!)) start += 1;
  if (start >= args.length) return readResult("环境变量赋值");

  // PowerShell call operator: `& "C:\...\node.exe" -v`
  if (args[start] === "&" && args[start + 1]) start += 1;
  if (args[start] === "sudo" || args[start] === "command" || args[start] === "nohup") start += 1;
  if (start >= args.length) return readResult("空命令");

  const rawCommand = args[start]!;
  const { name, isScriptFile } = commandBase(rawCommand);
  const rest = args.slice(start + 1);

  if (isScriptFile) return workspaceResult(`执行脚本 ${name}`);

  if (name === "cd" || name === "chdir" || name === "set-location" || name === "sl" || name === "pushd" || name === "push-location") {
    return classifyCd(rest, cwd);
  }
  if (name === "popd" || name === "pop-location") {
    return { kind: "read", paths: [], reason: "返回目录", newCwd: null };
  }

  // Transparent wrappers.
  if (name === "env") {
    if (rest.some((arg) => arg === "-S" || arg === "--split-string" || arg.startsWith("--split-string="))) {
      return workspaceResult("env -S 按字符串拆分执行命令");
    }
    let i = 0;
    while (i < rest.length) {
      const arg = rest[i]!;
      if (arg === "--") {
        i += 1;
        break;
      }
      if (arg === "-u" || arg === "--unset" || arg === "-C" || arg === "--chdir") {
        i += 2;
        continue;
      }
      if (arg.startsWith("-")) {
        i += 1;
        continue;
      }
      if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(arg)) {
        i += 1;
        continue;
      }
      break;
    }
    if (i >= rest.length) return readResult("env 环境变量查询");
    return classifyTokens(rest.slice(i), cwd);
  }
  if (name === "npx" || name === "pnpx" || name === "bunx") {
    let i = 0;
    while (i < rest.length && (rest[i] === "--yes" || rest[i] === "-y" || rest[i] === "--no-install" || rest[i] === "--")) i += 1;
    if (i >= rest.length) return workspaceResult(`${name} 未指定命令`);
    return classifyTokens(rest.slice(i), cwd);
  }
  if (name === "npm" || name === "pnpm" || name === "yarn" || name === "bun") {
    if (rest[0]?.toLowerCase() === "exec" || rest[0] === "x") {
      let i = 1;
      while (i < rest.length && (rest[i]!.startsWith("-") || rest[i] === "--")) i += 1;
      if (i < rest.length) return classifyTokens(rest.slice(i), cwd);
    }
    return classifyPackageManager(name, rest, cwd);
  }
  if (name === "powershell" || name === "pwsh") {
    const idx = rest.findIndex((a) => /^-(command|c)$/i.test(a));
    if (idx >= 0) {
      const inner = rest.slice(idx + 1).join(" ");
      if (!inner.trim()) return readResult("PowerShell 空命令");
      return classifyTokens(tokenize(inner), cwd);
    }
    if (rest.some((a) => /^-(encodedcommand|enc|e)$/i.test(a))) {
      return workspaceResult("PowerShell 编码命令");
    }
    if (rest.length === 0) return readResult("PowerShell 交互会话");
    return workspaceResult("PowerShell 执行脚本或参数");
  }
  if (name === "cmd") {
    const idx = rest.findIndex((a) => /^\/[ck]$/i.test(a));
    if (idx >= 0) {
      const inner = rest.slice(idx + 1).join(" ");
      if (!inner.trim()) return readResult("cmd 空命令");
      return classifyTokens(tokenize(inner), cwd);
    }
    return workspaceResult("cmd 执行批处理");
  }
  if (name === "bash" || name === "sh" || name === "zsh" || name === "dash" || name === "fish") {
    const idx = rest.findIndex((a) => a === "-c" || a === "-lc");
    if (idx === rest.length - 1) {
      const inner = rest[idx + 1];
      if (inner !== undefined) return classifyTokens(tokenize(inner), cwd);
    }
    if (idx >= 0) {
      const inner = rest.slice(idx + 1).join(" ");
      if (inner.trim()) return classifyTokens(tokenize(inner), cwd);
    }
    return workspaceResult(`${name} 执行脚本`);
  }

  if (name === "git") return classifyGit(rest);

  if (name === "node" || name === "nodejs") {
    const nonFlag = rest.filter((a) => !a.startsWith("-"));
    if (nonFlag.length === 0 && rest.some((a) => a === "-v" || a === "--version")) {
      return readResult("node 版本");
    }
    return workspaceResult("node 执行脚本/代码");
  }
  if (name === "tsc") {
    return booleanFlagValue(rest, "--noEmit")
      ? readResult("tsc --noEmit 类型检查")
      : workspaceResult("tsc 可能输出构建产物");
  }
  if (name === "eslint") {
    const writes = booleanFlagValue(rest, "--fix")
      || rest.some(
        (a) => a === "--cache" || a.startsWith("--cache=") || a === "--output-file" || a === "-o" || a.startsWith("--output-file="),
      );
    return writes ? workspaceResult("eslint 修复/写缓存") : readResult("eslint 检查");
  }
  if (name === "tee") {
    const paths: string[] = [];
    for (const arg of rest) {
      if (arg === "-a" || arg === "--append" || arg === "-i" || arg === "--ignore-interrupts" || arg === "--") continue;
      if (arg.startsWith("-")) continue;
      const resolved = resolveIntentPath(arg, cwd);
      if (!resolved) return workspaceResult("tee 写入动态路径");
      paths.push(resolved);
    }
    return fileWriteResult(paths, "tee 写入指定文件");
  }
  if (name === "set-content" || name === "sc" || name === "add-content" || name === "ac" || name === "out-file") {
    return classifyPowerShellFileWriter(name, rest, cwd);
  }
  if (name === "find") {
    if (rest.some((a) => a === "-delete" || a === "-exec" || a === "-execdir" || a === "-ok" || a === "-okdir" || a === "-fprint" || a === "-fprintf" || a === "-fls")) {
      return workspaceResult("find 删除/执行/写文件");
    }
    return readResult("find 查找");
  }
  if (name === "sort" && rest.some((a) => a === "-o" || a.startsWith("-o") || a.startsWith("--output"))) {
    return workspaceResult("sort 输出到文件");
  }
  if (name === "sed") {
    return rest.some((a) => a === "-i" || a.startsWith("-i") || a.startsWith("--in-place"))
      ? workspaceResult("sed 原地修改文件")
      : readResult("sed 只读过滤");
  }
  if (name === "awk" || name === "gawk") return workspaceResult("awk 可执行系统调用/重定向");
  if (READ_COMMANDS.has(name)) return readResult(`${name} 只读`);
  if (DELETE_MOVE_COMMANDS.has(name)) return workspaceResult(`${name} 删除/移动/修改文件系统`);
  if (SCRIPT_COMMANDS.has(name)) return workspaceResult(`${name} 可能执行脚本或写入`);
  if (BUILD_TEST_COMMANDS.has(name)) return workspaceResult(`${name} 构建/测试可能写入产物`);
  if (name === "curl" || name === "wget" || name === "invoke-webrequest" || name === "iwr" || name === "invoke-restmethod" || name === "irm") {
    return rest.some((a) => a.startsWith("-o") || a.startsWith("-O") || a.includes("outfile"))
      ? workspaceResult(`${name} 下载写入文件`)
      : readResult(`${name} 网络查询（无输出文件参数）`);
  }
  if (name === "rg" || name === "grep" || name === "findstr") return readResult(`${name} 只读搜索`);
  if (name === "env" || name === "printenv") return readResult("环境变量查询");
  if (name === "icacls" || name === "attrib") return workspaceResult("修改权限/属性");
  return workspaceResult(`未知命令 ${name}（保守按工作区级写入处理）`);
}

function classifyPipeline(pipeline: string[], cwd: string | null): SegmentClassification {
  const filePaths = new Set<string>();
  let workspaceReason = "";
  let readReason = "";
  let cwdChange: string | null | undefined;

  for (const segment of pipeline) {
    // Check command/process substitution on the raw segment before redirections are stripped,
    // so constructs like `cat <(rm -rf x)` or `>(cmd)` cannot slip through as read-only/file-only.
    if (hasUnquotedCommandSubstitution(segment)) {
      workspaceReason = "命令中包含命令替换或进程替换";
      break;
    }
    const redirection = extractRedirections(segment);
    if (redirection.unsafe) {
      workspaceReason = "输出重定向目标无法静态解析";
      break;
    }

    let resolvedRedirects: string[] = [];
    if (redirection.targets.length > 0) {
      for (const target of redirection.targets) {
        const resolved = resolveIntentPath(target, cwd);
        if (!resolved) {
          workspaceReason = `输出重定向目标无法静态解析：${target}`;
          break;
        }
        resolvedRedirects.push(resolved);
      }
      if (workspaceReason) break;
    }

    // PowerShell variable assignments are neutral unless they embed command substitution.
    if (/^\s*\$[A-Za-z_][\w:]*\s*=/.test(redirection.cleaned)) {
      if (redirection.cleaned.includes("$(") || redirection.cleaned.includes("`")) {
        workspaceReason = "变量赋值中包含命令替换";
        break;
      }
      for (const p of resolvedRedirects) filePaths.add(p);
      continue;
    }

    if (hasUnquotedCommandSubstitution(redirection.cleaned)) {
      workspaceReason = "命令中包含命令替换";
      break;
    }

    const tokens = tokenize(redirection.cleaned);
    if (tokens.length === 0) {
      for (const p of resolvedRedirects) filePaths.add(p);
      continue;
    }
    const classification = classifyTokens(tokens, cwd);

    if (classification.newCwd !== undefined) {
      cwdChange = classification.newCwd;
    }
    if (classification.kind === "workspace_write") {
      workspaceReason = classification.reason;
      break;
    }
    if (classification.kind === "file_write") {
      for (const p of classification.paths) filePaths.add(p);
      for (const p of resolvedRedirects) filePaths.add(p);
      continue;
    }
    // Read command: any output redirection turns the step into a file write.
    if (resolvedRedirects.length > 0) {
      for (const p of resolvedRedirects) filePaths.add(p);
      readReason = `只读命令输出重定向到文件（${classification.reason}）`;
    } else {
      readReason = classification.reason;
    }
  }

  if (workspaceReason) {
    return { kind: "workspace_write", paths: [], reason: workspaceReason, ...(cwdChange !== undefined ? { newCwd: cwdChange } : {}) };
  }
  if (filePaths.size > 0) {
    return {
      kind: "file_write",
      paths: [...filePaths],
      reason: readReason.includes("重定向") ? readReason : "命令安全解析为单/多文件写入",
      ...(cwdChange !== undefined ? { newCwd: cwdChange } : {}),
    };
  }
  return {
    kind: "read",
    paths: [],
    reason: readReason || "只读命令",
    ...(cwdChange !== undefined ? { newCwd: cwdChange } : {}),
  };
}

/**
 * Classify a shell command as read-only, explicit file write, or conservative workspace-wide write.
 * Wrappers (`powershell -Command`, `cmd /c`), encoding preambles and compound commands are handled.
 */
export function classifyCommand(rawCommand: string, cwd?: string): CommandIntent {
  const raw = String(rawCommand ?? "");
  if (raw.length > MAX_ANALYZE_CHARS) {
    return {
      kind: "workspace_write",
      scope: "workspace",
      paths: [],
      reason: "命令过长，无法安全静态解析（保守按工作区级写入处理）",
      cleaned: singleLine(raw, 4000),
    };
  }
  const analysis = stripCommandBoilerplateForAnalysis(raw);
  const cleaned = singleLine(analysis || raw.trim(), 4000);
  if (!analysis.trim()) {
    return { kind: "read", scope: "none", paths: [], reason: "空命令", cleaned: "" };
  }

  let currentCwd: string | null = cwd && cwd.trim() ? resolve(cwd.trim()) : null;
  const statements = splitCommand(analysis);
  const filePaths = new Set<string>();
  let workspaceReason = "";
  const readReasons: string[] = [];

  for (const pipeline of statements) {
    const result = classifyPipeline(pipeline, currentCwd);
    if (result.newCwd !== undefined) currentCwd = result.newCwd;
    if (result.kind === "workspace_write") {
      workspaceReason = result.reason;
      break;
    }
    if (result.kind === "file_write") {
      for (const p of result.paths) filePaths.add(p);
      readReasons.push(result.reason);
    } else {
      readReasons.push(result.reason);
    }
  }

  if (workspaceReason) {
    return { kind: "workspace_write", scope: "workspace", paths: [], reason: workspaceReason, cleaned };
  }
  if (filePaths.size > 0) {
    return {
      kind: "file_write",
      scope: "file",
      paths: [...filePaths],
      reason: readReasons.join("；") || "显式文件写入",
      cleaned,
    };
  }
  return {
    kind: "read",
    scope: "none",
    paths: [],
    reason: readReasons.join("；") || "只读命令",
    cleaned,
  };
}

/** Combine several command classifications (e.g. `run_checks` or edit + verify). */
export function combineCommandIntents(intents: readonly CommandIntent[]): CommandIntent {
  const paths = new Set<string>();
  const reasons: string[] = [];
  const cleanedParts: string[] = [];
  for (const intent of intents) {
    if (!intent) continue;
    if (intent.kind === "workspace_write") {
      return {
        kind: "workspace_write",
        scope: "workspace",
        paths: [],
        reason: intent.reason,
        cleaned: intent.cleaned,
      };
    }
    if (intent.kind === "file_write") {
      for (const p of intent.paths) paths.add(p);
    }
    if (intent.reason) reasons.push(intent.reason);
    if (intent.cleaned) cleanedParts.push(intent.cleaned);
  }
  if (paths.size > 0) {
    return {
      kind: "file_write",
      scope: "file",
      paths: [...paths],
      reason: reasons.join("；") || "显式文件写入",
      cleaned: cleanedParts.join(" && "),
    };
  }
  return {
    kind: "read",
    scope: "none",
    paths: [],
    reason: reasons.join("；") || "只读命令",
    cleaned: cleanedParts.join(" && "),
  };
}

/** Classify a `run_checks` batch. */
export function classifyCommandList(commands: readonly string[], cwd?: string): CommandIntent {
  if (commands.length === 0) {
    return { kind: "read", scope: "none", paths: [], reason: "无检查命令", cleaned: "" };
  }
  return combineCommandIntents(commands.map((cmd) => classifyCommand(cmd, cwd)));
}
