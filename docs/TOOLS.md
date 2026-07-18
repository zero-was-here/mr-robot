# Tool Reference

Mr Robot registers 26 tools. Their public definitions are returned by
`GET /api/health`. The task router sends a relevant subset to Ollama on each
decision, with only `update_plan` available until a required initial plan
exists. This document describes the current implementation, including limits
that are not visible in the JSON schema.

## Result contract

Every handler returns a plain object. Common fields are:

| Field | Meaning |
| --- | --- |
| `ok` | Whether the requested operation succeeded |
| `blocked` | Whether a policy or workspace boundary prevented execution |
| `tool` | Canonical tool name |
| `output` | Human-readable observation returned to the model and UI |
| `cwd` | Effective workspace or command directory |
| `path` | Relevant relative file, URL, host, process, or browser identifier |
| `command` | Effective shell command when applicable |
| `exitCode` | Process exit code when applicable |
| `artifact` | A created artifact, such as a screenshot |

A failed result is an observation, not automatically the end of a task. The
model is expected to inspect it, change its approach, and continue.

## Choosing between tools

- Use `list_files`, `search_files`, and `read_file` to understand existing code.
- Use `edit_file` for one focused change, `apply_patch` for multiple atomic
  changes in one file, and `write_file` for new or fully replaced files.
- Use `move_path` to correct a misplaced artifact and `delete_file` for one
  obsolete file.
- Use `shell` for short commands that should exit.
- Use `start_process` for servers, watchers, REPLs, and commands that remain
  alive.
- Use `check_web_app` for deterministic static checks and browser tools for real
  rendering and interaction.
- Use `inspect_project` after project edits and before command verification.
- Use `update_plan` for a broad task and `complete_task` only after verification.

## Workspace and code tools

### `list_files`

Lists a directory tree within the configured workspace.

Input:

```json
{ "path": "src", "depth": 2 }
```

| Input | Required | Behavior |
| --- | --- | --- |
| `path` | no | Workspace-relative or allowed absolute directory; default `.` |
| `depth` | no | Recursion depth clamped to 1-4; default 2 |

The result is capped at 220 entries. It includes the workspace root, resolved
relative path, tree contents, and a truncation notice when necessary.

### `read_file`

Reads UTF-8 text from a file.

```json
{
  "path": "src/app.js",
  "start_line": 40,
  "end_line": 90,
  "line_numbers": true
}
```

| Input | Required | Behavior |
| --- | --- | --- |
| `path` | yes | File inside the allowed workspace |
| `start_line` | no | First line, inclusive and one-based |
| `end_line` | no | Last line, inclusive and one-based |
| `line_numbers` | no | Prefix lines with their source line number |

Supplying either range field enables line numbers. If `end_line` is omitted in
a ranged read, at most 200 lines are selected by default. Returned content is
limited by `AGENT_MAX_READ_CHARS`, default 60,000 characters.

### `write_file`

Creates, replaces, or appends to a UTF-8 text file and creates missing parent
directories.

```json
{
  "path": "scratch/example/index.js",
  "content": "console.log('ready');\n",
  "mode": "replace"
}
```

| Input | Required | Behavior |
| --- | --- | --- |
| `path` | yes | Destination path |
| `content` | yes | Complete text to write or append |
| `mode` | no | `replace` by default; `append` adds to the existing file |

Content is limited by `AGENT_MAX_WRITE_CHARS`, default 300,000 characters. This
tool is suitable for generated files; `edit_file` is safer for a small change
to an existing file.

### `move_path`

Moves or renames one workspace file or directory.

```json
{
  "source": "scratch/app/nested/package.json",
  "destination": "scratch/app/package.json",
  "overwrite": false
}
```

The source and destination must remain inside the workspace. Parent directories
for the destination are created automatically. Existing destinations are not
replaced unless `overwrite` is true, and a directory destination is never
overwritten. The workspace root and `.git` metadata are protected.

### `delete_file`

Deletes one workspace file or symbolic link.

```json
{ "path": "scratch/app/obsolete.js" }
```

This tool does not delete directories and cannot touch the workspace root or
`.git`. It gives the agent a structured cleanup route without requiring a shell
deletion command.

### `search_files`

Recursively searches workspace text and returns `path:line: content` matches.

```json
{
  "query": "streamAgentChat",
  "path": "server",
  "file_pattern": "*.js",
  "case_sensitive": true,
  "max_results": 80
}
```

| Input | Required | Behavior |
| --- | --- | --- |
| `query` | yes | Literal text to find |
| `path` | no | File or directory to search; default `.` |
| `file_pattern` | no | Filename filter such as `*.js` |
| `case_sensitive` | no | Case-insensitive by default |
| `max_results` | no | Default 80, clamped to 1-250 |

