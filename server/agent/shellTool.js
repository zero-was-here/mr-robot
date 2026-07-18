import { spawn } from "node:child_process";
import path from "node:path";
import { resolveWorkspacePath, WORKSPACE_ROOT } from "./workspace.js";

const DEFAULT_TIMEOUT_MS = parsePositiveInteger(
  process.env.AGENT_SHELL_TIMEOUT_MS || "120000"
);
const MAX_OUTPUT_CHARS = 32000;
const MAX_COMMAND_CHARS = 2400;
const DEFAULT_CWD = WORKSPACE_ROOT;
const DEFAULT_PATH = buildShellPath(process.env.PATH);

const blockedPatterns = [
  {
    pattern: /\bsudo\b/,
    reason: "sudo is blocked for the local agent"
  },
  {
    pattern: /\brm\s+[^|;&]*-[^\n|;&]*r[^\n|;&]*f|\brm\s+[^|;&]*-[^\n|;&]*f[^\n|;&]*r/i,
    reason: "recursive forced deletion is blocked"
  },
  {
    pattern: /\bfind\b[\s\S]*\s-delete\b/i,
    reason: "find -delete is blocked"
  },
  {
    pattern: /\b(?:unlink|srm)\b/i,
    reason: "direct file removal commands are blocked"
  },
  {
    pattern: /\b(?:mkfs|shutdown|reboot|halt)\b/i,
    reason: "disk and power-management commands are blocked"
  },
  {
    pattern: /\bdiskutil\s+(?:erase|partition|apfs\s+delete|unmountDisk)\b/i,
    reason: "destructive diskutil commands are blocked"
  },
  {
    pattern: /\bdd\b[^|;&]*\bof=\/dev\//i,
    reason: "raw disk writes are blocked"
  },
  {
    pattern: /\b(?:curl|wget)\b[\s\S]*\|\s*(?:sh|bash|zsh)\b/i,
    reason: "piping remote scripts into a shell is blocked"
  },
  {
    pattern: /\bchmod\s+-R\s+777\b/i,
    reason: "recursive world-writable permissions are blocked"
  },
  {
    pattern: /\bchown\s+-R\b/i,
    reason: "recursive ownership changes are blocked"
  }
];

export async function runShellCommand(command, options = {}) {
  const normalizedCommand = normalizeCommand(command);
  const validation = validateShellCommand(normalizedCommand);

  if (!validation.ok) {
    return {
      ok: false,
      blocked: true,
      command: normalizedCommand,
      cwd: DEFAULT_CWD,
      exitCode: null,
      output: validation.reason
    };
  }

  const cwd = options.cwd || DEFAULT_CWD;
  const timeoutMs = options.timeoutMs || DEFAULT_TIMEOUT_MS;
  const signal = options.signal;

  if (signal?.aborted) {
    return {
      ok: false,
      blocked: false,
      command: normalizedCommand,
      cwd,
      exitCode: null,
      output: "[command cancelled before start]"
    };
  }

  return new Promise((resolve) => {
    const child = spawn("zsh", ["-lc", normalizedCommand], {
      cwd,
      env: getShellEnvironment(),
      stdio: ["ignore", "pipe", "pipe"]
    });

    let output = "";
    let didTimeout = false;
    let didAbort = false;

    const abortCommand = () => {
      didAbort = true;
      child.kill("SIGTERM");
    };

    signal?.addEventListener("abort", abortCommand, { once: true });

    const timer = setTimeout(() => {
      didTimeout = true;
      child.kill("SIGTERM");
    }, timeoutMs);

    child.stdout.on("data", (chunk) => {
      output = appendOutput(output, chunk);
    });

    child.stderr.on("data", (chunk) => {
      output = appendOutput(output, chunk);
    });

    child.on("error", (error) => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", abortCommand);
      resolve({
        ok: false,
        blocked: false,
        command: normalizedCommand,
        cwd,
        exitCode: null,
        output: error.message
      });
    });

    child.on("close", (exitCode) => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", abortCommand);
      resolve({
        ok: !didTimeout && !didAbort && exitCode === 0,
        blocked: false,
        command: normalizedCommand,
        cwd,
        exitCode,
        output: didAbort
          ? appendOutput(output, "\n[cancelled]")
          : didTimeout
            ? appendOutput(output, `\n[terminated after ${timeoutMs}ms]`)
            : output.trim() || "[no output]"
      });
    });
  });
}

export async function runShellTool(input = {}, context = {}) {
  const invocation = resolveShellInvocation(input);

  if (!invocation.ok) {
    return {
      ok: false,
      blocked: Boolean(invocation.blocked),
      command: invocation.command,
      cwd: invocation.cwd,
      exitCode: null,
      output: invocation.reason
    };
  }

  return runShellCommand(invocation.command, {
    cwd: invocation.cwd,
    signal: context.signal
  });
}

