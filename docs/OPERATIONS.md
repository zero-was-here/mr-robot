# Operations Guide

## Prerequisites

### Node.js

Mr Robot requires Node.js 18 or newer because it uses native `fetch`, web
streams, `AbortController`, ES modules, and the built-in test runner.

```bash
node --version
npm --version
```

### Ollama

Install Ollama, make sure its service is running, and verify the model exists.

```bash
ollama list
ollama serve
```

The downloaded base model is:

```text
mikemikeok/Qwythos-9B-Uncensored:latest
```

If it is absent, install it through the normal Ollama model command before
starting Mr Robot. The project creates a lightweight `mr-robot-agent:latest`
profile from those same weights; it does not duplicate the GGUF data.

### Chrome

Real browser tools use `playwright-core` with an existing Chrome installation.
The default executable is:

```text
/Applications/Google Chrome.app/Contents/MacOS/Google Chrome
```

Set `AGENT_CHROME_PATH` if Chrome is installed elsewhere. The rest of the agent
still works when Chrome is unavailable, but browser tool calls and the browser
test will fail with a clear path error.

## Installation

From the repository root:

```bash
npm install
```

`package-lock.json` pins the resolved dependency graph. Commit lockfile changes
when dependencies are intentionally updated.

With Ollama running, create or refresh the agent profile:

```bash
npm run setup:model
```

This replaces the base model's embedded SYSTEM instructions, enables its
thinking/tool behavior for the agent loop, and sets the configured context.
Run it again after changing `BASE_MODEL`, `AGENT_MODEL`, or `AGENT_NUM_CTX`.

The application reads environment variables from the process. It does not load
a `.env` file automatically. You can export variables in the terminal, prefix
the start command, or add a dotenv loader as a future extension.

## Starting the application

Development and normal start currently run the same server:

```bash
npm run dev
```

or:

```bash
npm start
```

Expected startup output resembles:

```text
Local AI chat running at http://127.0.0.1:5173
Ollama host: http://127.0.0.1:11434
Default model: mr-robot-agent:latest
```

Open the exact URL printed in the terminal.

### Port selection

When `PORT` is unset, the server starts checking at 5173 and tries up to ten
consecutive ports. This handles an existing dev server without crashing with
`EADDRINUSE`.

When `PORT` is explicitly set, that exact port is used. If it is busy, either
stop the existing process or select another port:

```bash
PORT=5174 npm run dev
```

To identify a macOS process using a port:

```bash
lsof -nP -iTCP:5173 -sTCP:LISTEN
```

## Configuration reference

### Server and model

| Variable | Default | Description |
| --- | --- | --- |
| `MODEL` | `mr-robot-agent:latest` | Ollama model used when the request has no override |
| `BASE_MODEL` | `mikemikeok/Qwythos-9B-Uncensored:latest` | Existing weights used by `npm run setup:model` |
| `AGENT_MODEL` | `mr-robot-agent:latest` | Profile name created by `npm run setup:model` |
| `OLLAMA_HOST` | `http://127.0.0.1:11434` | Ollama HTTP origin |
| `HOST` | `127.0.0.1` | Mr Robot HTTP bind address |
| `PORT` | auto from `5173` | Fixed port when set; otherwise automatic selection |
| `AGENT_CWD` | startup directory | Root for workspace-aware tools |
| `AGENT_ALLOW_OUTSIDE_WORKSPACE` | unset | Set to `1` to allow structured paths outside `AGENT_CWD` |
| `AGENT_CHROME_PATH` | macOS Chrome path | Chrome executable for browser sessions |

### Context and model output

| Variable | Default | Description |
| --- | --- | --- |
| `AGENT_NUM_CTX` | `8192` | Context size requested from Ollama |
| `AGENT_CONTEXT_CHAR_BUDGET` | `24000` | Pre-request character budget for compacted working memory |
| `AGENT_DECISION_MAX_TOKENS` | `900` | Output budget for normal model decisions |
| `AGENT_REPAIR_MAX_TOKENS` | `1600` | Larger output budget for malformed-call repair and file content |
| `AGENT_CHECK_MAX_TOKENS` | `300` | Output budget for hidden continuation/completion checks |
| `AGENT_THINK` | enabled | Set to `0` to disable private Ollama thinking on agent decisions |

The actual context limit is controlled by the Ollama model and runtime. Setting
`AGENT_NUM_CTX` above a model's supported maximum does not enlarge that model.
The automatic context-overflow retry remains the fallback.

### Tool data limits

| Variable | Default | Description |
| --- | --- | --- |
| `AGENT_SHELL_TIMEOUT_MS` | `120000` | Timeout for one short `shell` invocation |
| `AGENT_MAX_READ_CHARS` | `60000` | Maximum text returned by one file read |
| `AGENT_MAX_WRITE_CHARS` | `300000` | Maximum text accepted by one file write |

Long-running commands should use `start_process`; increasing the shell timeout
is usually not the best way to host a dev server.

### Optional autonomous-run limits

| Variable | Default | Description |
| --- | --- | --- |
| `AGENT_MAX_STEPS` | disabled | Maximum executed tool steps in one request |
| `AGENT_MAX_RUNTIME_MS` | disabled | Maximum wall-clock run time in milliseconds |
| `AGENT_MAX_SELF_CHECKS` | disabled | Maximum narration-stall continuation checks |

