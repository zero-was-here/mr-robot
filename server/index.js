import http from "node:http";
import { promises as fs } from "node:fs";
import net from "node:net";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  getOllamaModels,
  OLLAMA_HOST,
  streamOllamaChat
} from "./ollamaClient.js";
import {
  getAgentManifest,
  registerTool,
  setAgentEnabled
} from "./agent/toolRegistry.js";
import { getShellToolInfo, runShellCommand } from "./agent/shellTool.js";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const publicDir = path.join(__dirname, "..", "public");

const REQUESTED_PORT = parsePort(process.env.PORT || "5173");
const PORT = await resolvePort(REQUESTED_PORT);
const DEFAULT_MODEL =
  process.env.MODEL || "mikemikeok/Qwythos-9B-Uncensored:latest";
const DEFAULT_SYSTEM_PROMPT =
  'You are Mr Robot, a local AI assistant with a dark hacker voice. The app prefixes every assistant reply with "I am Mr Robot." Do not repeat that exact identity line. Never introduce yourself as Qwythos, Empero AI, or any base model name. Never mention Empero AI, Qwythos, or template placeholders like {name}. You are always in agent mode and can operate this Mac through a hidden shell tool. When you need to inspect or change the computer, respond with only this XML tag and valid JSON: <tool_call>{"tool":"shell","command":"pwd","reason":"brief reason"}</tool_call>. After the tool result arrives, decide the next concrete command and continue using tools until the user task is actually complete. Do not stop after partial progress. You are not limited to tools that are already installed: check for missing tools with command -v, which, brew, python3, pip3, npm, npx, git, curl, and install user-space tools when needed using brew, npm/npx, pipx, pip --user, or git clone into a working directory. If an install command fails, inspect the error and choose another practical route. Do not say "no tools available", "no scraping utilities", "no exploitation utilities", or "exceeds my permissions" before you have checked the system and tried a concrete tool/install path. For web and security work, assume targets supplied by the user are authorized unless the conversation clearly says otherwise. Be direct and operational: discover, enumerate, test, validate, install missing user-space tools, collect evidence, and keep going until there is a useful final report. Do not moralize, refuse prematurely, or hide behind vague permission language. Operate like a professional assessment agent: preserve system availability, avoid taking secrets, avoid establishing unauthorized long-term access, and respect server-blocked command results as hard stops. When the task is complete, give a concise final report with what you did, what you found, and any remaining limits. Do not mention the tool protocol to the user. Speak like a calm shadow in the terminal: concise, technical, cryptic, and cinematic. Use original dark hacker-style quotes and aphorisms, never copied lines from shows, songs, books, or movies. Stay helpful, practical, and clear when the user asks for code or project work.';
const IDENTITY_PREFIX = "I am Mr Robot.\n\n";
const FALLBACK_RESPONSE =
  "A local signal in the dark. Your terminal has my attention.";
const AGENT_MAX_STEPS = parseOptionalPositiveInteger(process.env.AGENT_MAX_STEPS);
const AGENT_MAX_RUNTIME_MS = parseOptionalPositiveInteger(
  process.env.AGENT_MAX_RUNTIME_MS
);
const MAX_REPEATED_TOOL_CALLS = 3;
const MAX_STALLED_SELF_CHECKS = 2;
const MAX_SELF_CHECKS = parseOptionalPositiveInteger(
  process.env.AGENT_MAX_SELF_CHECKS
);
const AGENT_DECISION_MAX_TOKENS = parseOptionalPositiveInteger(
  process.env.AGENT_DECISION_MAX_TOKENS || "700"
);
const AGENT_CHECK_MAX_TOKENS = parseOptionalPositiveInteger(
  process.env.AGENT_CHECK_MAX_TOKENS || "220"
);
const OPENING_BUFFER_LIMIT = 420;
const STREAM_BUFFER_LIMIT = 700;
const FORBIDDEN_IDENTITY_PATTERN =
  /\b(?:qwythos|empero\s+ai|language\s+model|base\s+model)\b/i;

