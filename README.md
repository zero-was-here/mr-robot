# Mr Robot Local General Agent

A local, tool-using agent for Ollama. The default runtime profile is:

`mr-robot-agent:latest`

That profile reuses the already-downloaded
`mikemikeok/Qwythos-9B-Uncensored:latest` weights while replacing its embedded
SYSTEM instructions with evidence-driven agent behavior. The setup command does
not download a second copy of the model weights.

Mr Robot is more than a chat wrapper. The server runs a plan-act-observe-verify loop: the model chooses one tool, receives the real result, adjusts its plan, fixes failures, and submits completion evidence before an action task can end.

Ollama native function calling is used when the model supports it. A compact text parser remains as a fallback, but normal tool work is exchanged as structured assistant tool calls and tool results.

The UI stays chat-first. Model settings, the system prompt, and tool schemas remain in the backend. Live planning, commands, output, context compaction, and verification appear as a separate activity trace and are not fed back into later chat messages.

## Capabilities

The agent currently has 26 registered tools.

Planning and completion:

- `update_plan`: maintain a short plan with one active step
- `complete_task`: finish an action task with concrete evidence

Workspace and code:

- `list_files`: inspect directory structure
- `read_file`: read a whole file or an inclusive line range
- `write_file`: create, replace, or append to text files
- `move_path`: move or rename a misplaced workspace file or directory
- `delete_file`: delete one workspace file or symbolic link
- `search_files`: search source text with file and line references
- `edit_file`: make an exact, targeted replacement in an existing file
- `apply_patch`: apply multiple exact edits to one file atomically
- `shell`: run a short `zsh` command in an explicit working directory

Project verification:

- `inspect_project`: inspect the real project tree, package scripts, implementation, tests, and missing script targets

Long-running work:

- `start_process`: start a server, watcher, REPL, or other background command
- `read_process`: inspect its latest output and exit state
- `write_process`: send input to it
- `stop_process`: stop that managed process

Browser and web apps:

- `browser_open`: open a URL or workspace HTML file in isolated headless Chrome
- `browser_action`: click, fill, press, wait, navigate, or capture a screenshot
- `browser_close`: close the browser session
- `check_web_app`: verify static references, JavaScript syntax, selectors, handlers, and simple interactions

Network and authorized web assessment:

- `tool_inventory`: inspect locally installed command-line programs
- `dns_lookup`: resolve common DNS records
- `http_request`: make bounded GET, HEAD, or OPTIONS requests
- `web_probe`: collect first-pass DNS, HTTP, header, robots, and sitemap evidence
- `web_search`: find current public documentation and research sources
- `web_fetch`: extract bounded readable text from a selected HTTP(S) page

The shell can use installed developer tools and package managers. It runs each call independently, so a model must set `cwd` on every command that belongs in a subproject. Long-running commands use the process tools instead of waiting for the shell timeout.

## Agent Behavior

- Broad tasks receive a deterministic task contract and a mandatory visible plan before execution.
- Explicit target directories are locked as exact project roots; the model cannot silently add another wrapper folder.
- Leading `cd ... &&` commands are normalized into the shell tool's effective `cwd`, so parent-project tests cannot count as target-project evidence.
- Generated projects are inspected from disk before verification, and tests must pass after the latest file, package, or shell mutation.
- Every code mutation invalidates older test, build, lint, static-web, and syntax evidence; completion requires a fresh scoped check.
- Current-information research requires both source discovery and a fetched authoritative page rather than relying on snippets.
- Browser and screenshot requests require post-mutation browser evidence and retain the screenshot artifact path.
- Repeated calls trigger a different plan instead of ending the task.
- A blocked tool route is returned to the model so it can choose another legitimate route.
- Project completion checks require requested artifacts, a finished plan, and tests run in the generated project's directory.
- Failed tests enter a read-diagnose-edit-retest cycle. Assertion failures compare the test contract with the implementation before choosing the edit target.
- Verification rejects masked exit codes, placeholder test scripts, tests that invoke only the application, partial JavaScript checks, and base-model identity leaks in generated artifacts.
- Explicit constraints such as dependency-free projects are rechecked after package edits, and sample CLI verification must execute the real command with observable output when requested.
- The Stop button cancels the Ollama request and an active shell command on the backend.
- Old tool output is summarized into working memory. If Ollama reports a smaller context window, the server compacts again and retries automatically.
- A browser conversation ID keeps compact plan and tool checkpoints in server memory, so `continue` can resume an interrupted goal without replaying full terminal output.
- Ollama thinking is retained privately for multi-turn tool continuity, while schema-constrained JSON is used for hidden goal checks.
- Optional step, runtime, and self-check limits are disabled when their environment variables are unset.

The server keeps protections around catastrophic machine operations. Like Codex, the agent is powerful because it combines a model with tools, supervision, evidence, and a controlled workspace; it is not an unrestricted root process.

This is a local Codex-style agent, not an exact reproduction of Codex. Planning quality, debugging judgment, speed, and task complexity are still limited by the selected local model, its context window, installed tools, and available hardware. The supervisor improves reliability and persistence, but it cannot turn a 9B model into a frontier model.

## Documentation

The full technical and operational reference lives in [`docs/`](docs/README.md):

- [Architecture](docs/ARCHITECTURE.md): components, request lifecycle, autonomous loop, recovery, memory compaction, and completion supervision
- [Tool reference](docs/TOOLS.md): all 26 model-callable tools, schemas, limits, results, and recommended use
- [HTTP API](docs/API.md): health and model endpoints plus the NDJSON chat streaming protocol
- [Operations](docs/OPERATIONS.md): installation, configuration, startup, testing, troubleshooting, and maintenance
- [Evaluation](docs/EVALUATION.md): baseline failure analysis, deterministic tests, real-model pass criteria, and adding cases
- [Security](docs/SECURITY.md): trust assumptions, workspace and shell boundaries, network exposure, secrets, and isolation guidance
- [Development](docs/DEVELOPMENT.md): repository structure, adding tools, changing the loop/UI, tests, and release checklist