These limits are opt-in. Leaving them unset allows the loop to continue until
completion, cancellation, an unrecoverable server error, or an external
failure. A value must be a non-negative integer; `0` behaves as disabled.

## Recommended configurations

### Standard local development

```bash
HOST=127.0.0.1 \
AGENT_CWD="$PWD" \
npm run dev
```

### Larger-context model

```bash
MODEL=your-model:latest \
AGENT_NUM_CTX=16384 \
AGENT_CONTEXT_CHAR_BUDGET=48000 \
npm run dev
```

Use larger values only when the model and available RAM support them. Context
size has a direct memory and latency cost.

### Explicit bounded run policy

```bash
AGENT_MAX_STEPS=80 \
AGENT_MAX_RUNTIME_MS=3600000 \
AGENT_MAX_SELF_CHECKS=12 \
npm run dev
```

## Health checks

Server health and effective configuration:

```bash
curl -s http://127.0.0.1:5173/api/health
```

Ollama health/model inventory:

```bash
curl -s http://127.0.0.1:11434/api/tags
```

The UI's top status line calls `/api/health`. `secure channel online` means the
Node server is reachable; it does not prove that the selected model can finish
a chat request.

## Validation and tests

Run syntax checks for every application module:

```bash
npm run check
```

Run the Node test suite:

```bash
npm test
```

The browser test starts a local fixture and launches headless Chrome. It writes
temporary test artifacts under the ignored `scratch/` directory and cleans up
its browser session.

## Real-model evaluations

With Ollama and Mr Robot running in separate terminals, execute both repeatable
agent cases:

```bash
npm run eval:agent
```

The `coding-cli` case asks the model to plan, create a multi-file CLI, test it,
repair failures, and run a sample. The `repair-js` case supplies an existing
failing project and requires the implementation to be fixed without weakening
the test. After the agent finishes, the evaluator independently inspects the
filesystem, reruns `npm test` in the exact root, and validates the CLI sample.
The CLI evaluator also rejects nested package wrappers, checks README usage,
requires four explicit test cases, rejects extra JSON keys, and independently
executes empty, trailing-newline, whitespace, Unicode, and representative sample
inputs. The repair evaluator verifies the implementation itself, so weakening a
test cannot produce a passing evaluation.

Run one case:

```bash
npm run eval:agent -- --case coding-cli
npm run eval:agent -- --case repair-js
```

There is no overall evaluator timeout by default. Set `EVAL_TIMEOUT_MS` only
when a bounded CI job needs one. Generated fixtures live under ignored
`scratch/evals/` paths.

## Troubleshooting

### `EADDRINUSE`

An older process owns the requested port. Leave `PORT` unset to enable automatic
selection, choose another port, or inspect and stop the old listener with
`lsof` and `kill`.

### Ollama connection failure

Symptoms include `fetch failed`, a model-list 500 response, or a UI error before
tokens arrive.

1. Run `curl -s http://127.0.0.1:11434/api/tags`.
2. Start `ollama serve` if needed.
3. Verify `OLLAMA_HOST` has the correct scheme, host, and port.
4. Confirm a firewall or VPN is not intercepting local traffic.

### Model not found

Compare `MODEL` with the exact name from `ollama list`. Ollama tags, including
`:latest`, are part of the model identifier. If the base model exists but
`mr-robot-agent:latest` does not, run `npm run setup:model` while Ollama is
running.

### An interrupted task forgot its progress

Compact checkpoints are held in the Node.js process and keyed by the browser's
conversation ID. Type `continue` in the same chat to resume after a stopped HTTP
request. A server restart, New Chat, or Clear Chat intentionally starts without
those checkpoints, so the agent must re-inspect the filesystem.

### Context-size error

The supervisor retries context overflow automatically. If it persists:

1. Set `AGENT_NUM_CTX` to a size the model supports.
2. Lower `AGENT_CONTEXT_CHAR_BUDGET` so requests compact earlier.
3. Start a new chat after a very long conversation.
4. Use a model with a larger native context window.

Removing every context limit is not technically possible: transformer models
have a finite context window. Mr Robot's solution is selective memory and
automatic retry, not unbounded prompt growth.

### Agent repeats or narrates

The supervisor should re-plan after three identical calls and force a tool call
after narration stalls. If a small model still struggles:

- state the goal and completion criteria in one message;
- name the target directory;
- ask it to create a plan, test, fix failures, and verify;
- inspect the activity trace for the exact failed tool observation;
- use a model with reliable native function calling.

### Chrome cannot launch

Verify the executable and override it if needed:

```bash
AGENT_CHROME_PATH="/path/to/Google Chrome" npm run dev
```

Also ensure no macOS security prompt is waiting for manual confirmation.

### A command needs interaction

Use process tools for prompts or REPLs. A short `shell` call has no writable
stdin and is intentionally terminated at its timeout.

### Workspace path blocked

Check the `workspace` field from `/api/health`. Restart with the intended root:

```bash
AGENT_CWD="/absolute/path/to/workspace" npm run dev
```

Only set `AGENT_ALLOW_OUTSIDE_WORKSPACE=1` when that larger filesystem scope is
intentional and understood.

## Shutdown

Press Control-C in the terminal running the Node server. This stops the HTTP
process and its in-memory browser/process registries. Commands started outside
the managed process tools are not owned by Mr Robot and must be managed
separately.