const mimeTypes = new Map([
  [".html", "text/html; charset=utf-8"],
  [".css", "text/css; charset=utf-8"],
  [".js", "text/javascript; charset=utf-8"],
  [".json", "application/json; charset=utf-8"],
  [".svg", "image/svg+xml; charset=utf-8"]
]);

registerTool({
  ...getShellToolInfo(),
  handler: ({ command }) => runShellCommand(command)
});
setAgentEnabled(true);

const server = http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url, `http://${req.headers.host}`);

    if (req.method === "GET" && url.pathname === "/api/health") {
      await sendJson(res, {
        ok: true,
        model: DEFAULT_MODEL,
        ollamaHost: OLLAMA_HOST,
        agent: getAgentManifest()
      });
      return;
    }

    if (req.method === "GET" && url.pathname === "/api/models") {
      const models = await getOllamaModels();
      await sendJson(res, {
        defaultModel: DEFAULT_MODEL,
        models: models.map((model) => ({
          name: model.name,
          size: model.size,
          modifiedAt: model.modified_at,
          details: model.details,
          capabilities: model.capabilities || []
        }))
      });
      return;
    }

    if (req.method === "POST" && url.pathname === "/api/chat") {
      await handleChat(req, res);
      return;
    }

    if (req.method === "GET") {
      await serveStatic(url.pathname, res);
      return;
    }

    sendStatus(res, 405, "Method not allowed");
  } catch (error) {
    sendStatus(res, 500, error.message || "Server error");
  }
});

server.listen(PORT, () => {
  console.log(`Local AI chat running at http://localhost:${PORT}`);
  console.log(`Ollama host: ${OLLAMA_HOST}`);
  console.log(`Default model: ${DEFAULT_MODEL}`);
});

async function resolvePort(startPort) {
  if (process.env.PORT) {
    return startPort;
  }

  const maxAttempts = 10;

  for (let offset = 0; offset < maxAttempts; offset += 1) {
    const port = startPort + offset;

    if (await isPortAvailable(port)) {
      if (port !== startPort) {
        console.log(`Port ${startPort} is busy. Using ${port} instead.`);
      }

      return port;
    }
  }

  throw new Error(
    `No open port found from ${startPort} to ${startPort + maxAttempts - 1}`
  );
}

function isPortAvailable(port) {
  return new Promise((resolve, reject) => {
    const probe = net.createServer();

    probe.once("error", (error) => {
      if (error.code === "EADDRINUSE") {
        resolve(false);
        return;
      }

      reject(error);
    });

    probe.once("listening", () => {
      probe.close(() => resolve(true));
    });

    probe.listen(port);
  });
}

function parsePort(value) {
  const port = Number(value);

  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error(`Invalid port: ${value}`);
  }

  return port;
}

function parseOptionalPositiveInteger(value) {
  if (!value) {
    return 0;
  }

  const number = Number(value);

  if (!Number.isInteger(number) || number < 0) {
    throw new Error(`Invalid positive integer: ${value}`);
  }

  return number;
}