## Requirements

- macOS with Node.js 18 or newer
- Ollama running at `http://127.0.0.1:11434`
- `mikemikeok/Qwythos-9B-Uncensored:latest` installed
- Google Chrome in `/Applications/Google Chrome.app` for browser tools

Install dependencies:

```bash
npm install
```

Start Ollama if it is not already running:

```bash
ollama serve
```

Create the local agent profile from the installed weights:

```bash
npm run setup:model
```

Start Mr Robot:

```bash
npm run dev
```

Open the URL printed in the terminal. When `PORT` is unset, the server starts at `5173` and automatically checks the next ports if it is busy. When `PORT` is explicitly set, that exact port must be free.

## Test

Run syntax checks:

```bash
npm run check
```

Run the tool suite:

```bash
npm test
```

The tests cover task contracts, nested-root rejection, stale and parent-project
test rejection, missing test-script targets, model request structure, file
movement/deletion, ranged reads, source search, exact edits, planning, process
output, shell working directories, cancellation, and a real headless-Chrome
interaction with a screenshot.

Run repeatable real-model coding evaluations while the server is running:

```bash
npm run eval:agent
```

Run one case with `npm run eval:agent -- --case coding-cli` or
`npm run eval:agent -- --case repair-js`. The evaluator has no overall timeout
unless `EVAL_TIMEOUT_MS` is explicitly set.

## Example Tasks

```text
Create a complete Node.js CLI in scratch/unit-converter. Decide the structure, add automated tests and a README, run the tests, fix failures, and finish only when verified.
```

```text
Inspect this repository, find the cause of any failing checks, implement the fixes, run the relevant tests, and report the evidence.
```

```text
Start this web app, inspect it in the browser at desktop size, exercise its main workflow, fix visible or runtime problems, and verify it again.
```

```text
Assess my authorized website https://example.com. Build a plan, collect DNS and HTTP evidence, inspect headers, robots.txt, and sitemap.xml, then give me a non-destructive findings report.
```

## Configuration

Set environment variables in the shell that starts the app:

- `MODEL`: Ollama model name, default `mr-robot-agent:latest`
- `BASE_MODEL`: source weights used by `npm run setup:model`, default `mikemikeok/Qwythos-9B-Uncensored:latest`
- `AGENT_MODEL`: name created by `npm run setup:model`, default `mr-robot-agent:latest`
- `OLLAMA_HOST`: Ollama URL, default `http://127.0.0.1:11434`
- `HOST`: HTTP bind address, default `127.0.0.1`; exposing this unauthenticated agent to a network is not recommended
- `PORT`: fixed server port; unset enables automatic port selection
- `AGENT_CWD`: workspace root, default is the directory used to start the app
- `AGENT_ALLOW_OUTSIDE_WORKSPACE`: set `1` to allow structured file, browser-file, and command working-directory paths outside the workspace
- `AGENT_CHROME_PATH`: Chrome executable used by browser tools
- `AGENT_NUM_CTX`: Ollama context requested by the app, default `8192`
- `AGENT_CONTEXT_CHAR_BUDGET`: pre-request working-memory budget, default `24000`
- `AGENT_THINK`: set `0` to disable private Ollama thinking; enabled by default
- `AGENT_DECISION_MAX_TOKENS`: output budget for each normal tool decision, default `900`
- `AGENT_REPAIR_MAX_TOKENS`: larger budget for strict tool-call repair and file content, default `1600`
- `AGENT_CHECK_MAX_TOKENS`: output budget for hidden completion checks, default `300`
- `AGENT_SHELL_TIMEOUT_MS`: timeout for one short shell call, default `120000`
- `AGENT_MAX_STEPS`: optional task tool-step limit; unset means no limit
- `AGENT_MAX_RUNTIME_MS`: optional task runtime limit; unset means no limit
- `AGENT_MAX_SELF_CHECKS`: optional continuation-check limit; unset means no limit
- `AGENT_MAX_READ_CHARS`: maximum file content returned by one read, default `60000`
- `AGENT_MAX_WRITE_CHARS`: maximum content accepted by one write, default `300000`

## Architecture

- `server/index.js`: HTTP streaming, agent loop, recovery, context management, and completion supervision
- `server/ollamaClient.js`: Ollama streaming, native tool calls, and cancellation
- `server/agent/systemPrompt.js`: generated persona, work method, and live tool manifest
- `server/agent/toolRegistry.js`: tool registration and dispatch
- `server/agent/fileTools.js`: file listing, ranged reads, and writes
- `server/agent/codeTools.js`: source search and exact edits
- `server/agent/shellTool.js`: bounded shell execution, working directories, and cancellation
- `server/agent/processTools.js`: managed background processes
- `server/agent/projectTools.js`: filesystem-backed project inspection
- `server/agent/taskPolicy.js`: task contracts, artifact checks, and test-evidence provenance
- `server/agent/modelProfile.js`: reproducible local agent-model profile
- `server/agent/browserTools.js`: isolated Chrome sessions and page interaction
- `server/agent/webTools.js`: static web-app checks
- `server/agent/webResearchTools.js`: public web search and readable page extraction
- `server/agent/webAssessmentTools.js`: outbound web evidence tools
- `server/agent/taskTools.js`: plans and evidence-based completion
- `public/app.js`: chat state, streaming events, cancellation, and trace separation
- `tools/setup-agent-model.js`: create or refresh the local Ollama agent profile
- `tools/eval-agent.js`: repeatable real-model coding and repair evaluations
