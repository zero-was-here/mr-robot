# HTTP API

Mr Robot exposes a small local HTTP API from `server/index.js`. The default
origin is `http://127.0.0.1:5173`. When `PORT` is not set and that port is busy,
the server tries the next nine ports and prints the selected URL.

The API has no authentication. Keep the default loopback bind unless you add an
authentication and authorization layer.

## `GET /api/health`

Returns runtime configuration and the complete public tool manifest.

Example response:

```json
{
  "ok": true,
  "model": "mr-robot-agent:latest",
  "ollamaHost": "http://127.0.0.1:11434",
  "host": "127.0.0.1",
  "port": 5173,
  "workspace": "/Users/name/project",
  "agent": {
    "enabled": true,
    "tools": [
      {
        "name": "read_file",
        "description": "...",
        "inputSchema": { "type": "object" }
      }
    ]
  }
}
```
Use this endpoint for readiness checks, UI connection state, and inspecting the
tool definitions actually sent to Ollama.

## `GET /api/models`

Proxies Ollama's model inventory and marks the server's configured default.

Example response:

```json
{
  "defaultModel": "mr-robot-agent:latest",
  "models": [
    {
      "name": "mr-robot-agent:latest",
      "size": 6100000000,
      "modifiedAt": "2026-07-01T12:00:00Z",
      "details": {},
      "capabilities": ["completion", "tools"]
    }
  ]
}
```

An unreachable Ollama service produces an HTTP 500 response from Mr Robot.

## `POST /api/chat`

Starts one chat or autonomous agent run and streams newline-delimited JSON
(`application/x-ndjson`).

### Request body

```json
{
  "conversationId": "c85292b5-2a45-4bf1-96d8-0e9d674ca67e",
  "model": "optional-ollama-model-name",
  "messages": [
    { "role": "user", "content": "Create and test a small CLI" }
  ],
  "options": {
    "temperature": 0.2,
    "num_ctx": 8192,
    "num_predict": 900
  }
}
```

Fields:

| Field | Required | Description |
| --- | --- | --- |
| `conversationId` | no | Stable 8-120 character ID used to resume compact tool checkpoints for the same goal. |
| `messages` | yes | Ordered conversation messages. Empty content is discarded. |
| `messages[].role` | yes | `user` or `assistant` for browser-originated history. |
| `messages[].content` | yes | Plain-text message content. |
| `model` | no | Overrides `MODEL` for this request. |
| `options` | no | Supported Ollama generation options normalized by the server. |
| `options.temperature` | no | Sampling temperature. |
| `options.num_ctx` | no | Requested context window for this run. |
| `options.num_predict` | no | Requested output token budget. The supervisor may use its configured budgets for internal decisions. |

The request body limit is 1 MB. An empty normalized message list returns HTTP
400. The backend injects its own system message; clients should not depend on
supplying or replacing it.

### Stream framing

Each line is one complete JSON object followed by `\n`. Consumers should buffer
partial network chunks until a newline is available. Event order is not a fixed
script: a run can emit many `agent` and `tool` events before its first token.

### `agent` event

Reports orchestration state for the activity UI.

```json
{
  "type": "agent",
  "status": "planning",
  "message": "mapping the task and selecting tools"
}
```

Common statuses include `workspace`, `scope`, `planning`, `thinking`,
`resumed`, `self-check`, `recovering`, and `verifying`. Treat status values as descriptive
rather than a closed protocol enum so new supervisor states remain compatible.

### `tool` event

Reports the beginning or result of one tool execution.

Running event:

```json
{
  "type": "tool",
  "name": "shell",
  "status": "running",
  "command": "npm test",
  "cwd": "/workspace/project"
}
```

Result event:

```json
{
  "type": "tool",
  "name": "shell",
  "status": "done",
  "command": "npm test",
  "cwd": "/workspace/project",
  "exitCode": 0,
  "output": "6 tests passed"
}
```

Depending on the tool, an event can also contain `path`, `processId`,
`artifact`, `plan`, `completion`, `blocked`, `step`, or `elapsedMs`. The terminal states are
typically `done`, `failed`, or `blocked`. Clients should render unknown fields
gracefully.

### Resuming a goal

Send the same `conversationId` with the conversation history and a short user
continuation such as `continue`. If the resolved goal matches the saved active
goal, the server restores compact plan/tool checkpoints and emits an `agent`
event with `status: resumed`. A different goal starts a clean tool history even
when the conversation ID is reused.

Accepted completion marks the checkpoint inactive, so submitting the same goal
again starts a new run instead of replaying a finished one.

Checkpoint memory is process-local and bounded. Restarting Node.js clears it.

### `token` event

Contains a visible assistant-text fragment.

```json
{ "type": "token", "content": "I am Mr Robot.\n\n" }
```

Concatenate token contents in arrival order. Tool observations are deliberately
not encoded as tokens.

### `done` event

Marks normal stream completion and can include Ollama statistics.

```json
{
  "type": "done",
  "stats": {
    "totalDuration": 1420000000,
    "loadDuration": 120000000,
    "promptEvalCount": 1100,
    "evalCount": 80
  }
}
```

Duration values come directly from Ollama and use its native units.

### `error` event

Reports an error after streaming headers have already been sent.

```json
{
  "type": "error",
  "message": "Ollama returned 500: ..."
}
```

Before streaming begins, validation errors use a normal HTTP error response.
After headers are committed, clients must inspect stream events.

### Cancellation

Cancel by aborting the HTTP request or closing the connection. The server's
request `AbortController` propagates cancellation to the current Ollama fetch
and active `shell` tool. Managed background processes are separate resources;
the agent should close them with `stop_process` when they are no longer needed.

## Static files

All other `GET` paths are resolved against `public/`. `/` serves
`public/index.html`. The static server emits MIME types for HTML, CSS,
JavaScript, JSON, and SVG and does not expose files outside the public root.

## Minimal streaming client

```js
const response = await fetch("http://127.0.0.1:5173/api/chat", {
  method: "POST",
  headers: { "Content-Type": "application/json" },
  body: JSON.stringify({
    conversationId: crypto.randomUUID(),
    messages: [{ role: "user", content: "Inspect this repository" }]
  })
});

const reader = response.body.getReader();
const decoder = new TextDecoder();
let buffer = "";

while (true) {
  const { value, done } = await reader.read();
  if (done) break;

  buffer += decoder.decode(value, { stream: true });
  const lines = buffer.split("\n");
  buffer = lines.pop() || "";

  for (const line of lines) {
    if (!line.trim()) continue;
    const event = JSON.parse(line);
    console.log(event.type, event);
  }
}
```