The walker skips `.git`, `node_modules`, `dist`, `build`, `.next`, and `.cache`.
Binary files and files larger than 1.5 MB are skipped.

### `edit_file`

Performs an exact string replacement in an existing UTF-8 file.

```json
{
  "path": "src/config.js",
  "old_text": "const port = 3000;",
  "new_text": "const port = 5173;",
  "replace_all": false
}
```

| Input | Required | Behavior |
| --- | --- | --- |
| `path` | yes | Existing file to edit |
| `old_text` | yes | Exact source text |
| `new_text` | yes | Replacement text |
| `replace_all` | no | Replace every match; default false |

Without `replace_all`, the old text must appear exactly once. Zero matches or
multiple matches return a failure so the model must read a narrower region and
make an unambiguous edit.

### `apply_patch`

Applies between 1 and 20 exact replacements to one existing file atomically.

```json
{
  "path": "src/config.js",
  "edits": [
    { "old_text": "const port = 3000;", "new_text": "const port = 5173;" },
    { "old_text": "const debug = true;", "new_text": "const debug = false;" }
  ]
}
```

Each edit can set `replace_all: true`; otherwise its old text must be unique at
the moment that edit is applied. All edits are evaluated in order in memory.
If any edit is missing or ambiguous, the file is left unchanged. A successful
patch is treated as a project mutation, so earlier test evidence becomes stale.

## Command and process tools

### `shell`

Runs one short command under `zsh -lc`.

```json
{ "command": "npm test", "cwd": "scratch/example" }
```

| Input | Required | Behavior |
| --- | --- | --- |
| `command` | yes | Shell command, maximum 2,400 characters |
| `cwd` | no | Allowed working directory; default workspace root |

Each invocation is independent. A previous `cd`, shell variable, or activated
environment does not persist, so the call must provide `cwd` or a complete
command. A leading `cd path && command` is converted into the recorded effective
`cwd`; a standalone `cd` is rejected because it cannot affect the next call.
The default timeout is 120 seconds and output is retained up to 32,000
characters. The environment extends `PATH` with common Homebrew, local binary,
and Cargo locations.

The validator rejects catastrophic machine operations including `sudo`, forced
recursive deletion, `find -delete`, direct unlink tools, disk formatting and
raw-disk writes, power-management commands, remote scripts piped directly to a
shell, recursive `chmod 777`, and recursive ownership changes. See
[Security](SECURITY.md) for the trust model.

### `start_process`

Starts a long-running `zsh -lc` command and returns a `process_id`.

```json
{ "command": "npm run dev", "cwd": "scratch/web-app" }
```

The command passes through the same command and workspace validation as
`shell`. Standard input, output, and error are piped. Up to 24 process records
are retained, each with up to 100,000 characters of recent output.

### `read_process`

Reads recent output and status from a managed process.

```json
{ "process_id": "proc-abc-1", "max_chars": 12000 }
```

`max_chars` defaults to 12,000 and is clamped to 500-30,000. The result reports
`running`, `exited`, `failed`, or a stopped state plus the exit code when known.

### `write_process`

Sends data to the standard input of a running managed process.

```json
{ "process_id": "proc-abc-1", "data": "yes", "newline": true }
```

Set `newline` when the process expects an Enter key after the text. The call
fails if the process has exited or its input is no longer writable.

### `stop_process`

Stops a managed process by ID.

```json
{ "process_id": "proc-abc-1" }
```

This is the cleanup path for dev servers and other background commands. The
browser request's Stop button does not automatically erase every managed
background process record.

## Project verification

### `inspect_project`

Inspects an exact project root directly from the filesystem without executing
project code.

```json
{ "path": "scratch/text-stats" }
```

It returns a bounded file inventory, implementation and test files, parsed
package scripts, and structural issues. It detects invalid package JSON,
missing test-script targets, placeholder test scripts, and script paths outside
the project. The completion supervisor performs a stricter contract-aware form
of the same inspection before accepting a project task.

## Browser and web-app tools

### `browser_open`

Starts an isolated, headless Chrome session and opens an HTTP(S) URL or allowed
workspace HTML file.

```json
{ "url": "http://127.0.0.1:5173", "wait_until": "domcontentloaded" }
```

The browser uses a 1440 x 900 viewport, rejects downloads, and navigates with a
30-second timeout. It returns a session ID, final URL, title, visible page text,
and up to 80 numbered interactive elements. Chrome defaults to
`/Applications/Google Chrome.app/Contents/MacOS/Google Chrome` and can be
overridden with `AGENT_CHROME_PATH`.

