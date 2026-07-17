import { spawn } from "node:child_process";
import {
  getShellEnvironment,
  validateShellCommand
} from "./shellTool.js";
import { resolveWorkspacePath, WORKSPACE_ROOT } from "./workspace.js";

const MAX_PROCESS_OUTPUT_CHARS = 100_000;
const MAX_PROCESS_RECORDS = 24;
const processes = new Map();
let processSequence = 0;

export function getProcessToolInfos() {
  return [
    {
      name: "start_process",
      description:
        "Start a long-running command such as a dev server without waiting for it to exit. Returns a process_id for later reads, input, or stopping.",
      inputSchema: {
        type: "object",
        properties: {
          command: { type: "string" },
          cwd: { type: "string" }
        },
        required: ["command"]
      },
      handler: startProcess
    },
    {
      name: "read_process",
      description:
        "Read the latest output and status from a process started with start_process.",
      inputSchema: {
        type: "object",
        properties: {
          process_id: { type: "string" },
          max_chars: { type: "number" }
        },
        required: ["process_id"]
      },
      handler: readProcess
    },
    {
      name: "write_process",
      description:
        "Send text or a control character to the stdin of a running background process.",
      inputSchema: {
        type: "object",
        properties: {
          process_id: { type: "string" },
          data: { type: "string" },
          newline: { type: "boolean" }
        },
        required: ["process_id", "data"]
      },
      handler: writeProcess
    },
    {
      name: "stop_process",
      description:
        "Stop one background process previously started by this agent.",
      inputSchema: {
        type: "object",
        properties: {
          process_id: { type: "string" }
        },
        required: ["process_id"]
      },
      handler: stopProcess
    }
  ];
}

async function startProcess(input = {}) {
  const command = typeof input.command === "string" ? input.command.trim() : "";
  const validation = validateShellCommand(command);
  const target = resolveWorkspacePath(input.cwd || ".");

  if (!validation.ok) {
    return blocked("start_process", validation.reason, {
      command,
      path: input.cwd || "."
    });
  }

  if (!target.ok) {
    return blocked("start_process", target.reason, {
      command,
      path: input.cwd || "."
    });
  }

  const processId = `proc-${Date.now().toString(36)}-${++processSequence}`;
  const child = spawn("zsh", ["-lc", command], {
    cwd: target.path,
    env: getShellEnvironment(),
    stdio: ["pipe", "pipe", "pipe"]
  });
  const record = {
    id: processId,
    child,
    command,
    cwd: target.path,
    output: "",
    status: "running",
    exitCode: null,
    startedAt: Date.now(),
    endedAt: null
  };
  processes.set(processId, record);
  trimProcessRecords();

  child.stdout.on("data", (chunk) => appendProcessOutput(record, chunk));
  child.stderr.on("data", (chunk) => appendProcessOutput(record, chunk));
  child.on("error", (error) => {
    record.status = "failed";
    record.endedAt = Date.now();
    appendProcessOutput(record, error.message);
  });
  child.on("close", (exitCode, signal) => {
    record.exitCode = exitCode;
    record.status = signal ? `stopped (${signal})` : "exited";
    record.endedAt = Date.now();
  });

  await new Promise((resolve) => setTimeout(resolve, 120));

  return processResult(record, {
    ok: record.status === "running" || record.exitCode === 0,
    output: [
      `started ${processId} (pid ${child.pid})`,
      `status: ${record.status}`,
      record.output.trim() || "[no output yet]"
    ].join("\n")
  });
}

async function readProcess(input = {}) {
  const record = getProcess(input.process_id);

  if (!record) {
    return failed("read_process", `unknown process_id: ${input.process_id || ""}`, {
      path: input.process_id || ""
    });
  }

  const maxChars = clampInteger(input.max_chars, 500, 30_000, 12_000);
  const output = record.output.slice(-maxChars).trim() || "[no output yet]";

  return processResult(record, {
    ok: true,
    tool: "read_process",
    output: [
      `process_id: ${record.id}`,
      `status: ${record.status}`,
      `exitCode: ${record.exitCode ?? "none"}`,
      "output:",
      output
    ].join("\n")
  });
}

async function writeProcess(input = {}) {
  const record = getProcess(input.process_id);

  if (!record) {
    return failed("write_process", `unknown process_id: ${input.process_id || ""}`, {
      path: input.process_id || ""
    });
  }

  if (record.status !== "running" || !record.child.stdin.writable) {
    return failed("write_process", `process is not accepting input: ${record.status}`, {
      path: record.id
    });
  }

  const data = typeof input.data === "string" ? input.data : "";
  record.child.stdin.write(input.newline ? `${data}\n` : data);

  return processResult(record, {
    ok: true,
    tool: "write_process",
    output: `sent ${data.length + (input.newline ? 1 : 0)} character(s) to ${record.id}`
  });
}

async function stopProcess(input = {}) {
  const record = getProcess(input.process_id);

  if (!record) {
    return failed("stop_process", `unknown process_id: ${input.process_id || ""}`, {
      path: input.process_id || ""
    });
  }

  if (record.status === "running") {
    record.child.kill("SIGTERM");
    record.status = "stopping";
  }

  return processResult(record, {
    ok: true,
    tool: "stop_process",
    output: `stop requested for ${record.id}; status: ${record.status}`
  });
}

function processResult(record, overrides = {}) {
  return {
    ok: false,
    blocked: false,
    tool: "start_process",
    command: record.command,
    path: record.id,
    processId: record.id,
    pid: record.child.pid,
    cwd: record.cwd,
    exitCode: record.exitCode,
    status: record.status,
    output: record.output.trim() || "[no output yet]",
    ...overrides
  };
}

function getProcess(processId) {
  return typeof processId === "string" ? processes.get(processId.trim()) : null;
}

function appendProcessOutput(record, chunk) {
  const next = `${record.output}${chunk.toString()}`;
  record.output = next.length <= MAX_PROCESS_OUTPUT_CHARS
    ? next
    : `[earlier output truncated]\n${next.slice(-MAX_PROCESS_OUTPUT_CHARS)}`;
}

function trimProcessRecords() {
  if (processes.size <= MAX_PROCESS_RECORDS) {
    return;
  }

  for (const [processId, record] of processes) {
    if (record.status !== "running") {
      processes.delete(processId);
    }

    if (processes.size <= MAX_PROCESS_RECORDS) {
      return;
    }
  }
}

function clampInteger(value, min, max, fallback) {
  const number = Number(value);
  return Number.isInteger(number) ? Math.min(Math.max(number, min), max) : fallback;
}

function blocked(tool, output, extra = {}) {
  return {
    ok: false,
    blocked: true,
    tool,
    cwd: WORKSPACE_ROOT,
    output,
    ...extra
  };
}

function failed(tool, output, extra = {}) {
  return {
    ok: false,
    blocked: false,
    tool,
    cwd: WORKSPACE_ROOT,
    output,
    ...extra
  };
}

process.once("exit", () => {
  for (const record of processes.values()) {
    if (record.status === "running") {
      record.child.kill("SIGTERM");
    }
  }
});