export function resolveShellInvocation(input = {}) {
  let command = normalizeWorkspaceReferences(
    typeof input.command === "string" ? input.command : ""
  ).trim();
  let target = resolveWorkspacePath(input.cwd || ".");

  if (!target.ok) {
    return {
      ok: false,
      blocked: true,
      command,
      cwd: WORKSPACE_ROOT,
      reason: target.reason
    };
  }

  if (/^cd(?:\s+[^;&]+)?\s*$/i.test(command)) {
    return {
      ok: false,
      blocked: false,
      command,
      cwd: target.path,
      reason: "a standalone cd does not persist; pass the desired directory in the shell cwd field"
    };
  }

  for (let depth = 0; depth < 4; depth += 1) {
    const leadingCd = parseLeadingCd(command);

    if (!leadingCd) {
      break;
    }

    const cdPath = resolveCdPath(leadingCd.path, target.path);
    const nextTarget = resolveWorkspacePath(cdPath);

    if (!nextTarget.ok) {
      return {
        ok: false,
        blocked: true,
        command,
        cwd: target.path,
        reason: nextTarget.reason
      };
    }

    target = nextTarget;
    command = leadingCd.command.trim();
  }

  command = normalizeWorkingDirectoryReferences(command, target.path).trim();

  return {
    ok: true,
    blocked: false,
    command,
    cwd: target.path,
    relativeCwd: target.relativePath
  };
}

function normalizeWorkspaceReferences(command) {
  return String(command || "").split(WORKSPACE_ROOT).join(".");
}

function normalizeWorkingDirectoryReferences(command, cwd) {
  const relativeCwd = path.relative(WORKSPACE_ROOT, cwd);

  if (!relativeCwd || relativeCwd.startsWith("..") || path.isAbsolute(relativeCwd)) {
    return command;
  }

  return String(command || "")
    .split(`${relativeCwd.split(path.sep).join("/")}/`)
    .join("");
}

function parseLeadingCd(command) {
  const match = /^cd\s+(?:"([^"]+)"|'([^']+)'|([^\s;&]+))\s*&&\s*([\s\S]+)$/i.exec(
    String(command || "").trim()
  );

  if (!match) {
    return null;
  }

  return {
    path: match[1] || match[2] || match[3],
    command: match[4]
  };
}

function resolveCdPath(cdPath, currentCwd) {
  const value = String(cdPath || "").trim();

  if (value === "~" || value.startsWith("~/")) {
    return path.resolve(process.env.HOME || WORKSPACE_ROOT, value.slice(2));
  }

  if (path.isAbsolute(value) || value === "." || value.startsWith("./") || value.startsWith("../")) {
    return path.resolve(currentCwd, value);
  }

  const workspaceCandidate = path.resolve(WORKSPACE_ROOT, value);
  const currentRelative = path.relative(WORKSPACE_ROOT, currentCwd);
  const currentRootSegment = currentRelative.split(path.sep).filter(Boolean)[0];
  const requestedRootSegment = value.split(/[\\/]/).filter(Boolean)[0];

  if (
    currentCwd === WORKSPACE_ROOT ||
    workspaceCandidate === currentCwd ||
    (currentRootSegment && requestedRootSegment === currentRootSegment)
  ) {
    return workspaceCandidate;
  }

  return path.resolve(currentCwd, value);
}

export function getShellEnvironment() {
  return {
    ...process.env,
    PATH: DEFAULT_PATH
  };
}

export function validateShellCommand(command) {
  if (!command) {
    return {
      ok: false,
      reason: "empty command"
    };
  }

  if (command.length > MAX_COMMAND_CHARS) {
    return {
      ok: false,
      reason: `command exceeds ${MAX_COMMAND_CHARS} characters`
    };
  }

  for (const blocked of blockedPatterns) {
    if (blocked.pattern.test(command)) {
      return {
        ok: false,
        reason: blocked.reason
      };
    }
  }

  return {
    ok: true
  };
}

export function getShellToolInfo() {
  return {
    name: "shell",
    description:
      "Run a zsh command on this Mac from the current workspace. It can use installed tools and install user-space tools. Some catastrophic commands are blocked by the server.",
    inputSchema: {
      type: "object",
      properties: {
        command: {
          type: "string"
        },
        cwd: {
          type: "string"
        },
        reason: {
          type: "string"
        }
      },
      required: ["command"]
    }
  };
}

function normalizeCommand(command) {
  return typeof command === "string" ? command.trim() : "";
}

function appendOutput(current, chunk) {
  const next = `${current}${chunk.toString()}`;

  if (next.length <= MAX_OUTPUT_CHARS) {
    return next;
  }

  return `${next.slice(0, MAX_OUTPUT_CHARS)}\n[output truncated]`;
}

function parsePositiveInteger(value) {
  const number = Number(value);

  if (!Number.isInteger(number) || number < 1) {
    throw new Error(`Invalid positive integer: ${value}`);
  }

  return number;
}

function buildShellPath(value) {
  const home = process.env.HOME || "";
  const entries = [
    value,
    home ? `${home}/.local/bin` : "",
    home ? `${home}/.cargo/bin` : "",
    "/opt/homebrew/bin",
    "/opt/homebrew/sbin",
    "/usr/local/bin",
    "/usr/local/sbin",
    "/usr/bin",
    "/bin",
    "/usr/sbin",
    "/sbin"
  ]
    .flatMap((entry) => String(entry || "").split(":"))
    .filter(Boolean);

  return Array.from(new Set(entries)).join(":");
}
