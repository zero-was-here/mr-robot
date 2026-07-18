const storageKey = "mr-robot-terminal:v6";
const maxTraceEntries = 80;
const maxTraceEntryChars = 2200;
const activityMessages = [
  "mapping the task graph",
  "checking the workspace",
  "choosing the next tool",
  "reading command output",
  "verifying the result"
];

const elements = {
  activityBar: document.querySelector("#activityBar"),
  activityText: document.querySelector("#activityText"),
  chatForm: document.querySelector("#chatForm"),
  clearChat: document.querySelector("#clearChat"),
  connectionStatus: document.querySelector("#connectionStatus"),
  messageInput: document.querySelector("#messageInput"),
  messages: document.querySelector("#messages"),
  newChat: document.querySelector("#newChat"),
  sendButton: document.querySelector("#sendButton"),
  statusDot: document.querySelector("#statusDot"),
  stopButton: document.querySelector("#stopButton")
};

const state = {
  abortController: null,
  activityIndex: 0,
  activityTimer: null,
  conversationId: createConversationId(),
  messages: []
};

loadState();
boot();

elements.chatForm.addEventListener("submit", (event) => {
  event.preventDefault();
  sendMessage();
});

elements.messageInput.addEventListener("input", () => {
  autoSizeComposer();
});

elements.messageInput.addEventListener("keydown", (event) => {
  if (event.key === "Enter" && !event.shiftKey) {
    event.preventDefault();
    sendMessage();
  }
});

elements.clearChat.addEventListener("click", () => {
  state.messages = [];
  state.conversationId = createConversationId();
  saveState();
  renderMessages();
  elements.messageInput.focus();
});

elements.newChat.addEventListener("click", () => {
  state.messages = [];
  state.conversationId = createConversationId();
  elements.messageInput.value = "";
  autoSizeComposer();
  saveState();
  renderMessages();
  elements.messageInput.focus();
});

elements.stopButton.addEventListener("click", () => {
  if (state.abortController) {
    state.abortController.abort();
  }
});

async function boot() {
  renderMessages();
  autoSizeComposer();

  try {
    await fetchJson("/api/health");
    setConnectionStatus("secure channel online", true);
  } catch {
    setConnectionStatus("local signal lost", false);
  }

  elements.messageInput.focus();
}

async function sendMessage() {
  const content = elements.messageInput.value.trim();

  if (!content || state.abortController) {
    return;
  }

  const userMessage = {
    role: "user",
    content
  };

  state.messages.push(userMessage);
  elements.messageInput.value = "";
  autoSizeComposer();
  renderMessages();
  saveState();

  const assistantMessage = {
    role: "assistant",
    content: "",
    trace: []
  };

  state.messages.push(assistantMessage);
  const assistantNode = appendMessage(assistantMessage, {
    isLoading: true
  });
  const bodyNode = assistantNode.querySelector(".message-body");
  const traceNode = assistantNode.querySelector(".message-trace");
  let hasFirstToken = false;

  state.abortController = new AbortController();
  setStreaming(true);

  try {
    const response = await fetch("/api/chat", {
      method: "POST",
      headers: {
        "Content-Type": "application/json"
      },
      signal: state.abortController.signal,
      body: JSON.stringify({
        conversationId: state.conversationId,
        messages: buildPromptMessages()
      })
    });

    if (!response.ok) {
      const payload = await response.json().catch(() => null);
      throw new Error(payload?.error || `Chat failed with ${response.status}`);
    }

    await readStream(response, (event) => {
      if (event.type === "tool" || event.type === "agent") {
        if (!hasFirstToken) {
          hasFirstToken = true;
          assistantNode.classList.remove("is-loading");
          bodyNode.textContent = "";
          bodyNode.hidden = true;
        }

        updateActivityFromEvent(event);
        appendTrace(
          assistantMessage,
          event.type === "tool" ? formatToolEvent(event) : formatAgentEvent(event)
        );
        renderTrace(traceNode, assistantMessage.trace);
        scrollToBottom();
      }

      if (event.type === "token") {
        if (!hasFirstToken) {
          hasFirstToken = true;
          assistantNode.classList.remove("is-loading");
          bodyNode.textContent = "";
        }

        assistantMessage.content += event.content;
        bodyNode.hidden = false;
        bodyNode.textContent = assistantMessage.content;
        scrollToBottom();
      }

      if (event.type === "error") {
        throw new Error(event.message);
      }
    });
  } catch (error) {
    assistantNode.classList.remove("is-loading");

    if (error.name === "AbortError") {
      assistantMessage.content += assistantMessage.content
        ? "\n\n[process interrupted]"
        : "[process interrupted]";
      bodyNode.hidden = false;
      bodyNode.textContent = assistantMessage.content;
    } else {
      assistantMessage.role = "error";
      assistantMessage.content = error.message;
      assistantNode.className = "message error";
      assistantNode.querySelector(".message-role").textContent = "system";
      bodyNode.textContent = error.message;
    }
  } finally {
    state.abortController = null;
    setStreaming(false);
    saveState();
  }
}