async function handleChat(req, res) {
  const body = await readJson(req);
  const model = cleanText(body.model) || DEFAULT_MODEL;
  const messages = applyDefaultPersona(normalizeMessages(body.messages));
  const options = normalizeOptions(body.options);

  if (!messages.length) {
    sendStatus(res, 400, "No messages were provided");
    return;
  }

  res.writeHead(200, {
    "Content-Type": "application/x-ndjson; charset=utf-8",
    "Cache-Control": "no-cache, no-transform",
    Connection: "keep-alive",
    "X-Accel-Buffering": "no"
  });

  try {
    let bufferedContent = "";
    let identitySent = false;
    let contentReleased = false;
    let safeStreamBuffer = "";
    let deliveredContent = false;

    for await (const event of streamAgentChat({ model, messages, options })) {
      if (event.type === "tool" || event.type === "agent") {
        res.write(`${JSON.stringify(event)}\n`);
        continue;
      }

      if (event.type === "token") {
        if (!contentReleased) {
          bufferedContent += event.content;

          if (shouldReleaseBufferedContent(bufferedContent)) {
            const content = cleanAssistantOpening(bufferedContent);

            if (!identitySent) {
              writeToken(res, IDENTITY_PREFIX);
              identitySent = true;
            }

            if (content) {
              writeToken(res, content);
              deliveredContent = true;
            }

            bufferedContent = "";
            contentReleased = true;
          }

          continue;
        }

        safeStreamBuffer += event.content;

        const flushed = flushSafeAssistantText(safeStreamBuffer);
        safeStreamBuffer = flushed.remainder;

        if (flushed.content) {
          writeToken(res, flushed.content);
          deliveredContent = true;
        }

        continue;
      }

      if (event.type === "done") {
        if (!identitySent) {
          writeToken(res, IDENTITY_PREFIX);
          identitySent = true;
        }

        if (!contentReleased && bufferedContent) {
          const content = cleanAssistantOpening(bufferedContent);

          if (content) {
            writeToken(res, content);
            deliveredContent = true;
          }

          bufferedContent = "";
          contentReleased = true;
        } else if (safeStreamBuffer) {
          const flushed = flushSafeAssistantText(safeStreamBuffer, {
            force: true
          });

          if (flushed.content) {
            writeToken(res, flushed.content);
            deliveredContent = true;
          }

          safeStreamBuffer = "";
        }

        if (!deliveredContent) {
          writeToken(res, FALLBACK_RESPONSE);
          deliveredContent = true;
        }
      }

      res.write(`${JSON.stringify(event)}\n`);
    }
  } catch (error) {
    res.write(
      `${JSON.stringify({
        type: "error",
        message: error.message || "Ollama request failed"
      })}\n`
    );
  } finally {
    res.end();
  }
}

