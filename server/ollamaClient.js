const DEFAULT_OLLAMA_HOST = "http://127.0.0.1:11434";

export const OLLAMA_HOST = normalizeHost(
  process.env.OLLAMA_HOST || DEFAULT_OLLAMA_HOST
);

function normalizeHost(host) {
  return host.replace(/\/+$/, "");
}

export async function getOllamaModels() {
  const response = await fetch(`${OLLAMA_HOST}/api/tags`);

  if (!response.ok) {
    throw new Error(`Ollama returned ${response.status} while listing models`);
  }

  const data = await response.json();
  return Array.isArray(data.models) ? data.models : [];
}

export async function* streamOllamaChat({
  model,
  messages,
  options = {},
  tools,
  format,
  think,
  signal
}) {
  const response = await fetch(`${OLLAMA_HOST}/api/chat`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json"
    },
    body: JSON.stringify({
      model,
      messages,
      options,
      ...(Array.isArray(tools) && tools.length ? { tools } : {}),
      ...(format ? { format } : {}),
      ...(typeof think === "boolean" ? { think } : {}),
      stream: true
    }),
    signal
  });

  if (!response.ok) {
    const detail = await safeReadText(response);
    throw new Error(
      `Ollama returned ${response.status}${detail ? `: ${detail}` : ""}`
    );
  }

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

      const payload = JSON.parse(trimmed);

      if (payload.message?.content) {
        yield {
          type: "token",
          content: payload.message.content
        };
      }

      if (payload.message?.thinking) {
        yield {
          type: "thinking",
          content: payload.message.thinking
        };
      }

      if (Array.isArray(payload.message?.tool_calls)) {
        yield {
          type: "tool_calls",
          toolCalls: payload.message.tool_calls
        };
      }

      if (payload.done) {
        yield {
          type: "done",
          stats: {
            totalDuration: payload.total_duration,
            loadDuration: payload.load_duration,
            promptEvalCount: payload.prompt_eval_count,
            evalCount: payload.eval_count,
            doneReason: payload.done_reason
          }
        };
      }
    }
  }
}

async function safeReadText(response) {
  try {
    return await response.text();
  } catch {
    return "";
  }
}
