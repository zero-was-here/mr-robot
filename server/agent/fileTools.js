import { promises as fs } from "node:fs";
import path from "node:path";
import { resolveWorkspacePath, WORKSPACE_ROOT } from "./workspace.js";

const MAX_LIST_ENTRIES = 220;
const MAX_READ_CHARS = parseOptionalPositiveInteger(
  process.env.AGENT_MAX_READ_CHARS || "60000"
);
const MAX_WRITE_CHARS = parseOptionalPositiveInteger(
  process.env.AGENT_MAX_WRITE_CHARS || "300000"
);

export function getFileToolInfos() {
  return [
    {
      name: "list_files",
      description:
        "List files and folders inside the current workspace. Use this before editing unfamiliar projects.",
      inputSchema: {
        type: "object",
        properties: {
          path: {
            type: "string"
          },
          depth: {
            type: "number"
          }
        }
      },
      handler: listFiles
    },
    {
      name: "read_file",
      description:
        "Read a text file or a focused inclusive line range from the current workspace. Use this before changing existing files.",
      inputSchema: {
        type: "object",
        properties: {
          path: {
            type: "string"
          },
          start_line: {
            type: "number"
          },
          end_line: {
            type: "number"
          },
          line_numbers: {
            type: "boolean"
          }
        },
        required: ["path"]
      },
      handler: readFile
    },
    {
      name: "write_file",
      description:
        "Create, replace, or append to a text file inside the current workspace, creating parent folders when needed.",
      inputSchema: {
        type: "object",
        properties: {
          path: {
            type: "string"
          },
          content: {
            type: "string"
          },
          mode: {
            type: "string"
          }
        },
        required: ["path", "content"]
      },
      handler: writeFile
    }
  ];
}

async function listFiles(input = {}) {
  const target = resolveWorkspacePath(input.path || ".");

  if (!target.ok) {
    return blockedToolResult("list_files", target.reason, {
      path: input.path || "."
    });
  }

  const depth = clampInteger(input.depth, 1, 4, 2);
  const lines = [];
  let entryCount = 0;

  try {
    await walkDirectory(target.path, depth, lines, () => {
      entryCount += 1;
      return entryCount <= MAX_LIST_ENTRIES;
    });
  } catch (error) {
    return failedToolResult("list_files", error.message, {
      path: target.relativePath
    });
  }

  const truncated = entryCount > MAX_LIST_ENTRIES;

  return {
    ok: true,
    blocked: false,
    tool: "list_files",
    path: target.relativePath,
    cwd: WORKSPACE_ROOT,
    output: [
      `workspace: ${WORKSPACE_ROOT}`,
      `path: ${target.relativePath}`,
      ...lines,
      truncated ? `[truncated after ${MAX_LIST_ENTRIES} entries]` : ""
    ]
      .filter(Boolean)
      .join("\n")
  };
}

async function readFile(input = {}) {
  const target = resolveWorkspacePath(input.path);

  if (!target.ok) {
    return blockedToolResult("read_file", target.reason, {
      path: input.path || ""
    });
  }

  try {
    const stat = await fs.stat(target.path);

    if (!stat.isFile()) {
      return failedToolResult("read_file", "path is not a file", {
        path: target.relativePath
      });
    }

    const content = await fs.readFile(target.path, "utf8");
    const lines = content.split(/\r?\n/);
    const hasRange = Number.isInteger(Number(input.start_line)) ||
      Number.isInteger(Number(input.end_line));
    const startLine = hasRange
      ? clampInteger(input.start_line, 1, Math.max(lines.length, 1), 1)
      : 1;
    const endLine = hasRange
      ? clampInteger(
          input.end_line,
          startLine,
          Math.max(lines.length, startLine),
          Math.min(lines.length, startLine + 199)
        )
      : lines.length;
    const selectedLines = lines.slice(startLine - 1, endLine);
    const numbered = Boolean(input.line_numbers) || hasRange;
    const selected = numbered
      ? selectedLines
          .map((line, index) => `${startLine + index}: ${line}`)
          .join("\n")
      : selectedLines.join("\n");
    const truncated = selected.length > MAX_READ_CHARS;
    const output = [
      hasRange
        ? `lines ${startLine}-${endLine} of ${lines.length}`
        : "",
      truncated
        ? `${selected.slice(0, MAX_READ_CHARS)}\n[truncated]`
        : selected
    ]
      .filter(Boolean)
      .join("\n");

    return {
      ok: true,
      blocked: false,
      tool: "read_file",
      path: target.relativePath,
      cwd: WORKSPACE_ROOT,
      output
    };
  } catch (error) {
    return failedToolResult("read_file", error.message, {
      path: target.relativePath
    });
  }
}

async function writeFile(input = {}) {
  const target = resolveWorkspacePath(input.path);
  const content = typeof input.content === "string" ? input.content : "";
  const mode = input.mode === "append" ? "append" : "replace";

  if (!target.ok) {
    return blockedToolResult("write_file", target.reason, {
      path: input.path || ""
    });
  }

  if (content.length > MAX_WRITE_CHARS) {
    return blockedToolResult(
      "write_file",
      `content exceeds ${MAX_WRITE_CHARS} characters`,
      {
        path: target.relativePath
      }
    );
  }

  try {
    await fs.mkdir(path.dirname(target.path), {
      recursive: true
    });
    if (mode === "append") {
      await fs.appendFile(target.path, content, "utf8");
    } else {
      await fs.writeFile(target.path, content, "utf8");
    }

    return {
      ok: true,
      blocked: false,
      tool: "write_file",
      path: target.relativePath,
      cwd: WORKSPACE_ROOT,
      output: `${mode === "append" ? "appended" : "wrote"} ${
        content.length
      } characters to ${target.relativePath}`
    };
  } catch (error) {
    return failedToolResult("write_file", error.message, {
      path: target.relativePath
    });
  }
}

async function walkDirectory(dirPath, depth, lines, shouldContinue, prefix = "") {
  if (!shouldContinue()) {
    return;
  }

  const entries = await fs.readdir(dirPath, {
    withFileTypes: true
  });

  entries.sort((left, right) => {
    if (left.isDirectory() !== right.isDirectory()) {
      return left.isDirectory() ? -1 : 1;
    }

    return left.name.localeCompare(right.name);
  });

  for (const entry of entries) {
    if (!shouldContinue()) {
      return;
    }

    if (entry.name === "node_modules" || entry.name === ".git") {
      continue;
    }

    const label = `${prefix}${entry.name}${entry.isDirectory() ? "/" : ""}`;
    lines.push(label);

    if (entry.isDirectory() && depth > 1) {
      await walkDirectory(
        path.join(dirPath, entry.name),
        depth - 1,
        lines,
        shouldContinue,
        `${prefix}${entry.name}/`
      );
    }
  }
}

function blockedToolResult(tool, output, extra = {}) {
  return {
    ok: false,
    blocked: true,
    tool,
    cwd: WORKSPACE_ROOT,
    output,
    ...extra
  };
}

function failedToolResult(tool, output, extra = {}) {
  return {
    ok: false,
    blocked: false,
    tool,
    cwd: WORKSPACE_ROOT,
    output,
    ...extra
  };
}

function clampInteger(value, min, max, fallback) {
  const number = Number(value);

  if (!Number.isInteger(number)) {
    return fallback;
  }

  return Math.min(Math.max(number, min), max);
}

function parseOptionalPositiveInteger(value) {
  const number = Number(value);

  if (!Number.isInteger(number) || number < 1) {
    throw new Error(`Invalid positive integer: ${value}`);
  }

  return number;
}