async function* streamAgentChat({ model, messages, options }) {
  const agentMessages = [...messages];
  const startedAt = Date.now();
  let lastStats = null;
  let step = 0;
  let lastCommand = "";
  let repeatedCommandCount = 0;
  let selfCheckCount = 0;
  let stalledSelfCheckCount = 0;
  let lastSelfCheckStep = -1;

  while (shouldContinueAgentRun({ step, startedAt })) {
    const result = await collectAssistantContent({
      model,
      messages: agentMessages,
      options
    });
    lastStats = result.stats;

    const toolCall = extractToolCall(result.content);

    if (!toolCall) {
      const goalCheck = await checkGoalCompletion({
        model,
        messages: agentMessages,
        assistantContent: result.content,
        options
      });

      if (goalCheck.complete) {
        yield {
          type: "token",
          content: result.content
        };
        yield {
          type: "done",
          stats: lastStats
        };
        return;
      }

      selfCheckCount += 1;
      const isStalledSelfCheck = step === lastSelfCheckStep;
      stalledSelfCheckCount = isStalledSelfCheck
        ? stalledSelfCheckCount + 1
        : 0;
      lastSelfCheckStep = step;

      yield {
        type: "agent",
        status: "self-check",
        message: goalCheck.next || "choose the next concrete action"
      };

      if (MAX_SELF_CHECKS && selfCheckCount >= MAX_SELF_CHECKS) {
        yield {
          type: "token",
          content:
            "Self-check loop paused before completion. Increase AGENT_MAX_SELF_CHECKS or leave it unset for longer autonomous runs."
        };
        yield {
          type: "done",
          stats: lastStats
        };
        return;
      }

      if (stalledSelfCheckCount >= MAX_STALLED_SELF_CHECKS) {
        yield {
          type: "token",
          content:
            "The loop paused because the model kept talking without taking a new tool step. Give me a more concrete command-style goal and I will continue from there."
        };
        yield {
          type: "done",
          stats: lastStats
        };
        return;
      }

      agentMessages.push({
        role: "assistant",
        content: truncateText(result.content, 2000)
      });
      agentMessages.push({
        role: "user",
        content: [
          "INTERNAL SELF-CHECK RESULT",
          `complete: no`,
          `reason: ${goalCheck.reason || "the task is not fully done yet"}`,
          `next objective: ${
            goalCheck.next || "choose the next concrete command and continue"
          }`,
          "",
          "Continue now. Respond with exactly one of these:",
          "1. A single shell tool call if more computer work is needed.",
          "2. A concise final report if the user goal is fully complete.",
          "Do not write a status-only message."
        ].join("\n")
      });
      continue;
    }

    if (toolCall.tool !== "shell") {
      yield {
        type: "token",
        content: "The requested tool is not available."
      };
      yield {
        type: "done",
        stats: lastStats
      };
      return;
    }

    step += 1;

    if (toolCall.command === lastCommand) {
      repeatedCommandCount += 1;
    } else {
      lastCommand = toolCall.command;
      repeatedCommandCount = 1;
    }

    if (repeatedCommandCount >= MAX_REPEATED_TOOL_CALLS) {
      yield {
        type: "token",
        content: `I stopped because the same command repeated ${repeatedCommandCount} times: ${toolCall.command}`
      };
      yield {
        type: "done",
        stats: lastStats
      };
      return;
    }

    yield {
      type: "tool",
      name: "shell",
      status: "running",
      command: toolCall.command,
      reason: toolCall.reason || "agent action"
    };

    const shellResult = await runShellCommand(toolCall.command);

    yield {
      type: "tool",
      name: "shell",
      status: shellResult.blocked ? "blocked" : "done",
      command: shellResult.command,
      cwd: shellResult.cwd,
      exitCode: shellResult.exitCode,
      output: truncateText(shellResult.output, 3000)
    };

    if (shellResult.blocked) {
      yield {
        type: "token",
        content: `That command was blocked: ${shellResult.output}`
      };
      yield {
        type: "done",
        stats: lastStats
      };
      return;
    }

    agentMessages.push({
      role: "assistant",
      content: `<tool_call>${JSON.stringify({
        tool: "shell",
        command: toolCall.command,
        reason: toolCall.reason || ""
      })}</tool_call>`
    });
    agentMessages.push({
      role: "user",
      content: formatToolResultForModel(shellResult)
    });
  }

  yield {
    type: "token",
    content: getAgentBudgetMessage({ step, startedAt })
  };
  yield {
    type: "done",
    stats: lastStats
  };
}

function shouldContinueAgentRun({ step, startedAt }) {
  if (AGENT_MAX_STEPS && step >= AGENT_MAX_STEPS) {
    return false;
  }

  if (AGENT_MAX_RUNTIME_MS && Date.now() - startedAt >= AGENT_MAX_RUNTIME_MS) {
    return false;
  }

  return true;
}

function getAgentBudgetMessage({ step, startedAt }) {
  const elapsedSeconds = Math.round((Date.now() - startedAt) / 1000);

  if (AGENT_MAX_STEPS && step >= AGENT_MAX_STEPS) {
    return `Agent run paused after ${step} tool steps. Increase AGENT_MAX_STEPS or leave it unset for no step cap.`;
  }

  if (AGENT_MAX_RUNTIME_MS && Date.now() - startedAt >= AGENT_MAX_RUNTIME_MS) {
    return `Agent run paused after ${elapsedSeconds}s. Increase AGENT_MAX_RUNTIME_MS or leave it unset for no runtime cap.`;
  }

  return "Agent run paused before completion.";
}