function buildPromptMessages() {
  return state.messages
    .filter((message) => ["user", "assistant"].includes(message.role))
    .filter((message) => message.role === "user" || message.content.trim())
    .map((message) => ({
      role: message.role,
      content: message.content
    }));
}

async function readStream(response, onEvent) {
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";

  try {
    while (true) {
      const { value, done } = await reader.read();

      if (done) {
        processStreamBuffer(buffer + decoder.decode(), onEvent);
        return;
      }

      buffer += decoder.decode(value, { stream: true });
      const lines = buffer.split("\n");
      buffer = lines.pop() || "";

      for (const line of lines) {
        const event = parseStreamEvent(line);

        if (!event) {
          continue;
        }

        onEvent(event);

        // "done" is the application-level end of a turn. Do not leave the
        // composer locked while waiting for a proxy or server to close TCP.
        if (event.type === "done") {
          await reader.cancel();
          return;
        }
      }
    }
  } finally {
    reader.releaseLock();
  }
}

function processStreamBuffer(buffer, onEvent) {
  for (const line of buffer.split("\n")) {
    const event = parseStreamEvent(line);

    if (event) {
      onEvent(event);
    }
  }
}

function parseStreamEvent(line) {
  const trimmed = line.trim();

  if (!trimmed) {
    return null;
  }

  return JSON.parse(trimmed);
}

function renderMessages() {
  elements.messages.textContent = "";

  if (!state.messages.length) {
    const empty = document.createElement("div");
    empty.className = "empty-state";

    const cursor = document.createElement("span");
    cursor.className = "empty-cursor";
    cursor.textContent = "_";

    const lineOne = document.createElement("p");
    lineOne.textContent = "encrypted session ready";

    const lineTwo = document.createElement("p");
    lineTwo.textContent = "mr robot is listening";

    empty.append(lineOne, lineTwo, cursor);
    elements.messages.append(empty);
    return;
  }

  for (const message of state.messages) {
    appendMessage(message);
  }

  scrollToBottom();
}

function appendMessage(message, options = {}) {
  const empty = elements.messages.querySelector(".empty-state");

  if (empty) {
    empty.remove();
  }

  const node = document.createElement("article");
  node.className = `message ${message.role}`;

  const role = document.createElement("div");
  role.className = "message-role";
  role.textContent = labelForRole(message.role);

  const body = document.createElement("div");
  body.className = "message-body";
  const trace = document.createElement("div");
  trace.className = "message-trace";
  renderTrace(trace, Array.isArray(message.trace) ? message.trace : []);

  if (options.isLoading) {
    node.classList.add("is-loading");
    renderLoadingAnimation(body);
  } else {
    body.textContent = message.content;
    body.hidden = !message.content && Array.isArray(message.trace) && message.trace.length;
  }

  node.append(role, trace, body);
  elements.messages.append(node);
  scrollToBottom();
  return node;
}

function appendTrace(message, entry) {
  const normalized = String(entry || "").trim().slice(0, maxTraceEntryChars);

  if (!normalized) {
    return;
  }

  if (!Array.isArray(message.trace)) {
    message.trace = [];
  }

  message.trace.push(normalized);

  if (message.trace.length > maxTraceEntries) {
    message.trace.splice(0, message.trace.length - maxTraceEntries);
  }
}

function renderTrace(node, trace) {
  node.textContent = "";

  if (!Array.isArray(trace) || !trace.length) {
    node.hidden = true;
    return;
  }

  node.hidden = false;

  for (const entry of trace) {
    const line = document.createElement("div");
    line.className = "trace-entry";
    line.textContent = entry;
    node.append(line);
  }
}

function renderLoadingAnimation(body) {
  const loader = document.createElement("div");
  loader.className = "render-loader";

  const label = document.createElement("span");
  label.className = "render-label";
  label.textContent = "agent waking";

  const stream = document.createElement("span");
  stream.className = "render-stream";

  for (let index = 0; index < 5; index += 1) {
    const block = document.createElement("span");
    block.style.setProperty("--index", String(index));
    stream.append(block);
  }

  loader.append(label, stream);
  body.replaceChildren(loader);
}