### `browser_action`

Interacts with a session created by `browser_open`.

```json
{
  "session_id": "browser-abc-1",
  "action": "fill",
  "element_index": 2,
  "text": "hello"
}
```

Supported actions:

| Action | Relevant inputs | Effect |
| --- | --- | --- |
| `click` | `selector` or `element_index` | Click an element |
| `fill` | target plus `text` | Replace an input's value |
| `press` | target plus `key` | Send a keyboard key; default `Enter` |
| `wait` | `selector` or `wait_ms` | Wait for an element or delay |
| `back` | none | Navigate backward |
| `reload` | none | Reload the current page |
| `screenshot` | optional `path` | Save a full-page PNG in the allowed workspace |

Every action returns a fresh page snapshot. The `element_index` refers to the
most recent snapshot and can become stale after navigation or DOM changes.

### `browser_close`

Closes the page context and Chrome process for one browser session.

```json
{ "session_id": "browser-abc-1" }
```

Agents should close sessions after verification to avoid leaving Chrome
processes alive.

### `check_web_app`

Performs deterministic checks on a workspace HTML entry point.

```json
{ "entry": "scratch/calculator/index.html" }
```

It verifies local stylesheet and script references, parses simple CSS selectors
against HTML IDs/classes, runs Node syntax checks for referenced JavaScript,
checks inline handler names, and performs a basic calculator interaction smoke
when that pattern is detected. It is a fast static complement to real browser
testing, not a general DOM test framework.

## Network evidence tools

These tools are intended for development diagnostics and authorized,
non-destructive web assessment. Network reachability still depends on the host
machine and target.

### `tool_inventory`

Reports whether useful local CLI programs can be found on `PATH`.

```json
{ "commands": ["node", "npm", "git", "curl"] }
```

When `commands` is omitted, it checks a built-in list including common coding,
DNS, HTTP, and web-assessment utilities. It does not install anything.

### `dns_lookup`

Resolves DNS records through Node's resolver.

```json
{ "hostname": "example.com" }
```

The result attempts A, AAAA, CNAME, MX, and TXT records. A missing record type is
reported alongside successful types rather than failing the whole lookup.

### `http_request`

Makes one bounded HTTP request.

```json
{ "url": "https://example.com", "method": "HEAD" }
```

Methods are limited to `GET`, `HEAD`, and `OPTIONS`. Redirects are followed, the
timeout is 15 seconds, the user agent is `MrRobotLocalAgent/0.1`, and returned
body text is truncated to 12,000 characters. The result includes status, final
URL, and headers.

### `web_probe`

Collects first-pass evidence for one authorized host or URL.

```json
{ "target": "https://example.com" }
```

The probe combines DNS resolution, HTTP and HTTPS reachability, response
headers, and checks for `robots.txt` and `sitemap.xml`. It is reconnaissance for
a report, not a complete vulnerability scanner or proof of security.

### `web_search`

Searches the public web and returns up to 10 source titles, URLs, and snippets.

```json
{ "query": "Node.js test runner documentation", "max_results": 5 }
```

Search responses are capped before parsing and each request has a 20-second
deadline. The agent should select relevant results and call `web_fetch` instead
of treating a search snippet as complete evidence.

### `web_fetch`

Fetches one HTTP(S) page and extracts readable text.

```json
{ "url": "https://nodejs.org/api/test.html", "max_chars": 12000 }
```

The result includes status, final URL, title, content type, and text. Downloads
are capped at 240,000 characters and returned readable text is limited to
30,000 characters. Script, style, template, SVG, and comment content is removed
from HTML. URLs containing credentials and non-HTTP protocols are rejected.

## Planning and completion tools

### `update_plan`

Creates or replaces the current short execution plan.

```json
{
  "explanation": "Repository understood; implementing the fix",
  "plan": [
    { "step": "Inspect failing code", "status": "completed" },
    { "step": "Implement correction", "status": "in_progress" },
    { "step": "Run tests", "status": "pending" }
  ]
}
```

Plans contain 1-12 steps. Valid statuses are `pending`, `in_progress`, and
`completed`, with at most one `in_progress` step. Common aliases such as `done`
and `active` are normalized.

### `complete_task`

Submits a task result to the completion supervisor.

```json
{
  "summary": "Created and verified the CLI",
  "evidence": [
    "npm test exited 0 in scratch/example",
    "node cli.js --help printed usage"
  ],
  "remaining": []
}
```

`summary` and at least one evidence item are required. The tool accepts up to 16
evidence entries and 10 remaining-work entries. Its success means the evidence
was submitted, not necessarily accepted: `server/index.js` performs additional
goal-specific validation and can direct the model back into the loop.
