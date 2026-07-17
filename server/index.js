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
  runTool,
  setAgentEnabled
} from "./agent/toolRegistry.js";
import { getBrowserToolInfos } from "./agent/browserTools.js";
import { getCodeToolInfos } from "./agent/codeTools.js";
import { getFileToolInfos } from "./agent/fileTools.js";
import { getProcessToolInfos } from "./agent/processTools.js";
import { getShellToolInfo, runShellTool } from "./agent/shellTool.js";
import { buildSystemPrompt } from "./agent/systemPrompt.js";
import { getTaskToolInfos } from "./agent/taskTools.js";
import { getWebAssessmentToolInfos } from "./agent/webAssessmentTools.js";
import { getWebToolInfos } from "./agent/webTools.js";
import { WORKSPACE_ROOT } from "./agent/workspace.js";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const publicDir = path.join(__dirname, "..", "public");

const HOST = process.env.HOST || "127.0.0.1";
const REQUESTED_PORT = parsePort(process.env.PORT || "5173");
const PORT = await resolvePort(REQUESTED_PORT);
const DEFAULT_MODEL =
  process.env.MODEL || "mikemikeok/Qwythos-9B-Uncensored:latest";
let DEFAULT_SYSTEM_PROMPT = "";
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
  process.env.AGENT_DECISION_MAX_TOKENS || "900"
);
const AGENT_REPAIR_MAX_TOKENS = parseOptionalPositiveInteger(
  process.env.AGENT_REPAIR_MAX_TOKENS || "1600"
);
const AGENT_CHECK_MAX_TOKENS = parseOptionalPositiveInteger(
  process.env.AGENT_CHECK_MAX_TOKENS || "300"
);
const AGENT_NUM_CTX = parseOptionalPositiveInteger(
  process.env.AGENT_NUM_CTX || "8192"
);
const AGENT_CONTEXT_CHAR_BUDGET = parseOptionalPositiveInteger(
  process.env.AGENT_CONTEXT_CHAR_BUDGET || "24000"
);
const OPENING_BUFFER_LIMIT = 420;
const STREAM_BUFFER_LIMIT = 700;
const FORBIDDEN_IDENTITY_PATTERN =
  /\b(?:qwythos|empero\s+ai|language\s+model|base\s+model)\b/i;
const FORBIDDEN_BASE_IDENTITY_PATTERN = /\b(?:qwythos|empero\s+ai)\b/i;

const mimeTypes = new Map([
  [".html", "text/html; charset=utf-8"],
  [".css", "text/css; charset=utf-8"],
  [".js", "text/javascript; charset=utf-8"],
  [".json", "application/json; charset=utf-8"],
  [".svg", "image/svg+xml; charset=utf-8"]
]);

registerTool({
  ...getShellToolInfo(),
  handler: runShellTool
});

for (const tool of getFileToolInfos()) {
  registerTool(tool);
}

for (const tool of getCodeToolInfos()) {
  registerTool(tool);
}

for (const tool of getProcessToolInfos()) {
  registerTool(tool);
}

for (const tool of getBrowserToolInfos()) {
  registerTool(tool);
}

for (const tool of getWebToolInfos()) {
  registerTool(tool);
}

for (const tool of getWebAssessmentToolInfos()) {
  registerTool(tool);
}

for (const tool of getTaskToolInfos()) {
  registerTool(tool);
}

DEFAULT_SYSTEM_PROMPT = buildSystemPrompt();

setAgentEnabled(true);

