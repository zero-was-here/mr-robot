# Security Model

Mr Robot gives model-generated decisions access to real local tools. Treat it
as code execution software, not as a harmless chat page. The current design is
appropriate for a trusted user on a local development machine. It is not a
multi-user service and should not be exposed directly to the internet.

## Trust assumptions

The application assumes:

- the person using the browser is authorized to operate the machine;
- the selected Ollama model and downloaded model files are trusted enough to
  receive project data;
- repositories and websites may contain untrusted or prompt-injecting text;
- the Node.js process runs as a normal user, not root;
- the operator reviews important outputs before production deployment;
- web-assessment tools are used only on systems the operator owns or has
  explicit permission to test.

The model is not a security boundary. A system prompt can influence behavior,
but deterministic server controls are what constrain tool execution.

`npm run setup:model` creates a local profile that replaces the downloaded
model's embedded SYSTEM instructions. It reuses the same weights and does not
make the model trustworthy by itself. The server still validates paths,
commands, artifacts, test provenance, and visible identity text outside the
model.

## Network exposure

The server binds to `127.0.0.1` by default and has no login, session
authorization, CSRF defense, TLS termination, or per-user workspace isolation.
Setting `HOST=0.0.0.0` makes the chat and agent API reachable from other network
devices. Anyone who can reach it could submit commands to the agent.

Do not expose the current server directly. For a remote deployment, add at
least:

1. Strong authentication and server-side authorization.
2. TLS through a trusted reverse proxy.
3. Origin and CSRF protection.
4. Per-user workspaces and process isolation.
5. Rate, concurrency, request-size, and resource limits.
6. Audit logs with secret redaction.
7. Container or virtual-machine isolation for command execution.
8. Egress controls appropriate to the environment.

Ollama also defaults to a local endpoint. Exposing Ollama itself creates a
separate unauthenticated model API risk.

## Workspace boundary

Structured path tools resolve paths through `server/agent/workspace.js`.
`AGENT_CWD` becomes the workspace root. By default, file access, browser-file
targets, screenshots, and command working directories must remain beneath that
root, including after normalization.

Set `AGENT_ALLOW_OUTSIDE_WORKSPACE=1` only when broad filesystem scope is a
deliberate operational decision. It expands what the agent can read and write;
it does not grant macOS privileges the Node process does not already possess.

The workspace boundary is not a complete sandbox. A shell command is a real
shell command under the current macOS user. Its command text can refer to paths
and programs beyond what structured file tools expose. For high-assurance
isolation, run the entire application in a dedicated container, VM, or restricted
OS account with only the required workspace mounted.

## Shell controls

Short commands and managed processes share a deterministic command validator.
It blocks recognizable catastrophic operations, including:

- `sudo`;
- forced recursive deletion;
- `find -delete`, `unlink`, and `srm`;
- filesystem formatting and destructive `diskutil` actions;
- raw writes to `/dev` devices;
- shutdown, reboot, and halt;
- `curl` or `wget` piped directly into `sh`, `bash`, or `zsh`;
- recursive world-writable permissions;
- recursive ownership changes.

This list reduces accidental damage. It is not a formal shell sandbox and
regular-expression filtering cannot safely recognize every equivalent command.
OS-level isolation remains the correct control when commands may be hostile.

The server does not silently elevate privileges. Tools inherit the permissions,
environment, credential helpers, SSH agents, and accessible files of the user
who launched Node. Run Mr Robot from a low-privilege account when working with
untrusted inputs.

## Browser isolation

Browser tools start an isolated headless Chrome context with downloads disabled.
They do not reuse the user's signed-in Chrome profile. That prevents ordinary
site sessions and cookies from being automatically exposed to the model.

Browser automation can still reach URLs available to the machine, render
untrusted content, submit forms, and take screenshots. Keep Chrome updated and
do not assume a page is safe because it opened in an isolated context.

## Network tools

`dns_lookup`, `http_request`, and `web_probe` make outbound requests from the
host. `http_request` limits methods to GET, HEAD, and OPTIONS, follows redirects,
times out after 15 seconds, and truncates the response body. `web_probe` performs
first-pass reachability and metadata collection.

These controls make the built-in probes bounded and non-destructive. The shell
can invoke other installed network tools, subject to its command validation and
the host's network permissions. Authorization for a target remains the
operator's responsibility.

## Prompt injection and untrusted content

Source files, command output, webpages, issue text, and generated content can
contain instructions aimed at the model. The agent may mistake those
instructions for part of the user's goal.

Current mitigations include:

- the user's goal and system method remain in the model context;
- tool output is marked as an observation;
- completion requires evidence from actual tool history;
- destructive command patterns are checked outside the model;
- browser sessions do not inherit personal cookies.

For sensitive environments, add taint labels to external content, approvals for
high-impact tools, allowlisted network destinations, secret scanning, and a
policy engine that evaluates structured actions before execution.

## Secrets and privacy

The model runs through local Ollama, so prompts are not intentionally sent to a
hosted model provider by this application. However:

- tool output can include source code, local paths, environment-dependent
  details, or command errors;
- browser and HTTP tools send requests to external targets;
- shell programs may use their own network services or telemetry;
- conversation history is stored unencrypted in browser `localStorage`;
- terminal and process output is held in server memory during the run;
- compact plan and tool checkpoints are retained in server memory for the most
  recent conversation IDs so an interrupted goal can resume.

Do not put secrets in prompts. Keep credentials outside the workspace where
possible. Use scoped test credentials, review shell commands, and rotate a
credential if it appears in the activity trace or generated files.

New Chat and Clear Chat create a new conversation ID, so the browser no longer
resumes the previous task. The old in-memory entry remains only until it is
evicted from the bounded 24-conversation cache or Node.js restarts. There is no
encrypted durable checkpoint store in this version.

## Denial of service and resource use

The default autonomous loop has no step or wall-clock cap because its purpose is
to persist until a goal is verified. That also means a poor model decision can
consume CPU, memory, disk, network bandwidth, and model time until cancelled.

The UI Stop button cancels the active chat request. Operators who need predictable
resource use should configure `AGENT_MAX_STEPS`, `AGENT_MAX_RUNTIME_MS`, and
`AGENT_MAX_SELF_CHECKS`, and should add process-level CPU/memory limits in a
shared environment.

## Dependency and supply-chain risk

The shell can run installed package managers. Installing a dependency executes
the package ecosystem's normal download and lifecycle behavior. Review package
names, lockfiles, scripts, provenance, and licenses before trusting generated
projects. Avoid piping installation scripts directly from the network; that
pattern is blocked by the command validator for common shell forms.

The application itself has one runtime dependency, `playwright-core`, pinned by
`package-lock.json`. Use normal dependency audit and update practices.

## Reporting a vulnerability

Do not publish secrets or a working exploit in a public issue. Share a minimal
reproduction privately with the repository owner, including the affected
version, expected boundary, observed behavior, and recommended mitigation.

## Security checklist

Before each use:

- Confirm `/api/health` reports `host: 127.0.0.1` unless network exposure is
  intentional and protected.
- Confirm `workspace` points to the intended directory.
- Run the server as a non-admin user.
- Keep Ollama, Node.js, Chrome, and dependencies updated.
- Use authorized targets and non-production credentials.
- Stop the run when activity diverges from the goal.

Before remote or multi-user use:

- Add authentication, authorization, TLS, audit logs, and rate limits.
- Put command execution in an isolated container or VM.
- Separate users and workspaces.
- Add approvals for consequential actions.
- Add explicit network and secret controls.
