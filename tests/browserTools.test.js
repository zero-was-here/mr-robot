import assert from "node:assert/strict";
import { promises as fs } from "node:fs";
import path from "node:path";
import test from "node:test";
import { getBrowserToolInfos } from "../server/agent/browserTools.js";

const testDirectory = `scratch/browser-tool-test-${process.pid}`;
const absoluteTestDirectory = path.resolve(testDirectory);

test.before(async () => {
  await fs.mkdir(absoluteTestDirectory, { recursive: true });
  await fs.writeFile(
    path.join(absoluteTestDirectory, "index.html"),
    [
      "<!doctype html>",
      '<html><head><title>Browser Tool Test</title></head><body>',
      '<label>Signal <input id="signal" /></label>',
      '<button id="reveal" onclick="document.querySelector(\'#output\').textContent = document.querySelector(\'#signal\').value">Reveal</button>',
      '<p id="output">waiting</p>',
      "</body></html>"
    ].join(""),
    "utf8"
  );
});

test.after(async () => {
  await fs.rm(absoluteTestDirectory, { recursive: true, force: true });
});

test("browser tools open, interact with, screenshot, and close a local page", async () => {
  const browserOpen = getHandler("browser_open");
  const browserAction = getHandler("browser_action");
  const browserClose = getHandler("browser_close");
  const opened = await browserOpen({ url: `${testDirectory}/index.html` });

  assert.equal(opened.ok, true, opened.output);
  assert.match(opened.output, /Browser Tool Test/);
  assert.match(opened.output, /interactive elements:/);

  const filled = await browserAction({
    session_id: opened.sessionId,
    action: "fill",
    selector: "#signal",
    text: "online"
  });
  assert.equal(filled.ok, true, filled.output);

  const clicked = await browserAction({
    session_id: opened.sessionId,
    action: "click",
    selector: "#reveal"
  });
  assert.equal(clicked.ok, true, clicked.output);
  assert.match(clicked.output, /online/);

  const screenshotPath = `${testDirectory}/page.png`;
  const screenshot = await browserAction({
    session_id: opened.sessionId,
    action: "screenshot",
    path: screenshotPath
  });
  assert.equal(screenshot.ok, true, screenshot.output);
  assert.ok((await fs.stat(path.resolve(screenshotPath))).size > 0);

  const closed = await browserClose({ session_id: opened.sessionId });
  assert.equal(closed.ok, true);
});

function getHandler(name) {
  const tool = getBrowserToolInfos().find((candidate) => candidate.name === name);
  assert.ok(tool, `missing tool: ${name}`);
  return tool.handler;
}
