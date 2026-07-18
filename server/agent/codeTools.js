import { promises as fs } from "node:fs";
import path from "node:path";
import { resolveWorkspacePath, WORKSPACE_ROOT } from "./workspace.js";

const DEFAULT_MAX_RESULTS = 80;
const MAX_MAX_RESULTS = 250;
const MAX_SEARCH_FILE_BYTES = 1_500_000;
const SKIPPED_DIRECTORIES = new Set([
  ".git",
  "node_modules",
  "dist",
  "build",
  ".next",
  ".cache"
]);

export function getCodeToolInfos() {
  return [
    {
      name: "search_files",
      description:
        "Search workspace file contents with line numbers. Use this to locate symbols, errors, text, and relevant code before reading whole files.",
      inputSchema: {
        type: "object",
        properties: {
          query: { type: "string" },
          path: { type: "string" },
          file_pattern: { type: "string" },
          case_sensitive: { type: "boolean" },
          max_results: { type: "number" }
        },
        required: ["query"]
      },
      handler: searchFiles
    },
    {
      name: "edit_file",
      description:
        "Make a precise edit by replacing exact text in an existing workspace file. The old text must be unique unless replace_all is true.",
      inputSchema: {
        type: "object",
        properties: {
          path: { type: "string" },
          old_text: { type: "string" },
          new_text: { type: "string" },
          replace_all: { type: "boolean" }
        },
        required: ["path", "old_text", "new_text"]
      },
      handler: editFile
    },
    {
      name: "apply_patch",
      description:
        "Apply 1 to 20 exact text replacements to one existing workspace file atomically. No change is written unless every edit matches as requested.",
      inputSchema: {
        type: "object",
        properties: {
          path: { type: "string" },
          edits: {
            type: "array",
            minItems: 1,
            maxItems: 20,
            items: {
              type: "object",
              properties: {
                old_text: { type: "string" },
                new_text: { type: "string" },
                replace_all: { type: "boolean" }
              },
              required: ["old_text", "new_text"],
              additionalProperties: false
            }
          }
        },
        required: ["path", "edits"],
        additionalProperties: false
      },
      handler: applyPatch
    }
  ];
}

async function searchFiles(input = {}) {
  const query = typeof input.query === "string" ? input.query : "";
  const target = resolveWorkspacePath(input.path || ".");

  if (!query) {
    return failed("search_files", "query is required", {
      path: input.path || "."
    });
  }

  if (!target.ok) {
    return blocked("search_files", target.reason, {
      path: input.path || "."
    });
  }

  const maxResults = clampInteger(
    input.max_results,
    1,
    MAX_MAX_RESULTS,
    DEFAULT_MAX_RESULTS
  );
  const matcher = createMatcher(query, Boolean(input.case_sensitive));
  const fileMatcher = createFileMatcher(input.file_pattern);
  const results = [];
  let filesSearched = 0;
  let filesSkipped = 0;

  try {
    const stat = await fs.stat(target.path);

    if (stat.isFile()) {
      await searchFile(target.path);
    } else if (stat.isDirectory()) {
      await walk(target.path);
    } else {
      return failed("search_files", "path is not a file or directory", {
        path: target.relativePath
      });
    }
  } catch (error) {
    return failed("search_files", error.message, {
      path: target.relativePath
    });
  }

  return {
    ok: true,
    blocked: false,
    tool: "search_files",
    path: target.relativePath,
    cwd: WORKSPACE_ROOT,
    output: [
      `query: ${query}`,
      `path: ${target.relativePath}`,
      `files searched: ${filesSearched}`,
      filesSkipped ? `files skipped: ${filesSkipped}` : "",
      `matches: ${results.length}${
        results.length >= maxResults ? ` (limited to ${maxResults})` : ""
      }`,
      "",
      ...(results.length ? results : ["[no matches]"])
    ]
      .filter((line) => line !== "")
      .join("\n")
  };

  async function walk(directory) {
    if (results.length >= maxResults) {
      return;
    }

    const entries = await fs.readdir(directory, { withFileTypes: true });
    entries.sort((left, right) => left.name.localeCompare(right.name));

    for (const entry of entries) {
      if (results.length >= maxResults) {
        return;
      }

      if (entry.isDirectory() && SKIPPED_DIRECTORIES.has(entry.name)) {
        continue;
      }

      const entryPath = path.join(directory, entry.name);

      if (entry.isDirectory()) {
        await walk(entryPath);
      } else if (entry.isFile()) {
        await searchFile(entryPath);
      }
    }
  }

  async function searchFile(filePath) {
    if (results.length >= maxResults || !fileMatcher(filePath)) {
      return;
    }

    const stat = await fs.stat(filePath);

    if (stat.size > MAX_SEARCH_FILE_BYTES) {
      filesSkipped += 1;
      return;
    }

    const buffer = await fs.readFile(filePath);

    if (buffer.includes(0)) {
      filesSkipped += 1;
      return;
    }

    filesSearched += 1;
    const relativePath = path.relative(WORKSPACE_ROOT, filePath) || ".";
    const lines = buffer.toString("utf8").split(/\r?\n/);

    for (let index = 0; index < lines.length; index += 1) {
      if (matcher(lines[index])) {
        results.push(
          `${relativePath}:${index + 1}: ${truncateLine(lines[index], 360)}`
        );
      }

      if (results.length >= maxResults) {
        return;
      }
    }
  }
}

