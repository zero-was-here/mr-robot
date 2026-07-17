import { promises as fs } from "node:fs";
import path from "node:path";
import { pathToFileURL, fileURLToPath } from "node:url";
import { chromium } from "playwright-core";
import { resolveWorkspacePath, WORKSPACE_ROOT } from "./workspace.js";

const CHROME_PATH =
  process.env.AGENT_CHROME_PATH ||
  "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
const INTERACTIVE_SELECTOR =
  "a, button, input, textarea, select, [role=button], [contenteditable=true]";
const sessions = new Map();
let sessionSequence = 0;

export function getBrowserToolInfos() {
  return [
    {
      name: "browser_open",
      description:
        "Open an HTTP URL or workspace HTML file in an isolated headless Chrome session. Returns page text and numbered interactive elements.",
      inputSchema: {
        type: "object",
        properties: {
          url: { type: "string" },
          wait_until: { type: "string" }
        },
        required: ["url"]
      },
      handler: browserOpen
    },
    {
      name: "browser_action",
      description:
        "Interact with a page opened by browser_open. Actions: click, fill, press, wait, back, reload, or screenshot. Use selector or element_index from the latest snapshot.",
      inputSchema: {
        type: "object",
        properties: {
          session_id: { type: "string" },
          action: { type: "string" },
          selector: { type: "string" },
          element_index: { type: "number" },
          text: { type: "string" },
          key: { type: "string" },
          wait_ms: { type: "number" },
          path: { type: "string" }
        },
        required: ["session_id", "action"]
      },
      handler: browserAction
    },
    {
      name: "browser_close",
      description: "Close one isolated browser session started by browser_open.",
      inputSchema: {
        type: "object",
        properties: {
          session_id: { type: "string" }
        },
        required: ["session_id"]
      },
      handler: browserClose
    }
  ];
}

async function browserOpen(input = {}) {
  const target = normalizeBrowserTarget(input.url);

  if (!target.ok) {
    return target.blocked
      ? blocked("browser_open", target.reason, { path: input.url || "" })
      : failed("browser_open", target.reason, { path: input.url || "" });
  }

  try {
    await fs.access(CHROME_PATH);
    const browser = await chromium.launch({
      headless: true,
      executablePath: CHROME_PATH
    });
    const context = await browser.newContext({
      acceptDownloads: false,
      viewport: { width: 1440, height: 900 }
    });
    const page = await context.newPage();
    const sessionId = `browser-${Date.now().toString(36)}-${++sessionSequence}`;
    const waitUntil = normalizeWaitUntil(input.wait_until);
    const session = { id: sessionId, browser, context, page };
    sessions.set(sessionId, session);

    try {
      await page.goto(target.url, {
        waitUntil,
        timeout: 30_000
      });
    } catch (error) {
      if (!/timeout/i.test(error.message)) {
        throw error;
      }
    }

    return snapshotResult("browser_open", session);
  } catch (error) {
    return failed("browser_open", error.message, {
      path: target.url
    });
  }
}

async function browserAction(input = {}) {
  const session = getSession(input.session_id);
  const action = String(input.action || "").trim().toLowerCase();

  if (!session) {
    return failed(
      "browser_action",
      `unknown session_id: ${input.session_id || ""}`,
      { path: input.session_id || "" }
    );
  }

  try {
    if (action === "click") {
      await getLocator(session.page, input).click({ timeout: 15_000 });
    } else if (action === "fill") {
      await getLocator(session.page, input).fill(String(input.text || ""), {
        timeout: 15_000
      });
    } else if (action === "press") {
      await getLocator(session.page, input).press(String(input.key || "Enter"), {
        timeout: 15_000
      });
    } else if (action === "wait") {
      if (input.selector) {
        await session.page.locator(input.selector).first().waitFor({
          timeout: clampInteger(input.wait_ms, 100, 30_000, 10_000)
        });
      } else {
        await session.page.waitForTimeout(
          clampInteger(input.wait_ms, 50, 10_000, 500)
        );
      }
    } else if (action === "back") {
      await session.page.goBack({ waitUntil: "domcontentloaded", timeout: 20_000 });
    } else if (action === "reload") {
      await session.page.reload({ waitUntil: "domcontentloaded", timeout: 20_000 });
    } else if (action === "screenshot") {
      const screenshot = resolveScreenshotPath(input.path, session.id);

      if (!screenshot.ok) {
        return blocked("browser_action", screenshot.reason, {
          path: input.path || ""
        });
      }

      await fs.mkdir(path.dirname(screenshot.path), { recursive: true });
      await session.page.screenshot({
        path: screenshot.path,
        fullPage: true
      });
      const result = await snapshotResult("browser_action", session);
      result.artifact = screenshot.relativePath;
      result.output = `screenshot: ${screenshot.relativePath}\n${result.output}`;
      return result;
    } else {
      return failed(
        "browser_action",
        "action must be click, fill, press, wait, back, reload, or screenshot",
        { path: session.id }
      );
    }

    await session.page.waitForTimeout(150);
    return snapshotResult("browser_action", session);
  } catch (error) {
    return failed("browser_action", error.message, {
      path: session.page.url() || session.id,
      sessionId: session.id
    });
  }
}

