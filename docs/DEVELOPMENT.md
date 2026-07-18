# Development Guide

## Repository layout

```text
.
|-- public/
|   |-- index.html          Chat-first terminal UI
|   |-- styles.css          Responsive hacker/CLI visual system
|   `-- app.js              State, streaming parser, trace, and cancellation
|-- server/
|   |-- index.js            HTTP server and autonomous supervisor
|   |-- ollamaClient.js     Ollama API adapter
|   `-- agent/
|       |-- toolRegistry.js Tool registration and dispatch
|       |-- systemPrompt.js Generated persona and work method
|       |-- workspace.js    Path normalization and workspace policy
|       |-- fileTools.js    List, read, and write
|       |-- codeTools.js    Search and exact editing
|       |-- shellTool.js    Short command execution and validation
|       |-- processTools.js Long-running process sessions
|       |-- projectTools.js Filesystem-backed project inspection
|       |-- taskPolicy.js   Task contracts and evidence provenance
|       |-- modelProfile.js Local Ollama agent-profile definition
|       |-- browserTools.js Headless Chrome sessions
|       |-- webTools.js     Static web-project checks
|       |-- webAssessmentTools.js DNS and bounded HTTP evidence
|       |-- webResearchTools.js Search and readable page extraction
|       `-- taskTools.js    Plan and completion submissions
|-- tools/
|   |-- setup-agent-model.js Create the derived Ollama profile
|   `-- eval-agent.js       End-to-end real-model evaluations
|-- tests/
|   |-- agentLoop.test.js
|   |-- agentTools.test.js
|   |-- agentRuntime.test.js
|   |-- browserTools.test.js
|   |-- ollamaClient.test.js
|   `-- webResearchTools.test.js
|-- docs/                   Maintainer and operator references
|-- package.json
`-- package-lock.json
```

## Local workflow

1. Install dependencies with `npm install`.
2. Start Ollama and confirm the configured model exists.
3. Run `npm run setup:model` to create the local agent profile.
4. Run `npm run check` before and after editing JavaScript.
5. Run `npm test` for deterministic behavior.
6. Start `npm run dev` and run `npm run eval:agent` for real-model behavior.
7. Inspect the UI and review `git diff --check` before committing.

The project uses ES modules and Node's built-in test runner. There is no build
step, transpiler, linter, or frontend framework.

## Adding a tool

### 1. Define the tool

Add a module under `server/agent/` or extend the appropriate existing module.
Return a descriptor from a `get...ToolInfos()` function:

```js
export function getExampleToolInfos() {
  return [
    {
      name: "example_tool",
      description: "Describe exactly when the model should use this tool.",
      inputSchema: {
        type: "object",
        properties: {
          value: { type: "string" }
        },
        required: ["value"]
      },
      handler: runExampleTool
    }
  ];
}
```

Descriptions matter: a local model uses them to decide among tools. Keep names
literal, schemas small, and arguments strongly structured.

### 2. Return normalized results

```js
async function runExampleTool(input = {}, context = {}) {
  if (!input.value) {
    return {
      ok: false,
      blocked: false,
      tool: "example_tool",
      output: "value is required"
    };
  }

  if (context.signal?.aborted) {
    return {
      ok: false,
      blocked: false,
      tool: "example_tool",
      output: "operation cancelled"
    };
  }

  return {
    ok: true,
    blocked: false,
    tool: "example_tool",
    output: `result: ${input.value}`
  };
}
```

Use `blocked: true` when a deterministic policy prevents an action. Use
`blocked: false` for ordinary operational failures such as a missing file or
non-zero test result. Keep `output` concise enough to survive context compaction
while preserving the information needed for recovery.

### 3. Register it

Import the descriptor factory in `server/index.js` and register each result with
`registerTool`. Registration occurs before `buildSystemPrompt()` so the live
manifest appears in the generated prompt.

### 4. Teach the supervisor only when necessary

Most tools need no special-case logic. Add progress or completion rules in
`server/index.js` only when generic `ok`, `blocked`, and evidence handling cannot
represent the domain. Avoid hard-coding one demo task into the supervisor.

### 5. Test it and document it

Add focused tests under `tests/`, add the module to the `npm run check` script,
and update [TOOLS.md](TOOLS.md). Confirm `/api/health` contains the new schema.

## Workspace-aware implementation

For file paths and command working directories, use
`resolveWorkspacePath()` from `workspace.js`. Do not join user/model-provided
paths directly against the filesystem. Return its reason as a blocked tool
result when the path is outside the configured root.

When creating artifacts, report workspace-relative paths. Relative paths are
more compact for the model and keep UI output readable.

## Cancellable implementation

`runTool` receives a context containing the request `AbortSignal`. Network,
process, and other long operations should either pass that signal to an API or
check it at safe interruption points. Remove listeners after completion to
avoid retaining request objects.

Use `start_process` semantics for resources that intentionally outlive one tool
call. Give each resource an opaque ID and provide read/stop cleanup tools.

## Changing the agent loop

The loop in `server/index.js` is stateful and high risk. Before editing it,
identify which layer owns the behavior:

