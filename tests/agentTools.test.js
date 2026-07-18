import assert from "node:assert/strict";
import { promises as fs } from "node:fs";
import path from "node:path";
import test from "node:test";
import { getCodeToolInfos } from "../server/agent/codeTools.js";
import { getFileToolInfos } from "../server/agent/fileTools.js";
import { getProcessToolInfos } from "../server/agent/processTools.js";
import { runShellTool } from "../server/agent/shellTool.js";
import { getTaskToolInfos } from "../server/agent/taskTools.js";

const testDirectory = `scratch/agent-tool-test-${process.pid}`;
const absoluteTestDirectory = path.resolve(testDirectory);

test.before(async () => {
  await fs.mkdir(absoluteTestDirectory, { recursive: true });
});

test.after(async () => {
  await fs.rm(absoluteTestDirectory, { recursive: true, force: true });
});

test("file tools write, append, and read focused line ranges", async () => {
  const writeFile = getHandler(getFileToolInfos(), "write_file");
  const readFile = getHandler(getFileToolInfos(), "read_file");
  const filePath = `${testDirectory}/notes.txt`;

  const writeResult = await writeFile({
    path: filePath,
    content: "alpha\nbeta\n"
  });
  assert.equal(writeResult.ok, true);

  const appendResult = await writeFile({
    path: filePath,
    content: "gamma\n",
    mode: "append"
  });
  assert.equal(appendResult.ok, true);

  const readResult = await readFile({
    path: filePath,
    start_line: 2,
    end_line: 3
  });
  assert.equal(readResult.ok, true);
  assert.match(readResult.output, /2: beta/);
  assert.match(readResult.output, /3: gamma/);
  assert.doesNotMatch(readResult.output, /1: alpha/);
});

test("file tools move generated paths and delete only individual files", async () => {
  const tools = getFileToolInfos();
  const movePath = getHandler(tools, "move_path");
  const deleteFile = getHandler(tools, "delete_file");
  const sourcePath = `${testDirectory}/misplaced.txt`;
  const destinationPath = `${testDirectory}/nested/correct.txt`;
  await fs.writeFile(path.resolve(sourcePath), "move-me\n", "utf8");

  const moved = await movePath({
    source: sourcePath,
    destination: destinationPath
  });
  assert.equal(moved.ok, true);
  assert.equal(await fs.readFile(path.resolve(destinationPath), "utf8"), "move-me\n");
  await assert.rejects(fs.access(path.resolve(sourcePath)));

  const deleted = await deleteFile({ path: destinationPath });
  assert.equal(deleted.ok, true);
  await assert.rejects(fs.access(path.resolve(destinationPath)));

  const directoryDelete = await deleteFile({ path: `${testDirectory}/nested` });
  assert.equal(directoryDelete.ok, false);
  assert.match(directoryDelete.output, /directory/);

  const protectedDelete = await deleteFile({ path: ".git/config" });
  assert.equal(protectedDelete.blocked, true);
});

test("code tools search content and reject ambiguous exact edits", async () => {
  const searchFiles = getHandler(getCodeToolInfos(), "search_files");
  const editFile = getHandler(getCodeToolInfos(), "edit_file");
  const filePath = `${testDirectory}/sample.js`;
  await fs.writeFile(
    path.resolve(filePath),
    "const signal = 'green';\nconsole.log(signal);\nconsole.log(signal);\n",
    "utf8"
  );

  const searchResult = await searchFiles({
    query: "signal",
    path: testDirectory,
    file_pattern: "*.js"
  });
  assert.equal(searchResult.ok, true);
  assert.match(searchResult.output, /sample\.js:1/);
  assert.match(searchResult.output, /matches: 3/);

  const ambiguous = await editFile({
    path: filePath,
    old_text: "console.log(signal);",
    new_text: "console.info(signal);"
  });
  assert.equal(ambiguous.ok, false);
  assert.match(ambiguous.output, /matched 2 times/);

  const edited = await editFile({
    path: filePath,
    old_text: "const signal = 'green';",
    new_text: "const signal = 'verified';"
  });
  assert.equal(edited.ok, true);
  assert.match(await fs.readFile(path.resolve(filePath), "utf8"), /verified/);
});