async function browserClose(input = {}) {
  const session = getSession(input.session_id);

  if (!session) {
    return failed(
      "browser_close",
      `unknown session_id: ${input.session_id || ""}`,
      { path: input.session_id || "" }
    );
  }

  sessions.delete(session.id);
  await session.browser.close();

  return {
    ok: true,
    blocked: false,
    tool: "browser_close",
    path: session.id,
    sessionId: session.id,
    cwd: WORKSPACE_ROOT,
    output: `closed ${session.id}`
  };
}

async function snapshotResult(tool, session) {
  const page = session.page;
  const title = await page.title();
  const bodyText = await page.locator("body").innerText().catch(() => "");
  const interactive = await page
    .locator(INTERACTIVE_SELECTOR)
    .evaluateAll((elements) =>
      elements.slice(0, 80).map((element, index) => ({
        index,
        tag: element.tagName.toLowerCase(),
        text: (element.innerText || element.getAttribute("aria-label") || "")
          .trim()
          .replace(/\s+/g, " ")
          .slice(0, 160),
        type: element.getAttribute("type") || "",
        name: element.getAttribute("name") || "",
        href: element.getAttribute("href") || ""
      }))
    )
    .catch(() => []);

  return {
    ok: true,
    blocked: false,
    tool,
    path: page.url(),
    sessionId: session.id,
    cwd: WORKSPACE_ROOT,
    output: [
      `session_id: ${session.id}`,
      `url: ${page.url()}`,
      `title: ${title || "[untitled]"}`,
      "interactive elements:",
      ...(interactive.length
        ? interactive.map((item) =>
            `[${item.index}] <${item.tag}${item.type ? ` type=${item.type}` : ""}${
              item.name ? ` name=${item.name}` : ""
            }> ${item.text}${item.href ? ` -> ${item.href}` : ""}`
          )
        : ["[none]"]),
      "page text:",
      truncate(bodyText || "[empty]", 12_000)
    ].join("\n")
  };
}

function getLocator(page, input) {
  if (typeof input.selector === "string" && input.selector.trim()) {
    return page.locator(input.selector.trim()).first();
  }

  const elementIndex = Number(input.element_index);

  if (Number.isInteger(elementIndex) && elementIndex >= 0) {
    return page.locator(INTERACTIVE_SELECTOR).nth(elementIndex);
  }

  throw new Error("selector or element_index is required for this action");
}

function normalizeBrowserTarget(value) {
  const raw = String(value || "").trim();

  if (!raw) {
    return { ok: false, reason: "url is required" };
  }

  if (/^https?:\/\//i.test(raw)) {
    try {
      return { ok: true, url: new URL(raw).href };
    } catch {
      return { ok: false, reason: `invalid url: ${raw}` };
    }
  }

  if (/^file:/i.test(raw)) {
    try {
      const target = resolveWorkspacePath(fileURLToPath(raw));
      return target.ok
        ? { ok: true, url: pathToFileURL(target.path).href }
        : { ok: false, blocked: true, reason: target.reason };
    } catch {
      return { ok: false, reason: `invalid file url: ${raw}` };
    }
  }

  if (/^(?:localhost|127\.0\.0\.1|\[::1\])(?::\d+)?(?:\/|$)/i.test(raw)) {
    return { ok: true, url: `http://${raw}` };
  }

  const target = resolveWorkspacePath(raw);
  return target.ok
    ? { ok: true, url: pathToFileURL(target.path).href }
    : { ok: false, blocked: true, reason: target.reason };
}

function resolveScreenshotPath(value, sessionId) {
  const raw = typeof value === "string" && value.trim()
    ? value.trim()
    : `scratch/browser-artifacts/${sessionId}-${Date.now()}.png`;
  const target = resolveWorkspacePath(raw);
  return target.ok
    ? target
    : { ok: false, reason: target.reason };
}

function normalizeWaitUntil(value) {
  const normalized = String(value || "domcontentloaded").trim().toLowerCase();
  return ["load", "domcontentloaded", "networkidle", "commit"].includes(normalized)
    ? normalized
    : "domcontentloaded";
}

function getSession(sessionId) {
  return typeof sessionId === "string" ? sessions.get(sessionId.trim()) : null;
}

function clampInteger(value, min, max, fallback) {
  const number = Number(value);
  return Number.isInteger(number) ? Math.min(Math.max(number, min), max) : fallback;
}

function truncate(value, limit) {
  const text = String(value || "");
  return text.length <= limit ? text : `${text.slice(0, limit)}\n[truncated]`;
}

function blocked(tool, output, extra = {}) {
  return {
    ok: false,
    blocked: true,
    tool,
    cwd: WORKSPACE_ROOT,
    output,
    ...extra
  };
}

function failed(tool, output, extra = {}) {
  return {
    ok: false,
    blocked: false,
    tool,
    cwd: WORKSPACE_ROOT,
    output,
    ...extra
  };
}

process.once("beforeExit", async () => {
  await Promise.allSettled(
    Array.from(sessions.values()).map((session) => session.browser.close())
  );
});
