# Architecture

## Goals

Mr Robot turns a local chat model into a general project agent by surrounding
it with deterministic software. The model supplies judgment and generates tool
arguments. The Node.js server owns tool registration, execution, cancellation,
memory compaction, recovery, validation, and the final response stream.

The design has five goals:

1. Keep the user experience chat-first.
2. Let the model act through real, structured tools.
3. Continue broad tasks until completion evidence is accepted.
4. Recover from weak or malformed local-model decisions.
5. Keep the machine-facing surface understandable and configurable.

## Component map

```text
Browser UI
  public/index.html
  public/styles.css
  public/app.js
        |
        | POST /api/chat (NDJSON stream)
        v
HTTP and agent supervisor
  server/index.js
        |
        +---- Ollama adapter
        |       server/ollamaClient.js
        |             |
        |             v
        |       Ollama /api/chat
        |
        +---- Tool registry
                server/agent/toolRegistry.js
                         |
                         +-- files and code
                         +-- shell and processes
                         +-- browser and web checks
                         +-- planning and completion
```

### Browser UI

The frontend is plain HTML, CSS, and JavaScript. It stores conversation state
in `localStorage`, sends only role/content messages to the backend, parses the
NDJSON stream, and renders two separate channels:

- assistant prose in the message body;
- planning, status, commands, and tool results in the activity trace.

While a request is active, the composer changes to a Stop control. Aborting the
browser request propagates through the backend to Ollama and to the active
short shell command.

### HTTP server and supervisor

`server/index.js` is the main coordinator. It:

- serves static assets and API endpoints;
- validates incoming messages and options;
- prepends the generated system prompt;
- runs the autonomous loop;
- dispatches tool calls through the registry;
- emits user-facing activity events;
- compacts old context;
- recognizes repeated or stalled behavior;
- validates `complete_task` evidence;
- sanitizes base-model identity text;
- adds the canonical `I am Mr Robot.` identity line;
- cancels work when the client disconnects.

### Ollama adapter

`server/ollamaClient.js` translates the server's request into Ollama's
`/api/chat` format. It supports streamed assistant tokens, private thinking,
native Ollama `tool_calls`, JSON-schema output constraints, final timing/token
statistics, and `AbortSignal` cancellation. Streamed tool-call fragments are
merged before dispatch, and accumulated thinking is returned only to the model
on the next turn rather than exposed in the UI.

`tools/setup-agent-model.js` creates `mr-robot-agent:latest` from the existing
Qwythos weights. It replaces the base model's embedded SYSTEM instructions,
keeps tool/thinking capabilities, and sets stable agent parameters. The base
tokenizer template still injects vendor identity text, so deterministic response
sanitization remains part of the server boundary.

### Tool registry

`server/agent/toolRegistry.js` is intentionally small. A tool registration has
four fields:

```js
{
  name: "tool_name",
  description: "When the model should call it",
  inputSchema: { type: "object", properties: {} },
  handler: async (input, context) => ({ ok: true, output: "..." })
}
```

The public fields become Ollama function definitions. The private handler runs
inside Node.js. Results are normalized into a compact observation for the model
and a richer event for the UI.

The full registry contains 26 tools, but each turn receives a task-relevant
subset. Conversational requests receive no tools, non-trivial action tasks see
only `update_plan` until a plan exists, coding tasks receive the core workspace
set, and browser/network tools are added only when the contract calls for them.
This reduces schema noise for a small local model.

## Request lifecycle

### 1. Browser submission

`public/app.js` appends the user message, creates an empty assistant message,
and sends conversation messages to `POST /api/chat`. A fresh
`AbortController` belongs to that request.

### 2. Input normalization

The server enforces the request size, accepts valid `user` and `assistant`
messages, applies the server-controlled persona, and normalizes model options.
The frontend does not need to know the hidden system prompt or tool schemas.

The server derives a deterministic task contract from the latest user goal. It
records whether the request is an action, the exact target root or file,
required package/README/tests, dependency constraints, sample execution,
research requirements, fresh post-mutation verification, and browser evidence.
The contract is included in every model decision and is also enforced outside
the model.

### 3. Initial decision

The server sends the current working context and the task-relevant native tool
definitions to Ollama. A response can contain:

- a native tool call;
- ordinary assistant text;
- a text-formatted tool call that the fallback parser can recover;
- malformed or incomplete output that needs a repair request.

### 4. Action and observation

For a valid tool call, the server emits a `tool` event with `status: running`,
executes the handler, then emits a second `tool` event with the result. The
result is appended to the model's working context as a tool observation.

For shell calls, a leading `cd path && command` is normalized into the tool's
effective `cwd`. This makes the recorded directory match the directory in which
the command actually ran and prevents a passing parent-project test from being
credited to a nested target.

### 5. Continue or verify

The model receives the observation and chooses another action. Broad action
tasks are expected to maintain an `update_plan` and end with `complete_task`.
Simple conversational questions can return prose without entering a long tool
loop.

### 6. Completion supervision