async function editFile(input = {}) {
  const target = resolveWorkspacePath(input.path);
  const oldText = typeof input.old_text === "string" ? input.old_text : "";
  const newText = typeof input.new_text === "string" ? input.new_text : "";
  const replaceAll = Boolean(input.replace_all);

  if (!target.ok) {
    return blocked("edit_file", target.reason, {
      path: input.path || ""
    });
  }

  if (!oldText) {
    return failed("edit_file", "old_text must not be empty", {
      path: target.relativePath
    });
  }

  try {
    const original = await fs.readFile(target.path, "utf8");
    const matches = countOccurrences(original, oldText);

    if (!matches) {
      return failed("edit_file", "old_text was not found; read the file and retry with exact text", {
        path: target.relativePath
      });
    }

    if (matches > 1 && !replaceAll) {
      return failed(
        "edit_file",
        `old_text matched ${matches} times; provide a larger unique block or set replace_all to true`,
        { path: target.relativePath }
      );
    }

    const updated = replaceAll
      ? original.split(oldText).join(newText)
      : original.replace(oldText, newText);
    await fs.writeFile(target.path, updated, "utf8");

    return {
      ok: true,
      blocked: false,
      tool: "edit_file",
      path: target.relativePath,
      cwd: WORKSPACE_ROOT,
      output: `updated ${target.relativePath}; replaced ${
        replaceAll ? matches : 1
      } exact match${replaceAll && matches !== 1 ? "es" : ""}`
    };
  } catch (error) {
    return failed("edit_file", error.message, {
      path: target.relativePath
    });
  }
}

async function applyPatch(input = {}) {
  const target = resolveWorkspacePath(input.path);
  const edits = Array.isArray(input.edits) ? input.edits : [];

  if (!target.ok) {
    return blocked("apply_patch", target.reason, {
      path: input.path || ""
    });
  }

  if (!edits.length || edits.length > 20) {
    return failed("apply_patch", "edits must contain between 1 and 20 replacements", {
      path: target.relativePath
    });
  }

  try {
    const stat = await fs.stat(target.path);

    if (!stat.isFile()) {
      return failed("apply_patch", "path is not a file", {
        path: target.relativePath
      });
    }

    const original = await fs.readFile(target.path, "utf8");
    let content = original;
    const summaries = [];

    for (let index = 0; index < edits.length; index += 1) {
      const edit = edits[index] || {};
      const oldText = typeof edit.old_text === "string" ? edit.old_text : "";
      const newText = typeof edit.new_text === "string" ? edit.new_text : "";

      if (!oldText) {
        return failed("apply_patch", `edit ${index + 1} old_text must not be empty`, {
          path: target.relativePath
        });
      }

      const occurrences = countOccurrences(content, oldText);

      if (!occurrences) {
        return failed("apply_patch", `edit ${index + 1} old_text was not found; file was not changed`, {
          path: target.relativePath
        });
      }

      if (!edit.replace_all && occurrences !== 1) {
        return failed(
          "apply_patch",
          `edit ${index + 1} old_text matched ${occurrences} times; make it unique or set replace_all`,
          { path: target.relativePath }
        );
      }

      content = edit.replace_all
        ? content.split(oldText).join(newText)
        : content.replace(oldText, newText);
      summaries.push(`edit ${index + 1}: ${edit.replace_all ? occurrences : 1} replacement(s)`);
    }

    if (content === original) {
      return failed("apply_patch", "patch produced no content change", {
        path: target.relativePath
      });
    }

    await fs.writeFile(target.path, content, "utf8");

    return {
      ok: true,
      blocked: false,
      tool: "apply_patch",
      path: target.relativePath,
      cwd: WORKSPACE_ROOT,
      output: [`applied ${edits.length} atomic edit(s) to ${target.relativePath}`, ...summaries].join("\n")
    };
  } catch (error) {
    return failed("apply_patch", error.message, {
      path: target.relativePath
    });
  }
}

function createMatcher(query, caseSensitive) {
  const needle = caseSensitive ? query : query.toLowerCase();
  return (line) => {
    const candidate = caseSensitive ? line : line.toLowerCase();
    return candidate.includes(needle);
  };
}

function createFileMatcher(pattern) {
  const normalized = typeof pattern === "string" ? pattern.trim() : "";

  if (!normalized) {
    return () => true;
  }

  const regex = globToRegExp(normalized);
  return (filePath) => regex.test(path.basename(filePath)) || regex.test(filePath);
}

function globToRegExp(pattern) {
  const escaped = pattern.replace(/[.+^${}()|[\]\\]/g, "\\$&");
  const source = escaped.replace(/\*\*/g, "\u0000").replace(/\*/g, "[^/]*").replace(/\u0000/g, ".*").replace(/\?/g, ".");
  return new RegExp(`^${source}$`, "i");
}

function countOccurrences(content, search) {
  let count = 0;
  let offset = 0;

  while (true) {
    const index = content.indexOf(search, offset);

    if (index < 0) {
      return count;
    }

    count += 1;
    offset = index + search.length;
  }
}

function truncateLine(value, limit) {
  const text = String(value || "").trim();
  return text.length <= limit ? text : `${text.slice(0, limit)}...`;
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