const server = http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url, `http://${req.headers.host}`);

    if (req.method === "GET" && url.pathname === "/api/health") {
      await sendJson(res, {
        ok: true,
        model: DEFAULT_MODEL,
        ollamaHost: OLLAMA_HOST,
        host: HOST,
        port: PORT,
        workspace: WORKSPACE_ROOT,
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

server.listen(PORT, HOST, () => {
  const displayHost = ["0.0.0.0", "::"].includes(HOST) ? "localhost" : HOST;
  console.log(`Local AI chat running at http://${displayHost}:${PORT}`);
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

    if (await isPortAvailable(port, HOST)) {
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

function isPortAvailable(port, host) {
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

    probe.listen(port, host);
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

  const runController = new AbortController();
  const abortRun = () => runController.abort();
  const abortClosedResponse = () => {
    if (!res.writableEnded) {
      abortRun();
    }
  };
  req.once("aborted", abortRun);
  res.once("close", abortClosedResponse);

  try {
    let bufferedContent = "";
    let identitySent = false;
    let contentReleased = false;
    let safeStreamBuffer = "";
    let deliveredContent = false;

    for await (const event of streamAgentChat({
      model,
      messages,
      options,
      signal: runController.signal
    })) {
      if (runController.signal.aborted) {
        break;
      }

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
    if (!runController.signal.aborted && !res.writableEnded) {
      res.write(
        `${JSON.stringify({
          type: "error",
          message: error.message || "Ollama request failed"
        })}\n`
      );
    }
  } finally {
    req.off("aborted", abortRun);
    res.off("close", abortClosedResponse);

    if (!res.writableEnded) {
      res.end();
    }
  }
}

async function* streamAgentChat({ model, messages, options, signal }) {
  const agentMessages = [...messages];
  const startedAt = Date.now();
  let lastStats = null;
  let step = 0;
  let lastToolSignature = "";
  let repeatedToolCount = 0;
  let selfCheckCount = 0;
  let stalledSelfCheckCount = 0;
  let lastSelfCheckStep = -1;
  let loopRecoveryCount = 0;
  let lastSupervisorObjective = "";
  let lastSupervisorStep = -3;
  const toolHistory = [];

  yield {
    type: "agent",
    status: "workspace",
    message: `workspace locked on ${WORKSPACE_ROOT}`
  };

  while (!signal?.aborted && shouldContinueAgentRun({ step, startedAt })) {
    yield {
      type: "agent",
      status: step === 0 ? "planning" : "thinking",
      message:
        step === 0
          ? "mapping the task and selecting tools"
          : `choosing next move after ${step} tool step${step === 1 ? "" : "s"}`
    };

    const result = await collectAssistantContent({
      model,
      messages: buildModelMessages(agentMessages, toolHistory),
      options,
      tools: getNativeToolDefinitions(),
      signal
    });
    lastStats = result.stats;

    if (result.contextRetries) {
      yield {
        type: "agent",
        status: "memory",
        message: `context compacted automatically (${result.contextRetries} retr${
          result.contextRetries === 1 ? "y" : "ies"
        })`
      };
    }

    let toolCall =
      normalizeNativeToolCall(result.toolCalls?.[0]) ||
      extractToolCall(result.content);

    if (!toolCall) {
      const forcedObjective = getProgressOverride({
        messages: agentMessages,
        toolHistory
      });

      if (forcedObjective) {
        const repairedCall = await requestForcedToolCall({
          model,
          messages: agentMessages,
          toolHistory,
          objective: forcedObjective,
          options,
          signal
        });

        if (repairedCall) {
          toolCall = repairedCall;
          yield {
            type: "agent",
            status: "recovery",
            message: `converted stalled narration into ${toolCall.tool}`
          };
        }
      }
    }

    if (!toolCall) {
      const progressOverride = getProgressOverride({
        messages: agentMessages,
        toolHistory
      });
      let goalCheck = (progressOverride || looksLikePartialToolCall(result.content))
        ? {
            complete: false,
            reason:
              progressOverride?.reason ||
              "the previous tool call was malformed or truncated",
            next:
              progressOverride?.next ||
              "retry as one complete tool call. If you are creating files, use write_file for exactly one file now; do not list the empty directory again"
          }
        : await checkGoalCompletion({
            model,
            messages: agentMessages,
            assistantContent: result.content,
            options,
            signal
          });

      if (
        goalCheck.complete &&
        isLikelyActionTask(getLatestUserTask(agentMessages)) &&
        toolHistory.length
      ) {
        goalCheck = {
          complete: false,
          reason: "action-task evidence must pass the completion supervisor",
          next:
            "update any unfinished plan steps, then call complete_task with the verified results"
        };
      }

      if (goalCheck.complete) {
        yield {
          type: "agent",
          status: "finalizing",
          message: goalCheck.reason || "goal satisfied, preparing report"
        };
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
        loopRecoveryCount += 1;
        yield {
          type: "agent",
          status: "replanning",
          message: "narration stalled; rebuilding the next executable step"
        };
        agentMessages.push({
          role: "user",
          content: [
            "LOOP RECOVERY",
            `recovery attempt: ${loopRecoveryCount}`,
            "No new tool step happened. Do not repeat the narration.",
            "Review the current goal and working memory, then respond with one different executable tool call.",
            "Use update_plan if the route is unclear. Use complete_task only when tool evidence proves the requested outcome is finished."
          ].join("\n")
        });
        stalledSelfCheckCount = 0;
        continue;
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
          "1. A single complete tool call if more computer work is needed. Use write_file immediately when the task is to create missing files.",
          "2. A concise final report if the user goal is fully complete.",
          "Do not write a status-only message."
        ].join("\n")
      });
      continue;
    }

    const toolCallCorrection = getToolCallCorrection({
      toolCall,
      messages: agentMessages,
      toolHistory
    });

    if (toolCallCorrection) {
      const repairedCall = await requestForcedToolCall({
        model,
        messages: agentMessages,
        toolHistory,
        objective: toolCallCorrection,
        options,
        signal
      });
      const repairedCorrection = repairedCall
        ? getToolCallCorrection({
            toolCall: repairedCall,
            messages: agentMessages,
            toolHistory
          })
        : toolCallCorrection;

      if (repairedCall && !repairedCorrection) {
        toolCall = repairedCall;
        yield {
          type: "agent",
          status: "recovery",
          message: `corrected tool target to ${getToolTarget(toolCall.input)}`
        };
      } else {
        yield {
          type: "agent",
          status: "self-check",
          message: toolCallCorrection.next
        };
        agentMessages.push({
          role: "user",
          content: [
            "TOOL CALL CORRECTION",
            `reason: ${toolCallCorrection.reason}`,
            `next: ${toolCallCorrection.next}`,
            "Return one corrected complete tool call now."
          ].join("\n")
        });
        continue;
      }
    }

    step += 1;

    const toolSignature = getToolCallSignature(toolCall);

    if (toolSignature === lastToolSignature) {
      repeatedToolCount += 1;
    } else {
      lastToolSignature = toolSignature;
      repeatedToolCount = 1;
    }

    if (repeatedToolCount >= MAX_REPEATED_TOOL_CALLS) {
      loopRecoveryCount += 1;
      const needsFileCreation = shouldRecoverFromRepeatedTool({
        toolCall,
        toolHistory,
        messages
      });
      yield {
        type: "agent",
        status: "replanning",
        message: needsFileCreation
          ? "empty target detected; switching from inspection to creation"
          : "repeated action produced no progress; selecting another route"
      };
      agentMessages.push({
        role: "user",
        content: needsFileCreation
          ? [
              "LOOP RECOVERY",
              `repeated call: ${toolSignature}`,
              "The create target is still empty.",
              "Your next response must be one write_file call for the first requested file.",
              "Do not inspect the same path again until a file has been written."
            ].join("\n")
          : [
              "LOOP RECOVERY",
              `repeated call: ${toolSignature}`,
              "That exact action has already produced the available evidence.",
              "Choose a different tool or input that advances the goal. If the evidence already proves completion, call complete_task."
            ].join("\n")
      });
      repeatedToolCount = 0;
      lastToolSignature = "";
      continue;
    }

    yield {
      type: "tool",
      name: toolCall.tool,
      status: "running",
      command: toolCall.input.command,
      path: getToolTarget(toolCall.input),
      reason: toolCall.reason || "agent action"
    };

    const toolResult = await safeRunAgentTool(toolCall, signal);
    toolHistory.push(compactToolHistoryEntry(toolResult));

    yield {
      type: "tool",
      name: toolCall.tool,
      status: toolResult.blocked
        ? "blocked"
        : toolResult.ok === false
          ? "failed"
          : "done",
      command: toolResult.command,
      path: toolResult.path,
      cwd: toolResult.cwd,
      exitCode: toolResult.exitCode,
      plan: toolResult.plan,
      processId: toolResult.processId,
      processStatus: toolResult.status,
      sessionId: toolResult.sessionId,
      artifact: toolResult.artifact,
      output: truncateText(toolResult.output, 3000)
    };

    if (toolCall.nativeCall) {
      agentMessages.push({
        role: "assistant",
        content: "",
        tool_calls: [toolCall.nativeCall]
      });
      agentMessages.push({
        role: "tool",
        tool_name: toolCall.tool,
        content: formatToolResultForModel(toolResult)
      });
    } else {
      agentMessages.push({
        role: "assistant",
        content: `<tool_call>${JSON.stringify(toolCall.raw)}</tool_call>`
      });
      agentMessages.push({
        role: "user",
        content: formatToolResultForModel(toolResult)
      });
    }

    if (toolCall.tool !== "complete_task") {
      const supervisorObjective = getProgressOverride({
        messages: agentMessages,
        toolHistory
      });
      const objectiveText = supervisorObjective
        ? `${supervisorObjective.reason}; ${supervisorObjective.next}`
        : "";

      if (
        objectiveText &&
        (objectiveText !== lastSupervisorObjective ||
          step - lastSupervisorStep >= 3)
      ) {
        lastSupervisorObjective = objectiveText;
        lastSupervisorStep = step;
        yield {
          type: "agent",
          status: "checkpoint",
          message: supervisorObjective.next
        };
        agentMessages.push({
          role: "user",
          content: [
            "SUPERVISOR OBJECTIVE",
            `reason: ${supervisorObjective.reason}`,
            `next: ${supervisorObjective.next}`,
            "Advance this milestone now unless the latest failure must be fixed first."
          ].join("\n")
        });
      }
    }

    if (toolResult.completion && toolResult.ok) {
      const rejection = getCompletionRejection({
        messages: agentMessages,
        toolHistory
      });

      if (!rejection) {
        yield {
          type: "agent",
          status: "finalizing",
          message: "verified evidence collected; closing the task"
        };
        yield {
          type: "token",
          content: formatTaskCompletion(toolResult.completion)
        };
        yield {
          type: "done",
          stats: lastStats
        };
        return;
      }

      yield {
        type: "agent",
        status: "self-check",
        message: rejection
      };
      agentMessages.push({
        role: "user",
        content: [
          "COMPLETION REJECTED",
          rejection,
          "Continue with the missing tool work and verification."
        ].join("\n")
      });
      continue;
    }

    if (toolResult.blocked) {
      yield {
        type: "agent",
        status: "replanning",
        message: "tool route unavailable; choosing a permitted alternative"
      };
      agentMessages.push({
        role: "user",
        content: [
          "TOOL ROUTE BLOCKED",
          "Do not retry or bypass the same blocked operation.",
          "Choose another legitimate route that advances the user goal. If no route can satisfy the goal, gather the evidence and report the concrete blocker through complete_task."
        ].join("\n")
      });
    }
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

async function safeRunAgentTool(toolCall, signal) {
  try {
    const result = await runTool(toolCall.tool, toolCall.input, { signal });

    return {
      tool: toolCall.tool,
      cwd: WORKSPACE_ROOT,
      ...result
    };
  } catch (error) {
    return {
      ok: false,
      blocked: false,
      tool: toolCall.tool,
      command: toolCall.input.command,
      path: getToolTarget(toolCall.input),
      cwd: WORKSPACE_ROOT,
      exitCode: null,
      output: error.message || `Tool failed: ${toolCall.tool}`
    };
  }
}

function getToolCallSignature(toolCall) {
  if (toolCall.tool === "shell") {
    return `shell:${toolCall.input.command}`;
  }

  if (toolCall.tool === "read_file" || toolCall.tool === "list_files") {
    return `${toolCall.tool}:${toolCall.input.path || "."}:${
      toolCall.input.start_line || ""
    }:${toolCall.input.end_line || ""}`;
  }

  if (toolCall.tool === "search_files") {
    return `search_files:${toolCall.input.path || "."}:${
      toolCall.input.query || ""
    }:${toolCall.input.file_pattern || ""}`;
  }

  if (toolCall.tool === "edit_file") {
    return `edit_file:${toolCall.input.path || ""}:${String(
      toolCall.input.old_text || ""
    ).length}:${String(toolCall.input.new_text || "").length}`;
  }

  if (["start_process", "read_process", "write_process", "stop_process"].includes(toolCall.tool)) {
    return `${toolCall.tool}:${
      toolCall.input.process_id || toolCall.input.command || ""
    }`;
  }

  if (["browser_open", "browser_action", "browser_close"].includes(toolCall.tool)) {
    return `${toolCall.tool}:${
      toolCall.input.session_id || toolCall.input.url || ""
    }:${toolCall.input.action || ""}:${
      toolCall.input.selector || toolCall.input.element_index || ""
    }`;
  }

  if (toolCall.tool === "check_web_app") {
    return `check_web_app:${toolCall.input.entry}`;
  }

  if (toolCall.tool === "web_probe") {
    return `web_probe:${toolCall.input.target || ""}`;
  }

  if (toolCall.tool === "http_request") {
    return `http_request:${toolCall.input.method || "GET"}:${toolCall.input.url || ""}`;
  }

  if (toolCall.tool === "dns_lookup") {
    return `dns_lookup:${toolCall.input.hostname || ""}`;
  }

  if (toolCall.tool === "tool_inventory") {
    return `tool_inventory:${JSON.stringify(toolCall.input.commands || [])}`;
  }

  if (toolCall.tool === "write_file") {
    return `write_file:${toolCall.input.path}:${String(
      toolCall.input.content || ""
    ).length}`;
  }

  if (toolCall.tool === "update_plan") {
    return `update_plan:${JSON.stringify(toolCall.input.plan || [])}`;
  }

  if (toolCall.tool === "complete_task") {
    return `complete_task:${toolCall.input.summary || ""}`;
  }

  return `${toolCall.tool}:${JSON.stringify(toolCall.input)}`;
}

function getToolTarget(input = {}) {
  return (
    input.path ||
    input.entry ||
    input.url ||
    input.target ||
    input.hostname ||
    input.process_id ||
    input.session_id ||
    input.query ||
    ""
  );
}

function shouldRecoverFromRepeatedTool({ toolCall, toolHistory, messages }) {
  const task = getLatestUserTask(messages);

  if (!isLikelyCreateTask(task)) {
    return false;
  }

  if (toolHistory.some((entry) => entry.tool === "write_file")) {
    return false;
  }

  if (toolCall.tool === "list_files") {
    return true;
  }

  if (
    toolCall.tool === "shell" &&
    /\b(?:ls|find)\b/.test(toolCall.input.command || "")
  ) {
    return true;
  }

  return false;
}

function getProgressOverride({ messages, toolHistory }) {
  const task = getLatestUserTask(messages);

  if (!isLikelyCreateTask(task)) {
    return null;
  }

  const writtenFiles = toolHistory
    .filter((entry) => entry.tool === "write_file" && entry.path)
    .map((entry) => entry.path);
  const requestedRoot = extractRequestedProjectRoot(task);
  const requestedFile = extractRequestedFilePath(task);
  const nodeProject = isLikelyNodeProjectTask(task);

  if (!writtenFiles.length) {
    return {
      reason: "the create task has not written any files yet",
      next:
        requestedFile
          ? `write the requested file at ${requestedFile} with write_file`
          : nodeProject && requestedRoot
          ? `write a valid Node package file at ${requestedRoot}/package.json with write_file`
          : requestedRoot
            ? `write the first useful file inside ${requestedRoot} with write_file; do not use the directory itself as a file path`
            : "write the first requested file now with write_file"
    };
  }

  const jsFiles = Array.from(
    new Set(writtenFiles.filter((file) => /\.m?js$/i.test(file)))
  );
  const indexFile = findLatestIndexHtml(writtenFiles);
  const projectRoot = requestedRoot || inferCreatedProjectRoot(toolHistory);

  if (
    nodeProject &&
    !writtenFiles.some((file) => /(?:^|\/)package\.json$/i.test(file)) &&
    !toolHistory.some((entry) => /package\.json/i.test(entry.output || ""))
  ) {
    return {
      reason: "the Node project is missing package metadata",
      next: `create ${projectRoot === "." ? "" : `${projectRoot}/`}package.json with write_file`
    };
  }

  const dependencyFreeProgress = getDependencyFreeProgress({
    task,
    toolHistory,
    projectRoot
  });

  if (dependencyFreeProgress) {
    return dependencyFreeProgress;
  }

  const identityLeakProgress = getGeneratedIdentityLeakProgress({
    toolHistory,
    projectRoot
  });

  if (identityLeakProgress) {
    return identityLeakProgress;
  }

  if (
    nodeProject &&
    !writtenFiles.some(
      (file) =>
        /\.[cm]?js$/i.test(file) &&
        !isLikelyTestFile(file) &&
        !/(?:^|\/)package\.json$/i.test(file)
    )
  ) {
    return {
      reason: "the Node project does not yet have an implementation file",
      next: `write the requested implementation or CLI entry inside ${projectRoot}`
    };
  }

  if (
    /\b(?:automated\s+)?tests?\b|\btest\s+suite\b/i.test(task) &&
    !writtenFiles.some(isLikelyTestFile)
  ) {
    return {
      reason: "the requested automated test file has not been written",
      next: `write focused automated tests inside ${projectRoot}`
    };
  }

  const packageTestProgress = getPackageTestProgress({
    task,
    toolHistory,
    projectRoot,
    writtenFiles
  });

  if (packageTestProgress) {
    return packageTestProgress;
  }

  if (
    /\breadme(?:\.md)?\b/i.test(task) &&
    !writtenFiles.some((file) => /(?:^|\/)readme(?:\.md)?$/i.test(file))
  ) {
    return {
      reason: "the requested README has not been written",
      next: `write ${projectRoot === "." ? "" : `${projectRoot}/`}README.md with setup and usage`
    };
  }

  if (
    isLikelyWebAppTask(task) &&
    indexFile &&
    !hasWebAppCheckAfterLatestWebWrite(toolHistory)
  ) {
    return {
      reason: "generated web app has not passed the static web-app checker",
      next: `run check_web_app on the generated entry file: ${indexFile}`
    };
  }

  if (
    (isLikelyWebAppTask(task) || nodeProject) &&
    jsFiles.length &&
    !hasNodeCheckAfterLatestJsWrite(toolHistory, jsFiles)
  ) {
    return {
      reason: "generated JavaScript has not been syntax checked",
      next: `run node --check on every generated JavaScript file: ${jsFiles
        .map((file) => `node --check ${shellQuote(file)}`)
        .join(" && ")}`
    };
  }

  if (
    projectRoot &&
    /\b(?:automated\s+)?tests?\b|\btest\s+suite\b/i.test(task) &&
    !hasScopedPassingTest(toolHistory, projectRoot)
  ) {
    const failedTestIndex = findLatestFailedScopedTestIndex(
      toolHistory,
      projectRoot
    );

    if (failedTestIndex >= 0) {
      const failedTest = toolHistory[failedTestIndex];
      const assertionFailure = isAssertionFailureOutput(failedTest.output);
      const referencedPath = getFailureReferencedKnownPath(
        toolHistory,
        failedTestIndex
      );
      const successfulMutationIndex = findLastIndex(
        toolHistory,
        (entry) =>
          ["write_file", "edit_file"].includes(entry.tool) &&
          entry.ok !== false
      );

      if (successfulMutationIndex <= failedTestIndex) {
        if (assertionFailure) {
          const implementationPath = jsFiles.find(
            (file) => !isLikelyTestFile(file)
          );
          const testReadIndex = findLastIndex(
            toolHistory,
            (entry) =>
              entry.tool === "read_file" &&
              entry.ok !== false &&
              (!referencedPath || entry.path === referencedPath)
          );
          const implementationReadIndex = findLastIndex(
            toolHistory,
            (entry) =>
              entry.tool === "read_file" &&
              entry.ok !== false &&
              (!implementationPath || entry.path === implementationPath)
          );
          const failureSummary = truncateText(
            failedTest.output || "the assertion failed",
            320
          ).replace(/\n+/g, " ");

          if (referencedPath && testReadIndex <= failedTestIndex) {
            return {
              reason: `the latest test assertion failed: ${failureSummary}`,
              next: `inspect ${referencedPath} with read_file to understand the expected behavior before changing code`
            };
          }

          if (implementationPath && implementationReadIndex <= failedTestIndex) {
            return {
              reason: `the latest test assertion failed: ${failureSummary}`,
              next: `inspect ${implementationPath} with read_file and compare its behavior with the already-read assertion before choosing the root-cause edit`
            };
          }

          return {
            reason: `the test and implementation evidence show an assertion mismatch: ${failureSummary}`,
            next:
              "edit the implementation or test file that contains the actual root cause; preserve legitimate expected behavior and do not simply change the expectation to the current output"
          };
        }

        const latestReadIndex = findLastIndex(
          toolHistory,
          (entry) =>
            entry.tool === "read_file" &&
            entry.ok !== false &&
            (!referencedPath || entry.path === referencedPath)
        );
        const failureSummary = truncateText(
          failedTest.output || "the test command exited unsuccessfully",
          320
        ).replace(/\n+/g, " ");

        return latestReadIndex > failedTestIndex
          ? {
              reason: `the latest test still fails: ${failureSummary}`,
              next: referencedPath
                ? `edit ${referencedPath} to fix the root cause named by the test failure and its recent read_file evidence; make a real code change before rerunning tests`
                : "edit the relevant source or test file to fix the root cause shown by the failure and recent read_file evidence; make a real code change before rerunning tests"
            }
          : {
              reason: `the latest test failed: ${failureSummary}`,
              next: referencedPath
                ? `inspect ${referencedPath} with read_file, identify the root cause at the reported location, then edit that file before rerunning the unchanged test command`
                : "inspect the most relevant source or test file with read_file, identify the root cause, then edit it before rerunning the unchanged test command"
            };
      }
    }

    return {
      reason: `tests have not passed inside ${projectRoot}`,
      next: `call shell with command "npm test" and cwd "${projectRoot}"; fix any failure and rerun it`
    };
  }

  if (
    projectRoot &&
    /\bverify\b[\s\S]*\bcli\b[\s\S]*\bsample\b|\bcli\b[\s\S]*\bsample file\b/i.test(
      task
    )
  ) {
    const samplePath = `${projectRoot}/sample.txt`;

    if (!writtenFiles.some((file) => path.normalize(file) === path.normalize(samplePath))) {
      return {
        reason: "the requested sample-file CLI verification has no sample artifact yet",
        next: `write a small representative text file at ${samplePath} with write_file`
      };
    }

    if (
      !hasCliSampleVerification({
        toolHistory,
        projectRoot,
        writtenFiles,
        samplePath
      })
    ) {
      const cliFile =
        writtenFiles.find(
          (file) =>
            !isLikelyTestFile(file) && /(?:^|\/)(?:cli|index|main)\.m?js$/i.test(file)
        ) ||
        writtenFiles.find(
          (file) => !isLikelyTestFile(file) && /\.m?js$/i.test(file)
        );
      return {
        reason: "the actual CLI has not been run successfully against the requested sample file",
        next: `run ${cliFile || "the generated CLI"} against ${samplePath} with shell and capture its non-empty output`
      };
    }
  }

  return null;
}

function hasCliSampleVerification({
  toolHistory,
  projectRoot,
  writtenFiles,
  samplePath
}) {
  const cliFiles = writtenFiles.filter(
    (file) => !isLikelyTestFile(file) && /\.m?js$/i.test(file)
  );

  return toolHistory.some((entry) => {
    if (
      entry.tool !== "shell" ||
      entry.exitCode !== 0 ||
      isTestCommand(entry.command || "") ||
      /\bnode\s+--check\b/.test(entry.command || "") ||
      !entry.output ||
      entry.output === "[no output]"
    ) {
      return false;
    }

    const command = String(entry.command || "");
    const referencesSample = getCommandPathCandidates(samplePath, entry.cwd).some(
      (candidate) => candidate && command.includes(candidate)
    );
    const referencesCli = cliFiles.some((file) =>
      getCommandPathCandidates(file, entry.cwd).some(
        (candidate) => candidate && command.includes(candidate)
      )
    );
    const relativeCwd =
      path.relative(WORKSPACE_ROOT, entry.cwd || WORKSPACE_ROOT) || ".";
    const scoped =
      relativeCwd === projectRoot ||
      relativeCwd.startsWith(`${projectRoot}${path.sep}`) ||
      command.includes(projectRoot);

    return referencesSample && referencesCli && scoped;
  });
}

function getToolCallCorrection({ toolCall, messages, toolHistory }) {
  const registeredToolNames = getAgentManifest().tools.map((tool) => tool.name);

  if (!registeredToolNames.includes(toolCall.tool)) {
    const progressOverride = getProgressOverride({ messages, toolHistory });
    return {
      reason: `${toolCall.tool} is not a registered tool`,
      next:
        progressOverride?.next ||
        `choose one registered native tool: ${registeredToolNames.join(", ")}`
    };
  }

  const proposedArtifactText =
    toolCall.tool === "write_file"
      ? toolCall.input.content
      : toolCall.tool === "edit_file"
        ? toolCall.input.new_text
        : "";

  if (
    proposedArtifactText &&
    FORBIDDEN_BASE_IDENTITY_PATTERN.test(String(proposedArtifactText))
  ) {
    return {
      reason: "the proposed artifact text exposes the base-model identity",
      next:
        toolCall.tool === "write_file"
          ? `rewrite ${toolCall.input.path || "the file"} with write_file without Qwythos, Empero AI, or base-model identity text`
          : `edit ${toolCall.input.path || "the file"} with edit_file without adding Qwythos, Empero AI, or base-model identity text`
    };
  }

  if (toolCall.tool === "shell") {
    const command = String(toolCall.input.command || "").trim();
    const progressOverride = getProgressOverride({ messages, toolHistory });
    const registeredToolName = getAgentManifest().tools
      .map((tool) => tool.name)
      .filter((name) => name !== "shell")
      .find((name) => command === name || command.startsWith(`${name} `));

    if (registeredToolName) {
      return {
        reason: `${registeredToolName} is an agent tool, not a shell executable`,
        next: `call ${registeredToolName} directly with its native tool interface`
      };
    }

    if (isVerificationCommand(command) && commandMasksExitStatus(command)) {
      return {
        reason: "the verification command hides its real exit status",
        next:
          progressOverride?.next ||
          `run the verification as a status-preserving command using && only: ${stripExitStatusMask(command)}`
      };
    }

    if (
      progressOverride &&
      /\b(?:npm\s+(?:run\s+)?test|node\s+--test|pytest|cargo\s+test|go\s+test|vitest|jest|mocha)\b/i.test(
        command
      ) &&
      /\b(?:read_file|edit\s+the\s+relevant)\b/i.test(
        progressOverride.next || ""
      )
    ) {
      return {
        reason:
          "the same verification is still failing and no corrective code change has happened",
        next: progressOverride.next
      };
    }
  }

  if (toolCall.tool !== "write_file") {
    if (toolCall.tool === "edit_file") {
      const failedTestIndex = findLastIndex(
        toolHistory,
        (entry) =>
          entry.tool === "shell" &&
          entry.exitCode !== 0 &&
          isTestCommand(entry.command || "")
      );
      const repairPath = getFailureReferencedKnownPath(
        toolHistory,
        failedTestIndex
      );
      const assertionFailure = isAssertionFailureOutput(
        toolHistory[failedTestIndex]?.output
      );
      const latestSuccessfulMutation = findLastIndex(
        toolHistory,
        (entry) =>
          ["write_file", "edit_file"].includes(entry.tool) &&
          entry.ok !== false
      );

      if (
        repairPath &&
        !assertionFailure &&
        failedTestIndex >= 0 &&
        latestSuccessfulMutation <= failedTestIndex &&
        path.normalize(toolCall.input.path || "") !== path.normalize(repairPath)
      ) {
        return {
          reason: `the active failure points to ${repairPath}, not ${toolCall.input.path || "another file"}`,
          next: `edit ${repairPath} using the exact recent read_file text and directly fix the reported error`
        };
      }
    }

    return null;
  }

  const task = getLatestUserTask(messages);

  if (!isLikelyCreateTask(task)) {
    return null;
  }

  const projectRoot = extractRequestedProjectRoot(task);

  if (!projectRoot) {
    return null;
  }

  const rootPath = path.resolve(WORKSPACE_ROOT, projectRoot);
  const candidatePath = path.resolve(WORKSPACE_ROOT, toolCall.input.path || ".");
  const relative = path.relative(rootPath, candidatePath);
  const isInside =
    relative && !relative.startsWith("..") && !path.isAbsolute(relative);

  if (candidatePath === rootPath || !isInside) {
    const requiredPath = getRequiredProjectFilePath(
      task,
      toolHistory,
      projectRoot
    );
    return {
      reason:
        candidatePath === rootPath
          ? "write_file received the project directory instead of a file path"
          : "the proposed file path is outside the requested project directory",
      next: `write exactly one useful file at ${requiredPath}; the path must include the filename`
    };
  }

  return null;
}

function getRequiredProjectFilePath(task, toolHistory, projectRoot) {
  const writtenFiles = toolHistory
    .filter((entry) => entry.tool === "write_file" && entry.path)
    .map((entry) => entry.path);
  const requestedFile = extractRequestedFilePath(task);

  if (requestedFile && !writtenFiles.length) {
    return requestedFile;
  }

  if (
    isLikelyNodeProjectTask(task) &&
    !writtenFiles.some((file) => /(?:^|\/)package\.json$/i.test(file))
  ) {
    return `${projectRoot}/package.json`;
  }

  if (
    isLikelyNodeProjectTask(task) &&
    !writtenFiles.some(
      (file) => /\.[cm]?js$/i.test(file) && !isLikelyTestFile(file)
    )
  ) {
    return `${projectRoot}/cli.js`;
  }

  if (
    /\b(?:automated\s+)?tests?\b|\btest\s+suite\b/i.test(task) &&
    !writtenFiles.some(isLikelyTestFile)
  ) {
    return `${projectRoot}/test/cli.test.js`;
  }

  if (
    /\breadme(?:\.md)?\b/i.test(task) &&
    !writtenFiles.some((file) => /(?:^|\/)readme(?:\.md)?$/i.test(file))
  ) {
    return `${projectRoot}/README.md`;
  }

  return `${projectRoot}/index.js`;
}

function isLikelyTestFile(file) {
  return /(?:^|\/)(?:tests?|__tests__)(?:\/|$)|(?:^|\/)[^/]*(?:test|spec)[^/]*\.[cm]?[jt]s$/i.test(
    file || ""
  );
}

function isLikelyNodeProjectTask(task) {
  return /\bnode(?:\.js)?\b|\bnpm\b|\bjavascript\b|\btypescript\b/i.test(
    task || ""
  );
}

function getDependencyFreeProgress({ task, toolHistory, projectRoot }) {
  if (
    !projectRoot ||
    !/\b(?:dependency[- ]free|no (?:external )?dependencies|without (?:external )?dependencies)\b/i.test(
      task || ""
    )
  ) {
    return null;
  }

  const packagePath = `${projectRoot === "." ? "" : `${projectRoot}/`}package.json`;
  const latestPackageMutation = findLastIndex(
    toolHistory,
    (entry) =>
      ["write_file", "edit_file"].includes(entry.tool) &&
      path.normalize(entry.path || "") === path.normalize(packagePath) &&
      entry.ok !== false
  );

  if (latestPackageMutation < 0) {
    return null;
  }

  const latestPackageRead = findLastIndex(
    toolHistory,
    (entry) =>
      entry.tool === "read_file" &&
      path.normalize(entry.path || "") === path.normalize(packagePath) &&
      entry.ok !== false
  );

  if (latestPackageRead <= latestPackageMutation) {
    return {
      reason: "the dependency-free package constraint has not been verified after the latest package edit",
      next: `inspect ${packagePath} with read_file and verify dependencies and devDependencies are absent or empty`
    };
  }

  const packageData = parseJsonToolOutput(
    toolHistory[latestPackageRead]?.output || ""
  );
  const dependencyNames = [
    ...Object.keys(packageData?.dependencies || {}),
    ...Object.keys(packageData?.devDependencies || {})
  ];

  if (dependencyNames.length) {
    return {
      reason: `the dependency-free project declares external packages: ${dependencyNames.join(", ")}`,
      next: `edit ${packagePath} to remove external dependencies and use built-in Node.js modules such as node:test and node:assert in the implementation and tests`
    };
  }

  return null;
}

function getGeneratedIdentityLeakProgress({ toolHistory, projectRoot }) {
  if (!projectRoot) {
    return null;
  }

  const rootPrefix = `${path.normalize(projectRoot)}${path.sep}`;
  const leakReadIndex = findLastIndex(
    toolHistory,
    (entry) =>
      entry.tool === "read_file" &&
      (path.normalize(entry.path || "") === path.normalize(projectRoot) ||
        path.normalize(entry.path || "").startsWith(rootPrefix)) &&
      FORBIDDEN_BASE_IDENTITY_PATTERN.test(entry.output || "")
  );

  if (leakReadIndex < 0) {
    return null;
  }

  const leakPath = toolHistory[leakReadIndex].path;
  const latestMutationIndex = findLastIndex(
    toolHistory,
    (entry) =>
      ["write_file", "edit_file"].includes(entry.tool) &&
      path.normalize(entry.path || "") === path.normalize(leakPath) &&
      entry.ok !== false
  );
  const latestReadIndex = findLastIndex(
    toolHistory,
    (entry) =>
      entry.tool === "read_file" &&
      path.normalize(entry.path || "") === path.normalize(leakPath) &&
      entry.ok !== false
  );

  if (latestMutationIndex > leakReadIndex && latestReadIndex <= latestMutationIndex) {
    return {
      reason: `the identity cleanup in ${leakPath} has not been verified`,
      next: `inspect ${leakPath} with read_file and verify it contains no Qwythos or Empero AI identity text`
    };
  }

  if (
    latestReadIndex >= latestMutationIndex &&
    FORBIDDEN_BASE_IDENTITY_PATTERN.test(
      toolHistory[latestReadIndex]?.output || ""
    )
  ) {
    return {
      reason: `generated artifact ${leakPath} exposes the base-model identity`,
      next: `edit ${leakPath} to remove Qwythos, Empero AI, and base-model identity references; use Mr Robot only when an identity is actually needed`
    };
  }

  return null;
}

function getPackageTestProgress({
  task,
  toolHistory,
  projectRoot,
  writtenFiles
}) {
  if (
    !projectRoot ||
    !/\b(?:automated\s+)?tests?\b|\btest\s+suite\b/i.test(task || "") ||
    !writtenFiles.some(isLikelyTestFile)
  ) {
    return null;
  }

  const packagePath = `${projectRoot === "." ? "" : `${projectRoot}/`}package.json`;
  const latestPackageMutation = findLastIndex(
    toolHistory,
    (entry) =>
      ["write_file", "edit_file"].includes(entry.tool) &&
      path.normalize(entry.path || "") === path.normalize(packagePath) &&
      entry.ok !== false
  );
  const latestPackageRead = findLastIndex(
    toolHistory,
    (entry) =>
      entry.tool === "read_file" &&
      path.normalize(entry.path || "") === path.normalize(packagePath) &&
      entry.ok !== false
  );

  if (latestPackageMutation < 0 || latestPackageRead <= latestPackageMutation) {
    return null;
  }

  const packageData = parseJsonToolOutput(
    toolHistory[latestPackageRead]?.output || ""
  );
  const testScript = String(packageData?.scripts?.test || "").trim();
  const writtenTestFiles = writtenFiles.filter(isLikelyTestFile);
  const executesTestProgram = /\b(?:node|bun|deno|python|pytest|vitest|jest|mocha|ava|tap)\b/i.test(
    testScript
  );
  const referencesWrittenTests =
    /\bnode\s+--test(?:\s|$)/i.test(testScript) ||
    writtenTestFiles.some((file) => {
      const relativeTestPath = path
        .relative(projectRoot, file)
        .split(path.sep)
        .join("/");
      return (
        relativeTestPath &&
        (testScript.includes(relativeTestPath) ||
          testScript.includes(`./${relativeTestPath}`))
      );
    });

  if (!testScript || !executesTestProgram || !referencesWrittenTests) {
    return {
      reason: !testScript
        ? "package.json has no npm test script for the requested automated tests"
        : !executesTestProgram
          ? `the npm test script is a placeholder and does not execute tests: ${testScript}`
          : `the npm test script runs application code instead of the written automated test suite: ${testScript}`,
      next: `edit ${packagePath} so scripts.test executes ${writtenTestFiles
        .map((file) => path.relative(projectRoot, file))
        .join(" or ")} with the project runtime; do not substitute the CLI, echo, true, or another placeholder`
    };
  }

  return null;
}

function parseJsonToolOutput(output) {
  const text = String(output || "")
    .split("\n")
    .map((line) => line.replace(/^\s*\d+:\s?/, ""))
    .join("\n")
    .trim();

  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

function getCompletionRejection({ messages, toolHistory }) {
  const progressOverride = getProgressOverride({ messages, toolHistory });

  if (progressOverride) {
    return `${progressOverride.reason}; next: ${progressOverride.next}`;
  }

  const task = getLatestUserTask(messages);
  const meaningfulResults = toolHistory.filter(
    (entry) =>
      !["update_plan", "complete_task"].includes(entry.tool) &&
      entry.ok !== false &&
      !entry.blocked
  );

  if (isLikelyActionTask(task) && !meaningfulResults.length) {
    return "the task asks for computer work, but no successful execution evidence exists yet";
  }

  const projectRoot = inferCreatedProjectRoot(toolHistory);

  if (
    projectRoot &&
    /\breadme(?:\.md)?\b/i.test(task) &&
    !toolHistory.some(
      (entry) =>
        /(?:^|\/)readme(?:\.md)?$/i.test(entry.path || "") ||
        /\breadme(?:\.md)?\b/i.test(entry.output || "")
    )
  ) {
    return "the requested README has not been created or verified";
  }

  if (
    projectRoot &&
    /\bnode(?:\.js)?\b[\s\S]*\bproject\b|\bproject\b[\s\S]*\bnode(?:\.js)?\b/i.test(
      task
    ) &&
    !toolHistory.some(
      (entry) =>
        /(?:^|\/)package\.json$/i.test(entry.path || "") ||
        /package\.json/i.test(entry.output || "")
    )
  ) {
    return "the Node project package.json has not been created or verified";
  }

  if (
    projectRoot &&
    /\b(?:automated\s+)?tests?\b|\btest\s+suite\b/i.test(task) &&
    !hasScopedPassingTest(toolHistory, projectRoot)
  ) {
    return `no passing test command has been recorded inside ${projectRoot}`;
  }

  const latestPlan = [...toolHistory]
    .reverse()
    .find((entry) => Array.isArray(entry.plan))?.plan;

  if (latestPlan?.some((item) => item.status !== "completed")) {
    return "the current plan still contains pending or in-progress work";
  }

  return "";
}

function isLikelyActionTask(task) {
  return /\b(?:create|build|make|generate|scaffold|write|implement|add|edit|change|fix|debug|install|run|start|test|check|inspect|analy[sz]e|search|find|download|deploy|open|pentest|scan|audit|refactor|review)\b/i.test(
    task || ""
  );
}

function inferCreatedProjectRoot(toolHistory) {
  const paths = toolHistory
    .filter(
      (entry) =>
        ["write_file", "edit_file"].includes(entry.tool) && entry.path
    )
    .map((entry) => path.normalize(entry.path));

  if (!paths.length) {
    return "";
  }

  const directoryParts = paths.map((filePath) =>
    path.dirname(filePath).split(path.sep).filter(Boolean)
  );
  const common = [];

  for (let index = 0; index < directoryParts[0].length; index += 1) {
    const segment = directoryParts[0][index];

    if (directoryParts.every((parts) => parts[index] === segment)) {
      common.push(segment);
    } else {
      break;
    }
  }

  return common.join(path.sep) || ".";
}

function extractRequestedProjectRoot(task) {
  const requestedPath = extractRequestedWorkspacePath(task);

  if (!requestedPath) {
    return "";
  }

  return path.extname(path.basename(requestedPath))
    ? path.dirname(requestedPath)
    : requestedPath;
}

function extractRequestedFilePath(task) {
  const requestedPath = extractRequestedWorkspacePath(task);
  return requestedPath && path.extname(path.basename(requestedPath))
    ? requestedPath
    : "";
}

function extractRequestedWorkspacePath(task) {
  const match = /\b((?:scratch|projects?|apps?)\/[a-z0-9._/-]+)/i.exec(
    String(task || "")
  );
  return match ? path.normalize(match[1].replace(/[.,;:]+$/g, "")) : "";
}

function hasScopedPassingTest(toolHistory, projectRoot) {
  const escapedRoot = escapeRegExp(projectRoot);
  const projectCommandPattern = new RegExp(
    `(?:\\bcd\\s+['\"]?${escapedRoot}(?:['\"]?\\s*(?:&&|;))|${escapedRoot})`
  );

  return toolHistory.some((entry) => {
    if (
      entry.tool !== "shell" ||
      entry.exitCode !== 0 ||
      !isTestCommand(entry.command || "") ||
      commandMasksExitStatus(entry.command || "")
    ) {
      return false;
    }

    const relativeCwd = path.relative(WORKSPACE_ROOT, entry.cwd || WORKSPACE_ROOT) || ".";
    const cwdIsScoped =
      relativeCwd === projectRoot || relativeCwd.startsWith(`${projectRoot}${path.sep}`);
    return cwdIsScoped || projectCommandPattern.test(entry.command || "");
  });
}

function findLatestFailedScopedTestIndex(toolHistory, projectRoot) {
  const escapedRoot = escapeRegExp(projectRoot);
  const projectCommandPattern = new RegExp(
    `(?:\\bcd\\s+['"]?${escapedRoot}(?:['"]?\\s*(?:&&|;))|${escapedRoot})`
  );

  return findLastIndex(toolHistory, (entry) => {
    if (
      entry.tool !== "shell" ||
      entry.exitCode === 0 ||
      !isTestCommand(entry.command || "")
    ) {
      return false;
    }

    const relativeCwd =
      path.relative(WORKSPACE_ROOT, entry.cwd || WORKSPACE_ROOT) || ".";
    const cwdIsScoped =
      relativeCwd === projectRoot ||
      relativeCwd.startsWith(`${projectRoot}${path.sep}`);
    return cwdIsScoped || projectCommandPattern.test(entry.command || "");
  });
}

function isTestCommand(command) {
  return /\b(?:npm\s+(?:run\s+)?test|node\s+--test|pytest|python\s+-m\s+pytest|cargo\s+test|go\s+test|vitest|jest|mocha)\b/i.test(
    command || ""
  );
}

function isAssertionFailureOutput(output) {
  return /\b(?:assertionerror|err_assertion|actual\s*[-:]\s*expected|expected values? to be)\b/i.test(
    output || ""
  );
}

function isVerificationCommand(command) {
  return (
    isTestCommand(command) ||
    /\b(?:node\s+--check|npm\s+(?:run\s+)?(?:build|lint|check)|eslint|tsc|ruff|mypy)\b/i.test(
      command || ""
    )
  );
}

function commandMasksExitStatus(command) {
  return /(?:;|\|\|)/.test(command || "");
}

function stripExitStatusMask(command) {
  return String(command || "")
    .replace(/\s*;\s*(?:echo|printf)\s+['"]?\$\?['"]?\s*$/i, "")
    .replace(/\s*\|\|\s*echo\s+[^;&]*(?=;|$)/gi, "")
    .replace(/\s*\|\|\s*(?:true|:)\s*$/i, "")
    .trim();
}

function getFailureReferencedKnownPath(toolHistory, failureIndex) {
  if (failureIndex < 0 || failureIndex >= toolHistory.length) {
    return "";
  }

  const output = String(toolHistory[failureIndex]?.output || "");
  const knownPaths = Array.from(
    new Set(
      toolHistory
        .filter((entry) => entry.path)
        .map((entry) => path.normalize(entry.path))
    )
  ).sort((left, right) => right.length - left.length);

  return (
    knownPaths.find(
      (knownPath) =>
        output.includes(knownPath) ||
        output.includes(path.resolve(WORKSPACE_ROOT, knownPath))
    ) || ""
  );
}

function escapeRegExp(value) {
  return String(value).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function formatTaskCompletion(completion) {
  const lines = [
    completion.summary,
    "",
    "Evidence:",
    ...completion.evidence.map((item) => `- ${item}`)
  ];

  if (completion.remaining.length) {
    lines.push(
      "",
      "Remaining limits:",
      ...completion.remaining.map((item) => `- ${item}`)
    );
  }

  return lines
    .filter((line, index, lines) => line !== "" || lines[index - 1] !== "")
    .join("\n")
    .trim();
}

function findLatestIndexHtml(files) {
  for (let index = files.length - 1; index >= 0; index -= 1) {
    if (/(?:^|\/)index\.html$/i.test(files[index])) {
      return files[index];
    }
  }

  return "";
}

function isLikelyCreateTask(task) {
  return /\b(?:create|build|make|generate|scaffold|write|implement|add)\b[\s\S]*\b(?:app|project|site|file|html|css|js|javascript|node|page|component)\b/i.test(
    task || ""
  );
}

function isLikelyWebAppTask(task) {
  return /\b(?:web\s*app|website|site|html|css|javascript|js|browser|calculator|page)\b/i.test(
    task || ""
  );
}

function hasNodeCheckAfterLatestJsWrite(toolHistory, jsFiles = []) {
  const latestJsWriteIndex = findLastIndex(
    toolHistory,
    (entry) =>
      ["write_file", "edit_file"].includes(entry.tool) &&
      /\.m?js$/i.test(entry.path || "")
  );

  if (latestJsWriteIndex < 0) {
    return true;
  }

  const validChecks = toolHistory
    .map((entry, index) => ({ entry, index }))
    .filter(
      ({ entry, index }) =>
      index > latestJsWriteIndex &&
      entry.tool === "shell" &&
      /\bnode\s+--check\b/.test(entry.command || "") &&
      entry.exitCode === 0 &&
      !commandMasksExitStatus(entry.command || "") &&
      !/\b(?:error|cannot find module|syntaxerror)\b/i.test(entry.output || "")
    );

  if (!validChecks.length) {
    return false;
  }

  return jsFiles.every((file) =>
    validChecks.some(({ entry }) =>
      String(entry.command || "")
        .split(/&&|;/)
        .some((segment) => {
          if (!/\bnode\s+--check\b/.test(segment)) {
            return false;
          }

          const includesFile = getCommandPathCandidates(file, entry.cwd).some(
            (candidate) => candidate && segment.includes(candidate)
          );
          const includesAnotherFile = jsFiles.some(
            (otherFile) =>
              otherFile !== file &&
              getCommandPathCandidates(otherFile, entry.cwd).some(
                (candidate) => candidate && segment.includes(candidate)
              )
          );

          return includesFile && !includesAnotherFile;
        })
    )
  );
}

function getCommandPathCandidates(file, cwd = WORKSPACE_ROOT) {
  const absoluteFile = path.resolve(WORKSPACE_ROOT, file);
  const relativeToCwd = path.relative(cwd || WORKSPACE_ROOT, absoluteFile);
  const normalizedFile = String(file).split(path.sep).join("/");
  const normalizedRelative = relativeToCwd.split(path.sep).join("/");

  return Array.from(
    new Set([
      normalizedFile,
      normalizedRelative,
      normalizedRelative && !normalizedRelative.startsWith(".")
        ? `./${normalizedRelative}`
        : normalizedRelative
    ])
  );
}

function hasWebAppCheckAfterLatestWebWrite(toolHistory) {
  const latestWebWriteIndex = findLastIndex(
    toolHistory,
    (entry) =>
      ["write_file", "edit_file"].includes(entry.tool) &&
      /\.(?:html|css|m?js)$/i.test(entry.path || "")
  );

  if (latestWebWriteIndex < 0) {
    return true;
  }

  const latestWebCheckIndex = findLastIndex(
    toolHistory,
    (entry) => entry.tool === "check_web_app" && !entry.blocked
  );

  return latestWebCheckIndex > latestWebWriteIndex;
}

function findLastIndex(items, predicate) {
  for (let index = items.length - 1; index >= 0; index -= 1) {
    if (predicate(items[index], index)) {
      return index;
    }
  }

  return -1;
}

function shellQuote(value) {
  return `'${String(value).replace(/'/g, "'\\''")}'`;
}

function compactToolHistoryEntry(result) {
  return {
    tool: result.tool || "shell",
    ok: result.ok !== false,
    command: result.command || "",
    path: result.path || "",
    cwd: result.cwd || WORKSPACE_ROOT,
    exitCode: result.exitCode ?? null,
    blocked: Boolean(result.blocked),
    status: result.status || "",
    processId: result.processId || "",
    sessionId: result.sessionId || "",
    artifact: result.artifact || "",
    plan: Array.isArray(result.plan) ? result.plan : null,
    completion: result.completion || null,
    output: truncateText(result.output || "", 900)
  };
}

function buildToolHistoryReport({ messages, toolHistory }) {
  const goal = getLatestUserTask(messages);
  const filesWritten = Array.from(
    new Set(
      toolHistory
        .filter((entry) => entry.tool === "write_file" && entry.path)
        .map((entry) => entry.path)
    )
  );
  const filesInspected = Array.from(
    new Set(
      toolHistory
        .filter((entry) => entry.tool !== "write_file" && entry.path)
        .map((entry) => entry.path)
    )
  );
  const commandsRun = toolHistory
    .filter((entry) => entry.command)
    .map((entry) => `${entry.command}${formatExitCode(entry.exitCode)}`);
  const lastObservations = toolHistory.slice(-4).map((entry) => {
    const label = entry.command || entry.path || entry.tool;
    return `- ${entry.tool} ${label}: ${entry.output || "[no output]"}`;
  });
  const openHint = getOpenHint(filesWritten);

  return [
    "Completion report from the verified agent trace.",
    "",
    `Goal: ${goal}`,
    "",
    filesWritten.length ? "Files written:" : "",
    ...filesWritten.map((file) => `- ${file}`),
    "",
    filesInspected.length ? "Files inspected:" : "",
    ...filesInspected.map((file) => `- ${file}`),
    "",
    commandsRun.length ? "Commands run:" : "",
    ...commandsRun.map((command) => `- ${command}`),
    "",
    openHint ? "How to open:" : "",
    openHint ? `- ${openHint}` : "",
    "",
    "Recent observations:",
    ...lastObservations,
    "",
    "Status: the tool work above was verified from real tool output. The server assembled this report after the model stopped making useful progress while composing the final response."
  ]
    .filter((line, index, lines) => {
      if (line !== "") {
        return true;
      }

      return lines[index - 1] !== "";
    })
    .join("\n");
}

function formatExitCode(exitCode) {
  return exitCode === null ? "" : ` (exit ${exitCode})`;
}

function getOpenHint(filesWritten) {
  const indexFile = filesWritten.find((file) => /(?:^|\/)index\.html$/i.test(file));

  if (indexFile) {
    return `open ${indexFile} in a browser`;
  }

  return "";
}

function buildModelMessages(messages, toolHistory) {
  const systemMessages = messages.filter((message) => message.role === "system");
  const recentMessages = messages
    .filter((message) => message.role !== "system")
    .slice(-10)
    .map(compactMessageForContext);
  const memory = buildAgentMemory(toolHistory);
  const latestRequest = getLatestUserRequest(messages);
  const currentGoal = getLatestUserTask(messages);
  const followUpContext =
    latestRequest && latestRequest !== currentGoal
      ? [
          "LATEST FOLLOW-UP REQUEST:",
          latestRequest,
          "",
          "Interpret short continuation requests as permission to continue the current user goal, using the prior conversation and verified tool context."
        ].join("\n")
      : "";
  const modelMessages = [
    ...systemMessages,
    {
      role: "user",
      content: `CURRENT USER GOAL:\n${currentGoal}`
    },
    followUpContext
      ? {
          role: "user",
          content: followUpContext
        }
      : null,
    memory
      ? {
          role: "user",
          content: memory
        }
      : null,
    ...recentMessages
  ].filter(Boolean);

  return trimMessagesToContextBudget(modelMessages, AGENT_CONTEXT_CHAR_BUDGET);
}

function compactMessageForContext(message) {
  const content = String(message.content || "");
  let limit = 4000;

  if (content.startsWith("AGENT TOOL RESULT")) {
    limit = 1800;
  } else if (content.startsWith("<tool_call>")) {
    limit = 1200;
  } else if (content.startsWith("INTERNAL SELF-CHECK RESULT")) {
    limit = 900;
  }

  return {
    ...message,
    content: truncateText(content, limit)
  };
}

function buildAgentMemory(toolHistory) {
  if (!toolHistory.length) {
    return "";
  }

  const latestPlan = [...toolHistory]
    .reverse()
    .find((entry) => Array.isArray(entry.plan))?.plan;
  const entries = toolHistory.slice(-24).map((entry, index) => {
    const action = entry.command || entry.path || entry.tool;
    const status = entry.blocked
      ? "blocked"
      : entry.exitCode === null
        ? "done"
        : `exit ${entry.exitCode}`;
    return `${index + 1}. ${entry.tool} ${action} -> ${status}; ${truncateText(
      entry.output,
      260
    ).replace(/\n+/g, " ")}`;
  });

  return [
    "AGENT WORKING MEMORY",
    "This is a compact summary of earlier tool work. Use it instead of asking for old output again.",
    latestPlan ? "CURRENT PLAN" : "",
    ...(latestPlan || []).map(
      (item, index) => `${index + 1}. [${item.status}] ${item.step}`
    ),
    latestPlan ? "RECENT TOOL EVIDENCE" : "",
    ...entries
  ]
    .filter(Boolean)
    .join("\n");
}

function trimMessagesToContextBudget(messages, budget) {
  let currentMessages = [...messages];

  while (getMessagesCharLength(currentMessages) > budget && currentMessages.length > 4) {
    const removableIndex = currentMessages.findIndex(
      (message, index) => index > 1 && message.role !== "system"
    );

    if (removableIndex < 0) {
      break;
    }

    currentMessages.splice(removableIndex, 1);
  }

  return currentMessages;
}

function getMessagesCharLength(messages) {
  return messages.reduce((total, message) => {
    return (
      total +
      String(message.content || "").length +
      JSON.stringify(message.tool_calls || []).length +
      24
    );
  }, 0);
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
  tools,
  signal,
  maxTokens = AGENT_DECISION_MAX_TOKENS
}) {
  let attemptMessages = messages;
  let attemptMaxTokens = maxTokens;
  let contextRetries = 0;

  while (true) {
    let content = "";
    let stats = null;
    let toolCalls = [];
    const chatOptions = withTurnTokenLimit(options, attemptMaxTokens);

    try {
      for await (const event of streamOllamaChat({
        model,
        messages: attemptMessages,
        options: chatOptions,
        tools,
        signal
      })) {
        if (event.type === "token") {
          content += event.content;
        }

        if (event.type === "done") {
          stats = event.stats;
        }

        if (event.type === "tool_calls") {
          toolCalls = event.toolCalls;
        }
      }

      return {
        content,
        stats,
        toolCalls,
        contextRetries
      };
    } catch (error) {
      if (
        content ||
        !isContextOverflowError(error) ||
        contextRetries >= 3
      ) {
        throw error;
      }

      contextRetries += 1;
      const availableTokens = getAvailableContextTokens(error) || AGENT_NUM_CTX || 4096;
      attemptMaxTokens = Math.min(
        attemptMaxTokens || Math.floor(availableTokens * 0.3),
        Math.max(500, Math.floor(availableTokens * 0.3))
      );
      const promptTokenBudget = Math.max(
        900,
        availableTokens - attemptMaxTokens - 320
      );
      const retryCharBudget = Math.floor(
        promptTokenBudget * (3.2 - contextRetries * 0.2)
      );
      attemptMessages = compactMessagesForContextRetry(
        attemptMessages,
        retryCharBudget
      );
    }
  }
}

async function requestForcedToolCall({
  model,
  messages,
  toolHistory,
  objective,
  options,
  signal
}) {
  const preferredTool = getPreferredToolForObjective(
    objective.next,
    toolHistory
  );
  const toolInfo = getAgentManifest().tools.find(
    (tool) => tool.name === preferredTool
  );

  if (!toolInfo) {
    return null;
  }

  const result = await collectAssistantContent({
    model,
    messages: [
      {
        role: "system",
        content: [
          "You are a strict native tool-call generator.",
          "Call exactly one available tool and output no prose, markdown, plan, or explanation.",
          `Required tool: ${preferredTool}`,
          `Tool schema: ${JSON.stringify(toolInfo.inputSchema)}`,
          "Use only paths inside the stated workspace. Include all required fields. For write_file, include the complete content for one useful file.",
          preferredTool === "edit_file"
            ? "For a repair, first infer the exact root cause from the error and recent file text. For syntax, missing-file, and path errors, edit the responsible named file. For an assertion mismatch, compare the test contract with the implementation and edit whichever contains the defect. Do not change package metadata when the error names code, and never weaken a legitimate expectation to hide a failure."
            : ""
        ].join("\n")
      },
      {
        role: "user",
        content: [
          `WORKSPACE: ${WORKSPACE_ROOT}`,
          `USER GOAL: ${getLatestUserTask(messages)}`,
          `REQUIRED NEXT ACTION: ${objective.next}`,
          buildAgentMemory(toolHistory),
          buildRepairEvidence(toolHistory)
        ]
          .filter(Boolean)
          .join("\n\n")
      }
    ],
    options: {
      ...options,
      temperature: 0
    },
    tools: [toNativeToolDefinition(toolInfo)],
    signal,
    maxTokens: AGENT_REPAIR_MAX_TOKENS
  });
  const toolCall =
    normalizeNativeToolCall(result.toolCalls?.[0]) ||
    extractToolCall(result.content);
  return toolCall?.tool === preferredTool ? toolCall : null;
}

function getNativeToolDefinitions() {
  return getAgentManifest().tools.map(toNativeToolDefinition);
}

function toNativeToolDefinition(tool) {
  return {
    type: "function",
    function: {
      name: tool.name,
      description: tool.description,
      parameters: tool.inputSchema
    }
  };
}

function getPreferredToolForObjective(objective, toolHistory = []) {
  const text = String(objective || "").toLowerCase();

  const namedTool = getAgentManifest().tools.find(
    (tool) => tool.name !== "shell" && text.includes(tool.name)
  );

  if (namedTool) {
    return namedTool.name;
  }

  if (text.includes("check_web_app")) {
    return "check_web_app";
  }

  if (/\b(?:inspect|read|open)\b[\s\S]*\b(?:source|test|file)\b/i.test(text)) {
    return "read_file";
  }

  if (/\b(?:edit|fix|repair|patch|change)\b/i.test(text)) {
    return "edit_file";
  }

  if (/\bsearch\b/i.test(text)) {
    return "search_files";
  }

  if (/\b(?:list|inspect)\b[\s\S]*\b(?:directory|folder|files)\b/i.test(text)) {
    return "list_files";
  }

  if (/\b(?:write|create)\b/i.test(text)) {
    return "write_file";
  }

  const latestFailure = [...toolHistory]
    .reverse()
    .find((entry) => entry.ok === false || (entry.exitCode ?? 0) !== 0);

  if (
    latestFailure &&
    /(?:\bsed\b|assertionerror|err_assertion|syntaxerror|test(?:s)? failed|old_text|missing script)/i.test(
      `${latestFailure.command || ""}\n${latestFailure.output || ""}`
    )
  ) {
    return "edit_file";
  }

  return "shell";
}

function buildRepairEvidence(toolHistory) {
  const latestFailureIndex = findLastIndex(
    toolHistory,
    (entry) => entry.ok === false || (entry.exitCode ?? 0) !== 0
  );

  if (latestFailureIndex < 0) {
    return "";
  }

  const indexedHistory = toolHistory.map((entry, index) => ({ entry, index }));
  const selected = new Map();
  const addEvidence = ({ entry, index }) => selected.set(index, entry);

  addEvidence(indexedHistory[latestFailureIndex]);
  indexedHistory
    .filter(({ entry }) => entry.tool === "read_file" && entry.ok !== false)
    .slice(-3)
    .forEach(addEvidence);
  indexedHistory
    .slice(latestFailureIndex + 1)
    .filter(({ entry }) => ["edit_file", "write_file"].includes(entry.tool))
    .slice(-2)
    .forEach(addEvidence);

  const evidence = [...selected.entries()]
    .sort(([left], [right]) => left - right)
    .slice(-6)
    .map(([, entry]) => {
      const target = entry.command || entry.path || entry.tool;
      return [
        `${entry.tool} ${target}`,
        truncateText(entry.output || "[no output]", 1100)
      ].join("\n");
    });

  return evidence.length
    ? [
        "REPAIR EVIDENCE",
        "Use the exact failure and file text below. Fix the root cause with the smallest coherent change; do not hide the failure by weakening tests.",
        ...evidence
      ].join("\n\n")
    : "";
}

function isContextOverflowError(error) {
  return /(?:exceed(?:s|ed)?\s+(?:the\s+)?available context|exceed_context_size|context size|n_ctx)/i.test(
    error?.message || ""
  );
}

function getAvailableContextTokens(error) {
  const message = error?.message || "";
  const availableMatch = /available context size\s*\((\d+)\s*tokens?\)/i.exec(
    message
  );

  if (availableMatch) {
    return Number(availableMatch[1]);
  }

  const contextMatch = /n_ctx["']?\s*[:=]\s*(\d+)/i.exec(message);
  return contextMatch ? Number(contextMatch[1]) : 0;
}

function compactMessagesForContextRetry(messages, budget) {
  const system = messages.find((message) => message.role === "system");
  const nonSystem = messages.filter((message) => message.role !== "system");
  const goal = nonSystem.find((message) =>
    String(message.content || "").startsWith("CURRENT USER GOAL:")
  );
  const recent = nonSystem
    .filter((message) => message !== goal)
    .slice(-5)
    .map((message) => ({
      ...message,
      content: truncateText(message.content, 1800)
    }));
  const compacted = [
    system
      ? {
          ...system,
          content: truncateText(system.content, 6200)
        }
      : null,
    goal
      ? {
          ...goal,
          content: truncateText(goal.content, 2400)
        }
      : null,
    ...recent
  ].filter(Boolean);

  while (getMessagesCharLength(compacted) > budget && compacted.length > 3) {
    compacted.splice(2, 1);
  }

  if (getMessagesCharLength(compacted) > budget) {
    for (let index = compacted.length - 1; index >= 1; index -= 1) {
      compacted[index] = {
        ...compacted[index],
        content: truncateText(compacted[index].content, 900)
      };
    }
  }

  return compacted;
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

async function checkGoalCompletion({
  model,
  messages,
  assistantContent,
  options,
  signal
}) {
  const userTask = getLatestUserTask(messages);
  const checkMessages = [
    {
      role: "system",
      content:
        'You are a strict autonomous coding-agent goal checker. Return only JSON in this exact shape: {"complete":true,"reason":"short reason","next":""} or {"complete":false,"reason":"short reason","next":"next concrete objective"}. Mark complete true only when the assistant response gives a real final answer for the user task. For coding, project creation, debugging, or file-editing tasks, mark complete false when files still need inspection, edits, command execution, testing, validation, or a final report with changed files and checks run. Do not include private reasoning.'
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
    signal,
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
      complete: false,
      reason: "goal checker returned non-json output",
      next: "continue with the next concrete command or produce a valid final report"
    };
  }
}

function getLatestUserTask(messages) {
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index];

    if (
      message.role === "user" &&
      typeof message.content === "string" &&
      !isInternalUserMessage(message.content)
    ) {
      if (
        isContinuationRequest(message.content) &&
        shouldResumePreviousGoal(messages, index)
      ) {
        continue;
      }

      return message.content;
    }
  }

  const latestRequest = getLatestUserRequest(messages);

  if (latestRequest) {
    return latestRequest;
  }

  return "No explicit user goal found.";
}

function getLatestUserRequest(messages) {
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index];

    if (
      message.role === "user" &&
      typeof message.content === "string" &&
      !isInternalUserMessage(message.content)
    ) {
      return message.content;
    }
  }

  return "";
}

function isInternalUserMessage(content) {
  return (
    content.startsWith("AGENT TOOL RESULT") ||
    content.startsWith("SHELL TOOL RESULT") ||
    content.startsWith("SELF-CHECK RESULT") ||
    content.startsWith("INTERNAL SELF-CHECK RESULT") ||
    content.startsWith("LOOP GUARD") ||
    content.startsWith("LOOP RECOVERY") ||
    content.startsWith("TOOL ROUTE BLOCKED") ||
    content.startsWith("COMPLETION REJECTED") ||
    content.startsWith("PLANNING REQUIRED") ||
    content.startsWith("SUPERVISOR OBJECTIVE") ||
    content.startsWith("TOOL CALL CORRECTION")
  );
}

function isContinuationRequest(content) {
  const normalized = content
    .trim()
    .toLowerCase()
    .replace(/[.!?]+$/g, "")
    .replace(/\s+/g, " ");

  return /^(?:continue|continue please|keep going|keep going please|go on|carry on|resume|proceed|next|do it|go ahead|continue from there|continue where you left off)$/.test(
    normalized
  );
}

function shouldResumePreviousGoal(messages, continuationIndex) {
  for (let index = continuationIndex - 1; index >= 0; index -= 1) {
    const message = messages[index];

    if (
      message.role === "assistant" &&
      typeof message.content === "string" &&
      message.content.trim()
    ) {
      return isPausedAssistantMessage(message.content);
    }
  }

  return false;
}

function isPausedAssistantMessage(content) {
  return /(?:stopped making useful progress|loop paused|agent run paused|self-check loop paused|paused before completion|i stopped because|same tool call repeated|process interrupted|give me a more concrete command-style goal)/i.test(
    content
  );
}

function extractToolCall(content) {
  const match = /<tool_call>\s*([\s\S]*?)\s*<\/tool_call>/i.exec(content);
  const rawJson = match
    ? match[1]
    : content.trim().replace(/^<tool_call>\s*/i, "");

  const candidate = extractJsonObject(stripCodeFence(rawJson));

  if (!candidate.startsWith("{")) {
    return null;
  }

  try {
    const parsed = JSON.parse(candidate);
    return normalizeToolCall(parsed);
  } catch {
    return null;
  }

  return null;
}

function normalizeToolCall(parsed) {
  if (!parsed || typeof parsed !== "object") {
    return null;
  }

  const rawTool = parsed.tool || parsed.name || parsed.function?.name;

  if (typeof rawTool !== "string" || !rawTool.trim()) {
    return null;
  }

  const tool = rawTool.trim();
  let nestedInput =
    parsed.input ||
    parsed.arguments ||
    parsed.parameters ||
    parsed.function?.arguments ||
    {};

  if (typeof nestedInput === "string") {
    try {
      nestedInput = JSON.parse(nestedInput);
    } catch {
      nestedInput = {};
    }
  }

  const topLevelInput = { ...parsed };
  delete topLevelInput.tool;
  delete topLevelInput.name;
  delete topLevelInput.function;
  delete topLevelInput.input;
  delete topLevelInput.arguments;
  delete topLevelInput.parameters;
  const reasonValue = topLevelInput.reason || nestedInput.reason;
  delete topLevelInput.reason;
  const reason = typeof reasonValue === "string" ? reasonValue.trim() : "";
  const input = {
    ...(nestedInput && typeof nestedInput === "object" ? nestedInput : {}),
    ...topLevelInput,
    tool
  };

  if (Array.isArray(input.path) && typeof input.path[0] === "string") {
    input.path = input.path[0];
  }

  if (typeof input.command === "string") {
    input.command = input.command.trim();
  }

  if (typeof input.path === "string") {
    input.path = input.path.trim();
  }

  if (tool === "shell" && !input.command) {
    return null;
  }

  if ((tool === "read_file" || tool === "write_file") && !input.path) {
    return null;
  }

  if (tool === "check_web_app" && typeof input.entry === "string") {
    input.entry = input.entry.trim();
  }

  if (tool === "check_web_app" && !input.entry) {
    return null;
  }

  if (tool === "write_file" && typeof input.content !== "string") {
    return null;
  }

  return {
    tool,
    input,
    reason,
    raw: input
  };
}

function normalizeNativeToolCall(call) {
  if (!call?.function?.name) {
    return null;
  }

  const normalized = normalizeToolCall({
    function: {
      name: call.function.name,
      arguments: call.function.arguments || {}
    }
  });

  if (!normalized) {
    return null;
  }

  const { tool: _toolName, ...nativeArguments } = normalized.input;

  return {
    ...normalized,
    nativeCall: {
      ...(call.id ? { id: call.id } : {}),
      function: {
        name: normalized.tool,
        arguments: nativeArguments
      }
    }
  };
}

function looksLikePartialToolCall(content) {
  const text = String(content || "").trim();

  if (!text) {
    return false;
  }

  return (
    /<tool_call\b/i.test(text) ||
    (/\{/.test(stripCodeFence(text)) && /"(?:tool|name|function)"\s*:/i.test(text))
  );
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
    "AGENT TOOL RESULT",
    `tool: ${result.tool || "shell"}`,
    result.command ? `command: ${result.command}` : "",
    result.path ? `path: ${result.path}` : "",
    `cwd: ${result.cwd}`,
    `blocked: ${result.blocked ? "yes" : "no"}`,
    `exitCode: ${result.exitCode ?? "none"}`,
    result.status ? `status: ${result.status}` : "",
    result.processId ? `process_id: ${result.processId}` : "",
    result.sessionId ? `session_id: ${result.sessionId}` : "",
    result.artifact ? `artifact: ${result.artifact}` : "",
    result.plan ? `plan: ${JSON.stringify(result.plan)}` : "",
    result.completion
      ? `completion: ${JSON.stringify(result.completion)}`
      : "",
    "output:",
    truncateText(result.output, 3000)
  ]
    .filter((line) => line !== "")
    .join("\n");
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
    .replace(/\{(?:name|user|username)\}/gi, "")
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
  if (
    !FORBIDDEN_IDENTITY_PATTERN.test(content) &&
    !/\{(?:name|user|username)\}/i.test(content)
  ) {
    return content;
  }

  const sentences = content.match(/[^.!?\n]+[.!?]?\s*|\n+/g) || [content];

  return sentences
    .filter((sentence) => {
      return (
        !FORBIDDEN_IDENTITY_PATTERN.test(sentence) &&
        !/\{(?:name|user|username)\}/i.test(sentence)
      );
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
  if (!messages.length) {
    return messages;
  }

  if (messages.some((message) => message.role === "system")) {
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
  const normalized = {
    num_ctx: AGENT_NUM_CTX
  };

  if (Number.isFinite(temperature)) {
    normalized.temperature = Math.min(Math.max(temperature, 0), 2);
  }

  if (Number.isInteger(numCtx) && numCtx > 0) {
    normalized.num_ctx = Math.min(numCtx, 131072);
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