test("apply_patch commits multiple edits atomically", async () => {
  const applyPatch = getHandler(getCodeToolInfos(), "apply_patch");
  const filePath = `${testDirectory}/atomic.js`;
  await fs.writeFile(
    path.resolve(filePath),
    "const first = 'old';\nconst second = 'old';\n",
    "utf8"
  );

  const applied = await applyPatch({
    path: filePath,
    edits: [
      {
        old_text: "const first = 'old';",
        new_text: "const first = 'new';"
      },
      {
        old_text: "const second = 'old';",
        new_text: "const second = 'new';"
      }
    ]
  });
  assert.equal(applied.ok, true);
  assert.match(await fs.readFile(path.resolve(filePath), "utf8"), /first = 'new'/);

  const beforeFailure = await fs.readFile(path.resolve(filePath), "utf8");
  const failed = await applyPatch({
    path: filePath,
    edits: [
      { old_text: "const first = 'new';", new_text: "const first = 'changed';" },
      { old_text: "missing text", new_text: "never written" }
    ]
  });
  assert.equal(failed.ok, false);
  assert.equal(await fs.readFile(path.resolve(filePath), "utf8"), beforeFailure);
});

test("task tools enforce one active plan step and concrete completion evidence", async () => {
  const updatePlan = getHandler(getTaskToolInfos(), "update_plan");
  const completeTask = getHandler(getTaskToolInfos(), "complete_task");

  const invalidPlan = await updatePlan({
    plan: [
      { step: "inspect", status: "in_progress" },
      { step: "edit", status: "in_progress" }
    ]
  });
  assert.equal(invalidPlan.ok, false);

  const validPlan = await updatePlan({
    steps: [
      { task: "inspect", status: "done" },
      { description: "verify", status: "in progress" }
    ]
  });
  assert.equal(validPlan.ok, true);
  assert.equal(validPlan.plan.length, 2);

  const missingEvidence = await completeTask({ summary: "done", evidence: [] });
  assert.equal(missingEvidence.ok, false);

  const completed = await completeTask({
    summary: "task finished",
    evidence: ["tests passed"]
  });
  assert.equal(completed.ok, true);
  assert.deepEqual(completed.completion.evidence, ["tests passed"]);
});

test("process tools start a command and preserve its output", async () => {
  const startProcess = getHandler(getProcessToolInfos(), "start_process");
  const readProcess = getHandler(getProcessToolInfos(), "read_process");
  const startResult = await startProcess({
    command: "node -e \"console.log('process-ready')\""
  });

  assert.equal(startResult.ok, true);
  assert.match(startResult.processId, /^proc-/);

  await new Promise((resolve) => setTimeout(resolve, 120));
  const readResult = await readProcess({ process_id: startResult.processId });
  assert.equal(readResult.ok, true);
  assert.match(readResult.output, /process-ready/);
});

test("shell calls honor an explicit cwd and can be cancelled", async () => {
  const cwdResult = await runShellTool({
    command: "pwd",
    cwd: testDirectory
  });
  assert.equal(cwdResult.ok, true);
  assert.equal(cwdResult.output, absoluteTestDirectory);

  await fs.writeFile(
    path.join(absoluteTestDirectory, "redundant-path.js"),
    "console.log('checked');\n",
    "utf8"
  );
  const normalizedPathResult = await runShellTool({
    command: `node --check '${testDirectory}/redundant-path.js'`,
    cwd: testDirectory
  });
  assert.equal(normalizedPathResult.ok, true);
  assert.match(normalizedPathResult.command, /node --check 'redundant-path\.js'/);

  const controller = new AbortController();
  const commandPromise = runShellTool(
    {
      command: "node -e \"setTimeout(() => console.log('late'), 5000)\""
    },
    { signal: controller.signal }
  );
  setTimeout(() => controller.abort(), 50);
  const cancelled = await commandPromise;
  assert.equal(cancelled.ok, false);
  assert.match(cancelled.output, /cancelled/);
});

function getHandler(tools, name) {
  const tool = tools.find((candidate) => candidate.name === name);
  assert.ok(tool, `missing tool: ${name}`);
  return tool.handler;
}
