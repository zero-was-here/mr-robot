import { spawn } from "node:child_process";
import os from "node:os";

const DEFAULT_TIMEOUT_MS = parsePositiveInteger(
  process.env.AGENT_SHELL_TIMEOUT_MS || "120000"
);
const MAX_OUTPUT_CHARS = 32000;
const MAX_COMMAND_CHARS = 2400;
const DEFAULT_CWD = process.env.AGENT_CWD || os.homedir();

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

  return new Promise((resolve) => {
    const child = spawn("zsh", ["-lc", normalizedCommand], {
      cwd,
      env: process.env,
      stdio: ["ignore", "pipe", "pipe"]
    });

    let output = "";
    let didTimeout = false;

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
      resolve({
        ok: !didTimeout && exitCode === 0,
        blocked: false,
        command: normalizedCommand,
        cwd,
        exitCode,
        output: didTimeout
          ? appendOutput(output, `\n[terminated after ${timeoutMs}ms]`)
          : output.trim() || "[no output]"
      });
    });
  });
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
      "Run a zsh command on this Mac from the user's home directory. It can use installed tools and install user-space tools. Some catastrophic commands are blocked by the server.",
    inputSchema: {
      type: "object",
      properties: {
        command: {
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