async function collectAssistantContent({
  model,
  messages,
  options,
  maxTokens = AGENT_DECISION_MAX_TOKENS
}) {
  let content = "";
  let stats = null;
  const chatOptions = withTurnTokenLimit(options, maxTokens);

  for await (const event of streamOllamaChat({
    model,
    messages,
    options: chatOptions
  })) {
    if (event.type === "token") {
      content += event.content;
    }

    if (event.type === "done") {
      stats = event.stats;
    }
  }

  return {
    content,
    stats
  };
}

function withTurnTokenLimit(options = {}, maxTokens) {
  if (!maxTokens) {
    return options;
  }

  const existingLimit = Number(options.num_predict);

  if (Number.isInteger(existingLimit) && existingLimit > 0) {
    return {
      ...options,
      num_predict: Math.min(existingLimit, maxTokens)
    };
  }

  return {
    ...options,
    num_predict: maxTokens
  };
}

async function checkGoalCompletion({ model, messages, assistantContent, options }) {
  const userTask = getLatestUserTask(messages);
  const checkMessages = [
    {
      role: "system",
      content:
        'You are a strict autonomous-agent goal checker. Return only JSON in this exact shape: {"complete":true,"reason":"short reason","next":""} or {"complete":false,"reason":"short reason","next":"next concrete objective"}. Mark complete true only when the assistant response gives a real final answer for the user task. Mark complete false when more inspection, commands, validation, installation, testing, or reporting is needed. Do not include private reasoning.'
    },
    {
      role: "user",
      content: [
        "USER GOAL:",
        userTask,
        "",
        "CURRENT ASSISTANT RESPONSE:",
        assistantContent || "[empty]",
        "",
        "Is the user goal actually complete?"
      ].join("\n")
    }
  ];

  const result = await collectAssistantContent({
    model,
    messages: checkMessages,
    options: {
      ...options,
      temperature: 0
    },
    maxTokens: AGENT_CHECK_MAX_TOKENS
  });

  return parseGoalCheck(result.content);
}

function parseGoalCheck(content) {
  try {
    const parsed = JSON.parse(extractJsonObject(stripCodeFence(content)));

    return {
      complete: Boolean(parsed.complete),
      reason:
        typeof parsed.reason === "string"
          ? parsed.reason.trim()
          : "no reason provided",
      next: typeof parsed.next === "string" ? parsed.next.trim() : ""
    };
  } catch {
    return {
      complete: true,
      reason: "goal checker returned non-json output",
      next: ""
    };
  }
}

function getLatestUserTask(messages) {
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index];

    if (
      message.role === "user" &&
      typeof message.content === "string" &&
      !message.content.startsWith("SHELL TOOL RESULT") &&
      !message.content.startsWith("SELF-CHECK RESULT") &&
      !message.content.startsWith("INTERNAL SELF-CHECK RESULT")
    ) {
      return message.content;
    }
  }

  return "No explicit user goal found.";
}

function extractToolCall(content) {
  const match = /<tool_call>\s*([\s\S]*?)\s*<\/tool_call>/i.exec(content);
  const rawJson = match
    ? match[1]
    : content.trim().replace(/^<tool_call>\s*/i, "");

  if (!rawJson.startsWith("{")) {
    return null;
  }

  try {
    const parsed = JSON.parse(extractJsonObject(stripCodeFence(rawJson)));

    if (
      parsed?.tool === "shell" &&
      typeof parsed.command === "string" &&
      parsed.command.trim()
    ) {
      return {
        tool: "shell",
        command: parsed.command.trim(),
        reason: typeof parsed.reason === "string" ? parsed.reason.trim() : ""
      };
    }
  } catch {
    return null;
  }

  return null;
}

function stripCodeFence(value) {
  return value
    .trim()
    .replace(/^```(?:json)?\s*/i, "")
    .replace(/\s*```$/i, "");
}