- parsing/stream transport belongs in `ollamaClient.js`;
- tool selection guidance belongs in `systemPrompt.js`;
- task roots and evidence rules belong in `taskPolicy.js`;
- deterministic execution belongs in a tool handler;
- repeated/stalled recovery belongs in progress correction;
- evidence requirements belong in completion supervision;
- visible activity formatting belongs in event construction or `public/app.js`.

Preserve these invariants:

1. Tool calls and results remain in chronological model context.
2. A running tool event is paired with a terminal result event.
3. Cancellation reaches Ollama and the active short command.
4. Failed operations remain observations so the model can repair them.
5. `complete_task` evidence is checked before final success.
6. Context compaction retains the user goal, active plan, recent errors, and
   verification evidence.
7. Visible text passes through identity sanitization exactly once.
8. Explicit task roots remain exact and parent-project checks never satisfy a
   nested target.
9. Passing tests and samples occur after the latest project mutation.
10. Conversation checkpoints contain compact tool evidence, not the full UI
    trace or private thinking.
11. Research completion contains fetched source evidence, not search snippets
    alone.
12. Browser evidence and screenshot artifacts are newer than the code they
    verify.

When changing context behavior, test with a deliberately small Ollama context
as well as the normal model size. Token estimates are approximate because the
server budgets characters while Ollama enforces model tokens.

## Changing the frontend

The UI is intentionally dependency-free. `public/app.js` owns:

- local conversation persistence;
- stable conversation IDs for interrupted-task resumption;
- message rendering;
- the NDJSON stream parser;
- activity trace formatting and truncation;
- rotating waiting messages;
- composer auto-sizing;
- Stop/Send state;
- backend connection status.

Maintain separation between assistant prose and trace events. Only role/content
messages should be sent as later conversation history; replaying full command
output from the DOM would rapidly exhaust the model context.

For layout changes, verify at desktop and mobile widths. Preserve stable control
dimensions, readable wrapping for long paths/commands, keyboard submission with
Shift+Enter for a newline, visible focus states, and reduced-motion behavior.

## Tests

### Syntax suite

`npm run check` invokes `node --check` for each server, tool, and frontend
JavaScript module. Add every new `.js` source file to this script.

### Tool suite

`tests/agentTools.test.js` covers:

- file replace/append, ranged reads, moves, and protected deletion;
- source search and ambiguous-edit rejection;
- plan validation and completion evidence requirements;
- managed-process output;
- explicit shell working directories;
- shell cancellation.

`tests/agentRuntime.test.js` covers task-root extraction, mandatory task
contracts, nested wrapper rejection, missing npm test targets, test evidence
after the latest edit, parent-project rejection, shell `cd` normalization, and
the derived model SYSTEM definition.

`tests/agentLoop.test.js` starts the real HTTP agent against a scripted local
Ollama stand-in. It proves that premature completion is rejected, tools execute
in sequence, exact-root artifacts are inspected, scoped checks pass, and the
loop reaches verified completion without relying on model quality.

`tests/ollamaClient.test.js` uses a mocked streamed response to verify thinking,
native tool calls, structured-output schemas, and final statistics without
requiring a running model.

`tests/browserTools.test.js` launches a local fixture in real headless Chrome,
fills and clicks elements, checks updated page state, writes a screenshot, and
closes the browser session.

### Manual acceptance

Deterministic tests do not prove local-model autonomy. Run `npm run eval:agent`
before a release. It creates fresh ignored fixtures, sends broad goals through
the HTTP loop, then independently inspects artifacts, reruns project tests, and
validates sample output. The built-in cases cover new project creation and
repairing a failing existing project.

Also use at least these manual prompts when changing browser or repository
behavior:

```text
Create a dependency-free Node.js CLI under scratch/release-cli. Add real tests
and a README, run the tests, execute one sample command, fix any failures, and
finish only when every plan step is verified.
```

```text
Inspect this repository without changing files. Explain its architecture and
cite the files you read.
```

```text
Create a small web app under scratch/release-web, start it, inspect its main
workflow in the browser, take a screenshot, fix any issue you find, and verify
it again.
```

During acceptance, verify:

- activity appears before the final prose;
- the agent changes course after a failed call;
- tests run in the generated project's directory;
- the final response contains concrete evidence;
- Stop interrupts an active request;
- the response identifies itself as Mr Robot without base-model leakage.

## Coding conventions

- Use ASCII unless a file already requires another character set.
- Prefer Node built-ins over new dependencies for small features.
- Keep tool handlers deterministic and model-independent.
- Validate model-supplied strings at the execution boundary.
- Return concise, actionable errors.
- Add comments only for non-obvious logic.
- Do not mix unrelated refactors into a behavior fix.
- Update documentation when configuration, APIs, tool schemas, or security
  boundaries change.

## Release checklist

1. Confirm the intended model and Node version.
2. Run `npm install` so the lockfile is current.
3. Run `npm run check`.
4. Run `npm test` with Chrome available.
5. Run `npm run eval:agent` and require every case to pass.
6. Start the server and check `/api/health`.
7. Inspect the UI at desktop and mobile widths.
8. Run `git diff --check`.
9. Review `git status` and stage only project files.
10. Verify the README, configuration table, API, tools, and security docs still
    match behavior.
