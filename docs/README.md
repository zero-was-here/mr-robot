# Mr Robot Documentation

This directory is the technical reference for Mr Robot, a local coding and
task agent backed by Ollama. Start with the root [README](../README.md) for a
quick installation, then use the guides below when operating or changing the
system.

## Documentation map

| Guide | Purpose |
| --- | --- |
| [Architecture](ARCHITECTURE.md) | Components, request lifecycle, agent loop, memory, recovery, and completion supervision |
| [Tool reference](TOOLS.md) | All 26 model-callable tools, their inputs, outputs, limits, and intended use |
| [HTTP API](API.md) | Health, model, and chat endpoints plus the NDJSON streaming protocol |
| [Operations](OPERATIONS.md) | Installation, startup, configuration, troubleshooting, and routine maintenance |
| [Evaluation](EVALUATION.md) | Baseline failures, deterministic coverage, real-model cases, pass criteria, and extension guidance |
| [Security](SECURITY.md) | Trust model, workspace boundary, command restrictions, network exposure, and deployment guidance |
| [Development](DEVELOPMENT.md) | Repository layout, test strategy, adding tools, changing the UI, and release checklist |

## System at a glance

Mr Robot is one Node.js process with three main responsibilities:

1. Serve the browser chat UI.
2. Coordinate an Ollama model through a plan-act-observe-verify loop.
3. Expose a controlled set of local tools for files, code, commands,
   processes, browsers, web checks, planning, and completion.

The application intentionally keeps model configuration and tool schemas on
the server. The browser sends conversation messages and receives a stream of
assistant text and activity events. Tool output appears in the activity trace
but is not copied into the user's persisted conversation history.

## Supported environment

- macOS
- Node.js 18 or newer
- Ollama reachable over HTTP
- The Qwythos base weights plus the `mr-robot-agent:latest` profile created by
  `npm run setup:model`
- Google Chrome for browser automation

The code is small enough to understand end to end and deliberately avoids a
framework-heavy backend. That makes it a practical base for adding more tools,
memory, approval flows, or model providers.

## Important limitations

Mr Robot is a Codex-style local agent, not a copy of Codex and not a guarantee
of autonomous success. The selected model still decides how well a goal is
decomposed, whether evidence is interpreted correctly, and how effectively a
failure is repaired. The supervisor provides persistence and verification,
but model quality, context size, hardware, installed software, permissions,
and network access remain real constraints.