`complete_task` does not immediately end the HTTP request. Its evidence is
checked against the recent tool history and the user's goal. Depending on the
task, the supervisor looks for signals such as:

- requested artifacts actually created;
- plan steps marked completed;
- commands executed in the generated project's directory;
- real tests rather than placeholder scripts;
- syntax checks covering generated JavaScript files;
- a requested CLI sample executed with observable output;
- no dependency added to a dependency-free project;
- no leaked Qwythos or Empero identity in generated artifacts.

For explicit project roots, completion also performs a fresh filesystem
inspection. It rejects nested wrapper manifests, missing top-level README files,
missing test-script targets, dependency violations, and absent implementation
or test files. A passing test counts only when it ran inside the target and
after the latest structured edit or shell mutation.

If evidence is incomplete, the completion is rejected as another observation
and the loop continues with a concrete next action. Accepted evidence is
formatted into the final assistant response.

## Persistence and loop recovery

Local models frequently narrate instead of acting, repeat a harmless command,
invent a tool name, or emit malformed JSON. The supervisor treats those as
recoverable states.

### Conversation checkpoints

The browser assigns each chat a conversation ID. After every tool result, the
server stores a compact checkpoint containing the current goal, latest plan,
and bounded tool history. If the request is interrupted and the user sends a
continuation such as `continue`, the same goal restores those checkpoints and
emits a `resumed` activity event. New Chat and Clear Chat create a fresh ID.
Accepted task completion marks its checkpoint inactive, so repeating the same
goal starts clean instead of replaying completed evidence.

Checkpoint state is in memory, not a database. It survives an HTTP interruption
but not a Node.js restart, and it never includes the full visible trace.

### Repeated actions

Identical tool signatures are counted. After three repeats, the server inserts
a re-planning observation and asks for a different tool or input. The run does
not end merely because a repeated-action detector fired.

### Narration stalls

When an action task returns prose without sufficient completion evidence, the
server performs a self-check. It can ask Ollama for a forced native tool call
and explicitly prohibit more narration. Optional self-check limits are disabled
unless configured.

### Invalid calls

Unknown tool names, shell commands incorrectly presented as tool names, missing
arguments, and calls contradicted by recent errors enter a correction path. The
server can normalize aliases, request a strict replacement call, or direct the
model to read the file named by the latest failure before editing.

### Failed verification

Test and syntax failures are preserved in working memory. The progress logic
encourages a read-diagnose-edit-retest cycle. Assertion failures receive extra
guidance to compare the test contract with the implementation instead of
weakening a legitimate test.

## Context management

An autonomous loop cannot append complete command output forever. Mr Robot uses
three layers to stay within the model window:

1. Tool results are reduced to compact structured history entries.
2. Older messages and observations are summarized into working memory under
   `AGENT_CONTEXT_CHAR_BUDGET`.
3. If Ollama still reports context overflow, the request is compacted again
   with a progressively smaller adaptive prompt/token budget. Retries continue
   while compaction produces a smaller prompt; a clear configuration error is
   returned only when the prompt reaches a stable minimum that still cannot fit.

`AGENT_NUM_CTX` is the requested Ollama context size, not a promise that the
model actually supports it. Ollama or the model can impose a smaller maximum.
Compaction preserves the goal, current plan, important paths, recent failures,
and verification evidence before discarding verbose output.

## Identity handling

The local model may assert its training identity even when prompted otherwise.
The response path therefore has a deterministic identity layer:

- base-identity phrases such as `Qwythos` and `Empero AI` are removed;
- unresolved template placeholders are removed from visible prose;
- the server emits `I am Mr Robot.` once at the start of the response;
- generated project artifacts are checked for base-identity leakage when they
  are part of completion evidence.

This is presentation control, not model retraining. Internal model behavior is
still determined by the selected Ollama model.

## Limits and cancellation

By default there is no agent step, runtime, or self-check cap. Operators can set
`AGENT_MAX_STEPS`, `AGENT_MAX_RUNTIME_MS`, or `AGENT_MAX_SELF_CHECKS` when a
bounded environment is preferred.

No software can guarantee that an arbitrary task eventually finishes. A run
can still wait on an interactive process, unavailable dependency, inaccessible
network, model failure, or impossible goal. The Stop button is the explicit
human escape hatch and aborts the current request.

## State model

Conversation state lives in browser `localStorage`. Agent working memory,
plans, resumable conversation checkpoints, browser sessions, and managed
process records live in the Node.js process. Restarting the server clears
runtime sessions, checkpoints, and process handles.
There is no database, cross-device sync, user account system, or durable task
queue in this version.

## Ollama references

The adapter and model setup follow Ollama's official documentation:

- [Tool calling and multi-turn agent loops](https://docs.ollama.com/capabilities/tool-calling)
- [Structured outputs with JSON Schema](https://docs.ollama.com/capabilities/structured-outputs)
- [Create a model profile](https://docs.ollama.com/api/create)
- [Context length configuration](https://docs.ollama.com/context-length)