function formatToolEvent(event) {
  const label = event.name || "tool";
  const meta = [
    Number.isInteger(event.step) ? `step ${event.step}` : "",
    Number.isFinite(event.elapsedMs) ? formatElapsed(event.elapsedMs) : ""
  ]
    .filter(Boolean)
    .join(" | ");
  const target = event.command
    ? `$ ${event.command}`
    : event.path
      ? `path: ${event.path}`
      : "";
  const location = event.cwd ? `cwd: ${event.cwd}` : "";

  if (event.status === "running") {
    return `${[
      `[${label}] ${event.reason || "running"}${meta ? ` | ${meta}` : ""}`,
      target,
      location
    ]
      .filter(Boolean)
      .join("\n")}\n\n`;
  }

  if (event.status === "blocked") {
    return `${[
      `[${label}] blocked`,
      target,
      location,
      event.output || "[blocked]"
    ]
      .filter(Boolean)
      .join("\n")}\n\n`;
  }

  if (event.status === "failed") {
    return `${[
      `[${label}] failed`,
      target,
      location,
      event.output || "[failed without output]"
    ]
      .filter(Boolean)
      .join("\n")}\n\n`;
  }

  return `${[
    `[${label}] ${event.exitCode === undefined ? "done" : `exit ${event.exitCode ?? "?"}`}${meta ? ` | ${meta}` : ""}`,
    target,
    location,
    event.output ? event.output : "[no output]"
  ]
    .filter(Boolean)
    .join("\n")}\n\n`;
}

function formatElapsed(milliseconds) {
  const totalSeconds = Math.max(0, Math.round(milliseconds / 1000));
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = String(totalSeconds % 60).padStart(2, "0");
  return minutes ? `${minutes}:${seconds}` : `${totalSeconds}s`;
}

function formatAgentEvent(event) {
  return `[agent] ${event.status || "checkpoint"}\n${event.message || "continuing"}\n\n`;
}

function loadState() {
  try {
    const saved = JSON.parse(localStorage.getItem(storageKey) || "{}");

    if (Array.isArray(saved.messages)) {
      state.messages = saved.messages.filter(
        (message) =>
          ["user", "assistant", "error"].includes(message.role) &&
          typeof message.content === "string"
      );
      state.messages = state.messages.map((message) => ({
        ...message,
        trace: Array.isArray(message.trace)
          ? message.trace
              .filter((entry) => typeof entry === "string")
              .slice(-maxTraceEntries)
          : []
      }));
    }

    if (typeof saved.conversationId === "string" && saved.conversationId) {
      state.conversationId = saved.conversationId;
    }
  } catch {
    state.messages = [];
  }
}

function saveState() {
  localStorage.setItem(
    storageKey,
    JSON.stringify({
      conversationId: state.conversationId,
      messages: state.messages
    })
  );
}

function createConversationId() {
  if (globalThis.crypto?.randomUUID) {
    return globalThis.crypto.randomUUID();
  }

  return `local-${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`;
}

function setStreaming(isStreaming) {
  elements.clearChat.disabled = isStreaming;
  elements.sendButton.disabled = isStreaming;
  elements.newChat.disabled = isStreaming;
  elements.stopButton.hidden = !isStreaming;
  elements.chatForm.setAttribute("aria-busy", String(isStreaming));
  elements.messageInput.placeholder = isStreaming
    ? "waiting for signal..."
    : 'ask a follow-up or type "continue"...';

  if (isStreaming) {
    startActivity();
  } else {
    stopActivity();
    elements.messageInput.focus();
  }
}

function setConnectionStatus(text, isOnline) {
  elements.connectionStatus.textContent = text;
  elements.statusDot.classList.toggle("online", isOnline);
}

function startActivity() {
  elements.activityBar.hidden = false;
  state.activityIndex = 0;
  setActivity("starting agent loop");
  clearInterval(state.activityTimer);
  state.activityTimer = setInterval(() => {
    const message = activityMessages[state.activityIndex % activityMessages.length];
    state.activityIndex += 1;
    setActivity(message);
  }, 1800);
}

function stopActivity() {
  clearInterval(state.activityTimer);
  state.activityTimer = null;
  elements.activityBar.hidden = true;
  setConnectionStatus("secure channel online", true);
}

function setActivity(text) {
  elements.activityText.textContent = text;
  setConnectionStatus(text, true);
}

function updateActivityFromEvent(event) {
  if (event.type === "agent") {
    setActivity(`${event.status || "agent"}: ${event.message || "continuing"}`);
    return;
  }

  if (event.type === "tool" && event.status === "running") {
    setActivity(`${event.name || "tool"} running`);
    return;
  }

  if (event.type === "tool") {
    setActivity(`${event.name || "tool"} ${event.status || "done"}`);
  }
}

function autoSizeComposer() {
  elements.messageInput.style.height = "auto";
  elements.messageInput.style.height = `${Math.min(
    elements.messageInput.scrollHeight,
    180
  )}px`;
}

function scrollToBottom() {
  elements.messages.scrollTop = elements.messages.scrollHeight;
}

async function fetchJson(url) {
  const response = await fetch(url);

  if (!response.ok) {
    throw new Error(`${url} returned ${response.status}`);
  }

  return response.json();
}

function labelForRole(role) {
  if (role === "user") {
    return "you@local";
  }

  if (role === "error") {
    return "system";
  }

  return "mr_robot";
}