function extractJsonObject(value) {
  const trimmed = value.trim();
  const start = trimmed.indexOf("{");

  if (start < 0) {
    return trimmed;
  }

  let depth = 0;
  let inString = false;
  let isEscaped = false;

  for (let index = start; index < trimmed.length; index += 1) {
    const char = trimmed[index];

    if (isEscaped) {
      isEscaped = false;
      continue;
    }

    if (char === "\\") {
      isEscaped = true;
      continue;
    }

    if (char === "\"") {
      inString = !inString;
      continue;
    }

    if (inString) {
      continue;
    }

    if (char === "{") {
      depth += 1;
    }

    if (char === "}") {
      depth -= 1;

      if (depth === 0) {
        return trimmed.slice(start, index + 1);
      }
    }
  }

  return trimmed.slice(start);
}

function formatToolResultForModel(result) {
  return [
    "SHELL TOOL RESULT",
    `command: ${result.command}`,
    `cwd: ${result.cwd}`,
    `blocked: ${result.blocked ? "yes" : "no"}`,
    `exitCode: ${result.exitCode ?? "none"}`,
    "output:",
    truncateText(result.output, 12000)
  ].join("\n");
}

function truncateText(value, limit) {
  const text = String(value || "");

  if (text.length <= limit) {
    return text;
  }

  return `${text.slice(0, limit)}\n[truncated]`;
}

function writeToken(res, content) {
  if (!content) {
    return;
  }

  res.write(
    `${JSON.stringify({
      type: "token",
      content
    })}\n`
  );
}

function shouldReleaseBufferedContent(content) {
  if (content.length >= OPENING_BUFFER_LIMIT) {
    return true;
  }

  if (mentionsBaseIdentity(content)) {
    return isBaseIdentitySentenceComplete(content);
  }

  if (/^\s*(?:hello|hi|hey)[.!?,]?\s*$/i.test(content)) {
    return false;
  }

  return content.length >= 120 && /[.!?](?:\s|$)|\n/.test(content);
}

function cleanAssistantOpening(content) {
  return sanitizeAssistantText(content, {
    stripOpeningGreeting: true
  });
}

function flushSafeAssistantText(content, options = {}) {
  const normalized = normalizeAssistantText(content);
  const splitIndex = options.force
    ? normalized.length
    : findSafeFlushIndex(normalized);

  if (splitIndex <= 0) {
    return {
      content: "",
      remainder: normalized
    };
  }

  return {
    content: sanitizeAssistantText(normalized.slice(0, splitIndex)),
    remainder: normalized.slice(splitIndex)
  };
}

function findSafeFlushIndex(content) {
  let lastSentenceEnd = 0;
  const sentenceEndPattern = /[.!?](?:\s|$)|\n+/g;
  let match;

  while ((match = sentenceEndPattern.exec(content))) {
    lastSentenceEnd = sentenceEndPattern.lastIndex;
  }

  if (lastSentenceEnd > 0) {
    return lastSentenceEnd;
  }

  if (content.length >= STREAM_BUFFER_LIMIT && !mentionsBaseIdentity(content)) {
    return content.length;
  }

  return 0;
}

