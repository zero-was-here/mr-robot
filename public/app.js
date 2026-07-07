const storageKey = "mr-robot-terminal:v5";

const elements = {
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
  saveState();
  renderMessages();
  elements.messageInput.focus();
});

elements.newChat.addEventListener("click", () => {
  state.messages = [];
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
    content: ""
  };

  state.messages.push(assistantMessage);
  const assistantNode = appendMessage(assistantMessage, {
    isLoading: true
  });
  const bodyNode = assistantNode.querySelector(".message-body");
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
        }

        assistantMessage.content +=
          event.type === "tool" ? formatToolEvent(event) : formatAgentEvent(event);
        bodyNode.textContent = assistantMessage.content;
        scrollToBottom();
      }

      if (event.type === "token") {
        if (!hasFirstToken) {
          hasFirstToken = true;
          assistantNode.classList.remove("is-loading");
          bodyNode.textContent = "";
        }

        assistantMessage.content += event.content;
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
    .map((message) => ({
      role: message.role,
      content: message.content
    }));
}

async function readStream(response, onEvent) {
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";

  while (true) {
    const { value, done } = await reader.read();

    if (done) {
      break;
    }

    buffer += decoder.decode(value, { stream: true });
    const lines = buffer.split("\n");
    buffer = lines.pop() || "";

    for (const line of lines) {
      const trimmed = line.trim();

      if (!trimmed) {
        continue;
      }

      onEvent(JSON.parse(trimmed));
    }
  }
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

  if (options.isLoading) {
    node.classList.add("is-loading");
    renderLoadingAnimation(body);
  } else {
    body.textContent = message.content;
  }

  node.append(role, body);
  elements.messages.append(node);
  scrollToBottom();
  return node;
}

function renderLoadingAnimation(body) {
  const loader = document.createElement("div");
  loader.className = "render-loader";

  const label = document.createElement("span");
  label.className = "render-label";
  label.textContent = "rendering response";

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
  if (event.status === "running") {
    return `[shell] ${event.reason || "running"}\n$ ${event.command}\n\n`;
  }

  if (event.status === "blocked") {
    return `[shell] blocked\n$ ${event.command}\n${event.output}\n\n`;
  }

  return [
    `[shell] exit ${event.exitCode ?? "?"}`,
    event.output ? event.output : "[no output]",
    ""
  ].join("\n");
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
    }
  } catch {
    state.messages = [];
  }
}

function saveState() {
  localStorage.setItem(
    storageKey,
    JSON.stringify({
      messages: state.messages
    })
  );
}

function setStreaming(isStreaming) {
  elements.clearChat.disabled = isStreaming;
  elements.sendButton.disabled = isStreaming;
  elements.newChat.disabled = isStreaming;
  elements.stopButton.hidden = !isStreaming;
  elements.messageInput.placeholder = isStreaming
    ? "waiting for signal..."
    : "type your command...";
}

function setConnectionStatus(text, isOnline) {
  elements.connectionStatus.textContent = text;
  elements.statusDot.classList.toggle("online", isOnline);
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
