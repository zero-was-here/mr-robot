# Local AI Agent Starter

A small local chat app for your Ollama model:

`mikemikeok/Qwythos-9B-Uncensored:latest`

The first version is intentionally simple: talk to the model in a browser terminal, stream replies token by token, and keep the backend ready for agent tools later.

The default persona is **Mr Robot**. It starts replies with `I am Mr Robot.` and uses an original dark hacker style.

The UI is chat-only. Model, temperature, and system prompt settings stay hidden in the app/backend.

Mr Robot is always in agent mode. The backend gives it a local shell tool that can run `zsh` commands from your home directory. It can use installed tools and install user-space tools with package managers such as Homebrew, npm/npx, pip/pipx, git, and curl when available. The server still blocks catastrophic patterns such as `sudo`, forced recursive deletion, direct removal commands, `find -delete`, raw disk writes, destructive disk commands, and piping remote scripts directly into a shell. If a command is blocked, that agent turn stops instead of trying bypasses.

Agent runs no longer have a tiny default step cap. Mr Robot keeps calling tools until it produces a final answer. Optional safety budgets can be set with:

- `AGENT_MAX_STEPS`: maximum shell-tool steps, unset means no step cap
- `AGENT_MAX_RUNTIME_MS`: maximum runtime in milliseconds, unset means no runtime cap
- `AGENT_SHELL_TIMEOUT_MS`: per-command shell timeout, default `120000`
- `AGENT_MAX_SELF_CHECKS`: maximum self-check continuation loops, unset or `0` means no self-check cap
- `AGENT_DECISION_MAX_TOKENS`: maximum tokens for each agent decision turn, default `700`, set `0` to disable
- `AGENT_CHECK_MAX_TOKENS`: maximum tokens for hidden self-check turns, default `220`, set `0` to disable

The server still stops if the same command repeats several times in a row, or if the model repeatedly narrates without taking another tool step. That catches stalled loops while still letting real work continue.

## Requirements

- Ollama running locally
- Your model installed in Ollama
- Node.js 18 or newer

## Run

```bash
npm run dev
```

Open:

```text
http://localhost:5173
```

If `5173` is already busy, the app will try the next open port and print the URL in the terminal.

## Configuration

The defaults should work with your current setup.

```bash
MODEL="mikemikeok/Qwythos-9B-Uncensored:latest" npm run dev
```

Optional environment variables:

- `MODEL`: Ollama model name
- `OLLAMA_HOST`: Ollama server URL, default `http://127.0.0.1:11434`
- `PORT`: app server port, default `5173`
- `AGENT_MAX_STEPS`: optional maximum agent tool steps
- `AGENT_MAX_RUNTIME_MS`: optional maximum agent runtime in milliseconds
- `AGENT_SHELL_TIMEOUT_MS`: optional per-command shell timeout in milliseconds
- `AGENT_MAX_SELF_CHECKS`: optional maximum self-check continuation loops
- `AGENT_DECISION_MAX_TOKENS`: optional maximum tokens for each agent decision turn
- `AGENT_CHECK_MAX_TOKENS`: optional maximum tokens for hidden self-check turns

## Agent Roadmap

The future agent layer starts in:

```text
server/agent/toolRegistry.js
```

Next steps we can add:

- tool registration for local files, shell commands, web search, or project actions
- a planning loop that decides when to call a tool
- per-tool permissions and confirmations
- conversation memory
- image input, since this model reports vision capability in Ollama