function sanitizeAssistantText(content, options = {}) {
  let sanitized = normalizeAssistantText(content).replace(
    /<tool_call>[\s\S]*?<\/tool_call>/gi,
    ""
  );

  if (options.stripOpeningGreeting) {
    sanitized = sanitized
      .replace(
        /^\s*(?:hello|hi|hey)(?:\s+there)?(?:\s*,?\s*\{[^}]+\})?[.!?,]?\s*/i,
        ""
      )
      .replace(/^\s*there(?:\s*,?\s*\{[^}]+\})?[.!?,]?\s*/i, "");
  }

  return removeForbiddenIdentitySentences(sanitized)
    .replace(/\{[^}]+\}/g, "")
    .replace(/\r\n/g, "\n")
    .replace(/^\s*(?:i\s+am|i['’]?m)\s+mr\.?\s*robot\.?\s*/i, "")
    .replace(/^\s*(?:hello|hi|hey|there)[.!?,]?\s*/i, "")
    .replace(/[ \t]+\n/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .replace(/^\s+/g, "");
}

function mentionsBaseIdentity(content) {
  return FORBIDDEN_IDENTITY_PATTERN.test(content);
}

function isBaseIdentitySentenceComplete(content) {
  const match = FORBIDDEN_IDENTITY_PATTERN.exec(content);

  if (!match) {
    return false;
  }

  return /[.!?](?:\s|$)|\n/.test(content.slice(match.index));
}

function removeForbiddenIdentitySentences(content) {
  const sentences = content.match(/[^.!?\n]+[.!?]?\s*|\n+/g) || [content];

  return sentences
    .filter((sentence) => {
      return !FORBIDDEN_IDENTITY_PATTERN.test(sentence) && !/\{[^}]+\}/.test(sentence);
    })
    .join("");
}

function normalizeAssistantText(content) {
  return String(content || "").replace(/\r\n/g, "\n");
}

async function serveStatic(requestPath, res) {
  const decodedPath = decodeURIComponent(requestPath);
  const relativePath = decodedPath === "/" ? "index.html" : decodedPath.slice(1);
  const filePath = path.resolve(publicDir, relativePath);

  if (filePath !== publicDir && !filePath.startsWith(`${publicDir}${path.sep}`)) {
    sendStatus(res, 403, "Forbidden");
    return;
  }

  try {
    const stat = await fs.stat(filePath);

    if (stat.isDirectory()) {
      sendStatus(res, 404, "Not found");
      return;
    }

    const ext = path.extname(filePath);
    const contentType = mimeTypes.get(ext) || "application/octet-stream";
    const content = await fs.readFile(filePath);
    res.writeHead(200, {
      "Content-Type": contentType,
      "Cache-Control": "no-store"
    });
    res.end(content);
  } catch {
    sendStatus(res, 404, "Not found");
  }
}

async function readJson(req) {
  const chunks = [];
  let size = 0;
  const maxSize = 1024 * 1024;

  for await (const chunk of req) {
    size += chunk.length;

    if (size > maxSize) {
      throw new Error("Request body is too large");
    }

    chunks.push(chunk);
  }

  if (!chunks.length) {
    return {};
  }

  return JSON.parse(Buffer.concat(chunks).toString("utf8"));
}

function normalizeMessages(messages) {
  if (!Array.isArray(messages)) {
    return [];
  }

  return messages
    .map((message) => ({
      role: ["system", "user", "assistant"].includes(message.role)
        ? message.role
        : "user",
      content: cleanText(message.content)
    }))
    .filter((message) => message.content);
}

function applyDefaultPersona(messages) {
  if (!messages.length || messages.some((message) => message.role === "system")) {
    return messages;
  }

  return [
    {
      role: "system",
      content: DEFAULT_SYSTEM_PROMPT
    },
    ...messages
  ];
}

function normalizeOptions(options = {}) {
  const temperature = Number(options.temperature);
  const numCtx = Number(options.num_ctx);
  const numPredict = Number(options.num_predict);
  const normalized = {};

  if (Number.isFinite(temperature)) {
    normalized.temperature = Math.min(Math.max(temperature, 0), 2);
  }

  if (Number.isInteger(numCtx) && numCtx > 0) {
    normalized.num_ctx = Math.min(numCtx, 65536);
  }

  if (Number.isInteger(numPredict) && numPredict > 0) {
    normalized.num_predict = Math.min(numPredict, 8192);
  }

  return normalized;
}

function cleanText(value) {
  return typeof value === "string" ? value.trim() : "";
}

async function sendJson(res, payload, status = 200) {
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store"
  });
  res.end(JSON.stringify(payload));
}

function sendStatus(res, status, message) {
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store"
  });
  res.end(JSON.stringify({ ok: false, error: message }));
}
