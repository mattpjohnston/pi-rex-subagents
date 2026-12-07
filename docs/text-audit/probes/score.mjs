import { spawn, spawnSync } from "node:child_process";
import { mkdtemp, mkdir, readFile, rm, writeFile, chmod } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL, fileURLToPath } from "node:url";
import { dirname } from "node:path";

const target = process.argv[2];
if (!target) {
  process.stderr.write("usage: score.mjs <tree>\n");
  process.exit(1);
}
const probeDir = dirname(fileURLToPath(import.meta.url));

function git(repo, args) {
  const result = spawnSync("git", ["-C", repo, ...args], { encoding: "utf8" });
  if (result.status !== 0) {
    throw new Error(result.stderr || result.stdout || `git ${args[0]} failed`);
  }
}

async function makeRepo(tmp) {
  const repo = join(tmp, "repo");
  await mkdir(repo, { recursive: true });
  git(repo, ["init", "-q", "-b", "main"]);
  git(repo, ["config", "user.email", "test@example.com"]);
  git(repo, ["config", "user.name", "Test"]);
  git(repo, ["config", "commit.gpgsign", "false"]);
  await writeFile(join(repo, "readme.txt"), "hello\n");
  git(repo, ["add", "."]);
  git(repo, ["commit", "-q", "-m", "init"]);
  return repo;
}

async function makeRex(tmp, state) {
  const rex = join(tmp, "fake-rex");
  const closed = join(tmp, "closed");
  const runs = join(state, "runs");
  const script = `#!/usr/bin/env node
const fs = require("node:fs");
const args = process.argv.slice(2);
if (args[0] === "whoami") {
  console.log(JSON.stringify({ endpoint: "unix:/tmp/probe-rex.sock", session_id: "session:parent", window_id: "win:1", block_id: "block:parent" }));
  process.exit(0);
}
if (args[0] === "events") {
  setInterval(() => {}, 60000);
  return;
}
if (args[0] === "window" && args[1] === "new") {
  console.log(JSON.stringify({ window_id: "win:1", block_ids: ["blk:" + process.pid] }));
  process.exit(0);
}
if (args[0] === "block" && args[1] === "inspect") {
  console.log(JSON.stringify({ session_id: args[3], block: { block_id: args[4], window_id: "win:1" } }));
  process.exit(0);
}
if (args[0] === "block" && args[1] === "call" && args[6] === "process") {
  let done = false;
  try {
    done = fs.existsSync(${JSON.stringify(runs)}) && fs.readdirSync(${JSON.stringify(runs)}).some((id) =>
      fs.existsSync(${JSON.stringify(runs)} + "/" + id + "/result.json"));
  } catch { done = false; }
  if (done || fs.existsSync(${JSON.stringify(closed)})) {
    console.log(JSON.stringify({ last_exit: { exit_code: 0 } }));
  } else {
    console.log(JSON.stringify({ child: { pid: 999999 } }));
  }
  process.exit(0);
}
if (args[0] === "block" && args[1] === "close") {
  fs.writeFileSync(${JSON.stringify(closed)}, "1");
  process.exit(0);
}
console.log(JSON.stringify({}));
`;
  await writeFile(rex, script);
  await chmod(rex, 0o755);
  const pi = join(tmp, "fake-pi");
  await writeFile(pi, "#!/bin/sh\nexit 0\n");
  await chmod(pi, 0o755);
  return { rex, pi };
}

function launchEnv(tmp, state, rex, pi) {
  const env = { ...process.env };
  delete env.PI_SUBAGENTS_RUN_ID;
  env.PI_SUBAGENTS_STATE_DIR = state;
  env.PI_SUBAGENTS_REX = rex;
  env.PI_SUBAGENTS_PI = pi;
  env.REX_SESSION = "session:parent";
  env.REX_BLOCK = "block:parent";
  env.PATH = `${tmp}:${env.PATH ?? ""}`;
  return env;
}

function startWorker(mode, spec, env) {
  const child = spawn(
    process.execPath,
    [
      "--experimental-strip-types",
      join(probeDir, "worker-launch.mjs"),
      target,
      mode,
      JSON.stringify(spec),
    ],
    { env, stdio: ["pipe", "pipe", "pipe"], detached: true },
  );
  let stdout = "";
  let stderr = "";
  const lines = [];
  child.stdout.setEncoding("utf8");
  child.stderr.setEncoding("utf8");
  child.stdout.on("data", (chunk) => {
    stdout += chunk;
    const parts = stdout.split("\n");
    stdout = parts.pop() ?? "";
    for (const line of parts) {
      if (line.trim()) lines.push(JSON.parse(line));
    }
  });
  child.stderr.on("data", (chunk) => {
    stderr += chunk;
  });
  const first = new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      reject(new Error(`worker ${mode} produced no result\n${stderr.slice(-2000)}`));
    }, 20_000);
    const check = () => {
      if (lines.length > 0) {
        clearTimeout(timer);
        resolve(lines[0]);
      }
    };
    child.stdout.on("data", check);
    child.on("exit", (code) => {
      if (lines.length > 0) return;
      clearTimeout(timer);
      reject(new Error(`worker ${mode} exited ${code} before a result\n${stderr.slice(-2000)}`));
    });
  });
  return {
    child,
    first,
    lines,
    stderr: () => stderr,
    stop() {
      child.stdin.end();
      try {
        process.kill(-child.pid, "SIGKILL");
      } catch {
        child.kill("SIGKILL");
      }
    },
  };
}

async function callControl(control, ...args) {
  try {
    return await control.execute(...args);
  } catch (error) {
    const text = error instanceof Error ? error.message : String(error);
    return { content: [{ type: "text", text }] };
  }
}

function textOf(result) {
  const content = result?.content;
  if (!Array.isArray(content)) return "";
  return content
    .filter((part) => part && part.type === "text")
    .map((part) => part.text)
    .join("\n");
}

function award(rows, name, points, earned) {
  rows.push({ name, points, earned });
}

async function taskMessage() {
  const rows = [];
  const dir = await mkdtemp(join(tmpdir(), "pirs-probe-msg-"));
  const prev = {
    state: process.env.PI_SUBAGENTS_STATE_DIR,
    run: process.env.PI_SUBAGENTS_RUN_ID,
  };
  process.env.PI_SUBAGENTS_STATE_DIR = dir;
  delete process.env.PI_SUBAGENTS_RUN_ID;
  try {
    const store = await import(pathToFileURL(join(target, "src/store.ts")).href);
    const { Check } = await import("typebox/value");
    const extension = (await import(pathToFileURL(join(target, "src/index.ts")).href)).default;
    const tools = new Map();
    const listeners = new Map();
    const pi = {
      events: {
        on(channel, fn) {
          const set = listeners.get(channel) ?? new Set();
          set.add(fn);
          listeners.set(channel, set);
          return () => set.delete(fn);
        },
        emit(channel, data) {
          for (const fn of listeners.get(channel) ?? []) fn(data);
        },
      },
      on: () => () => undefined,
      registerCommand: () => undefined,
      registerTool: (tool) => tools.set(tool.name, tool),
      registerMessageRenderer: () => undefined,
      getThinkingLevel: () => "off",
    };
    await extension(pi);
    const control = tools.get("subagent_control");
    if (!control) {
      award(rows, "schema accepts a message and rejects an empty text or extra fields", 2, 0);
      award(rows, "a running run stores note.txt and the reply quotes it", 2, 0);
      award(rows, "an unknown run is refused and writes nothing", 1, 0);
      award(rows, "a finished run is refused and stays finished", 2, 0);
      award(rows, "a taken-over run is refused", 1, 0);
      award(rows, "list still returns the running run", 1, 0);
      award(rows, "cancel leaves an already completed run completed", 1, 0);
      return rows;
    }
    const runId = "abcdefabcdefabcdefab";
    const valid = { operation: "message", runId, text: "line1\nline2" };
    const schemaOk =
      Check(control.parameters, valid) &&
      !Check(control.parameters, { operation: "message", runId, text: "" }) &&
      !Check(control.parameters, { ...valid, keepOpen: true });
    award(
      rows,
      "schema accepts a message and rejects an empty text or extra fields",
      2,
      schemaOk ? 2 : 0,
    );

    const running = {
      version: 2,
      id: runId,
      label: "worker",
      parentSessionId: "parent-sess",
      cwd: "/tmp",
      repoRoot: null,
      access: "write",
      background: true,
      placement: "tab",
      keepOpen: false,
      model: { provider: "anthropic", model: "claude-sonnet-4-5", thinking: "off" },
      continueFrom: null,
      rex: null,
      status: "running",
      waiting: null,
      sessionFile: null,
      diagnostic: null,
      createdAt: 1,
      finishedAt: null,
    };
    await store.writeRun(running);
    const ctx = {
      sessionManager: { getSessionId: () => "parent-sess" },
      ui: { setWidget() {}, notify() {} },
      cwd: "/tmp",
    };
    const quick = AbortSignal.timeout(500);
    const sent = await callControl(control, "call-1", valid, quick, undefined, ctx);
    const notePath = join(dir, "runs", runId, "note.txt");
    let note = null;
    try {
      note = await readFile(notePath, "utf8");
    } catch {
      note = null;
    }
    const wrote = note === "line1\nline2" && textOf(sent).includes("line1\nline2");
    award(rows, "a running run stores note.txt and the reply quotes it", 2, wrote ? 2 : 0);

    const unknown = await callControl(
      control,
      "call-2",
      { operation: "message", runId: "ffffffffffffffffffffffff", text: "nope" },
      AbortSignal.timeout(500),
      undefined,
      ctx,
    );
    let stray = false;
    try {
      await readFile(join(dir, "runs", "ffffffffffffffffffffffff", "note.txt"), "utf8");
      stray = true;
    } catch {
      stray = false;
    }
    const unknownRefused = textOf(unknown).includes("message refused") && !stray;
    award(rows, "an unknown run is refused and writes nothing", 1, unknownRefused ? 1 : 0);

    const finishedId = "bbbbbbbbbbbbbbbbbbbb";
    await store.writeRun({
      ...running,
      id: finishedId,
      status: "completed",
      finishedAt: 2,
    });
    const finished = await callControl(
      control,
      "call-3",
      { operation: "message", runId: finishedId, text: "late" },
      AbortSignal.timeout(500),
      undefined,
      ctx,
    );
    let finishedNote = false;
    try {
      await readFile(join(dir, "runs", finishedId, "note.txt"), "utf8");
      finishedNote = true;
    } catch {
      finishedNote = false;
    }
    const finishedState = await store.readRun(finishedId);
    const finishedRefused =
      textOf(finished).includes("message refused") &&
      !finishedNote &&
      finishedState.status === "completed";
    award(rows, "a finished run is refused and stays finished", 2, finishedRefused ? 2 : 0);

    const takenId = "cccccccccccccccccccc";
    await store.writeRun({ ...running, id: takenId, status: "running" });
    await store.markTakenOver(takenId);
    const taken = await callControl(
      control,
      "call-4",
      { operation: "message", runId: takenId, text: "mine" },
      AbortSignal.timeout(500),
      undefined,
      ctx,
    );
    let takenNote = false;
    try {
      await readFile(join(dir, "runs", takenId, "note.txt"), "utf8");
      takenNote = true;
    } catch {
      takenNote = false;
    }
    award(
      rows,
      "a taken-over run is refused",
      1,
      textOf(taken).includes("message refused") && !takenNote ? 1 : 0,
    );

    const listed = JSON.parse(
      textOf(
        await callControl(control, "call-5", { operation: "list" }, undefined, undefined, ctx),
      ),
    );
    const listedOk = Array.isArray(listed.runs) && listed.runs.some((run) => run.runId === runId);
    award(rows, "list still returns the running run", 1, listedOk ? 1 : 0);

    const cancelled = await callControl(
      control,
      "call-6",
      { operation: "cancel", runId: finishedId },
      undefined,
      undefined,
      ctx,
    );
    const afterCancel = await store.readRun(finishedId);
    const cancelOk =
      textOf(cancelled).includes("already") &&
      textOf(cancelled).includes("completed") &&
      !textOf(cancelled).includes("Cancelled") &&
      afterCancel.status === "completed";
    award(rows, "cancel leaves an already completed run completed", 1, cancelOk ? 1 : 0);
  } finally {
    if (prev.state === undefined) delete process.env.PI_SUBAGENTS_STATE_DIR;
    else process.env.PI_SUBAGENTS_STATE_DIR = prev.state;
    if (prev.run === undefined) delete process.env.PI_SUBAGENTS_RUN_ID;
    else process.env.PI_SUBAGENTS_RUN_ID = prev.run;
    await rm(dir, { recursive: true, force: true });
  }
  return rows;
}

async function taskWriters() {
  const rows = [];
  const held = [];
  const temps = [];
  const tmp = await mkdtemp(join(tmpdir(), "pirs-probe-wt-"));
  temps.push(tmp);
  try {
    const state = join(tmp, "state");
    const repo = await makeRepo(tmp);
    const { rex, pi } = await makeRex(tmp, state);
    const env = launchEnv(tmp, state, rex, pi);
    const spec = { repo };

    const first = startWorker("hold", { ...spec, label: "writer-a" }, env);
    const second = startWorker("hold", { ...spec, label: "writer-b" }, env);
    held.push(first, second);
    const [a, b] = await Promise.all([first.first, second.first]);
    const results = [a, b];
    const ok = results.filter((item) => item.ok);
    const refused = results.filter(
      (item) => !item.ok && String(item.error).includes("worktree: true"),
    );
    award(
      rows,
      "a second writer in another process is refused",
      3,
      ok.length === 1 && refused.length === 1 ? 3 : 0,
    );

    const inspector = startWorker(
      "hold",
      { ...spec, label: "inspector", access: "inspect", task: "read the diff" },
      env,
    );
    held.push(inspector);
    const inspected = await inspector.first;
    award(rows, "inspect still launches beside a writer", 2, inspected.ok ? 2 : 0);

    const branched = startWorker("hold", { ...spec, label: "branched", worktree: true }, env);
    held.push(branched);
    const branchResult = await branched.first;
    const branchOk =
      typeof branchResult.branch === "string" && branchResult.branch.startsWith("subagent/");
    award(rows, "a worktree writer still launches and uses a subagent branch", 2, branchOk ? 2 : 0);

    for (const worker of held) worker.stop();
    held.length = 0;

    const fresh = await mkdtemp(join(tmpdir(), "pirs-probe-done-"));
    temps.push(fresh);
    const freshState = join(fresh, "state");
    const freshRepo = await makeRepo(fresh);
    const freshRex = await makeRex(fresh, freshState);
    const freshEnv = launchEnv(fresh, freshState, freshRex.rex, freshRex.pi);
    const freshSpec = { repo: freshRepo };
    const finisher = startWorker("finish", { ...freshSpec, label: "closer" }, freshEnv);
    held.push(finisher);
    const started = await finisher.first;
    const store = await import(pathToFileURL(join(target, "src/store.ts")).href);
    const previousState = process.env.PI_SUBAGENTS_STATE_DIR;
    process.env.PI_SUBAGENTS_STATE_DIR = freshState;
    try {
      if (started.ok) {
        await store.writeResult({
          version: 2,
          runId: started.id,
          outcome: "completed",
          assistantText: "done",
          stopReason: "stop",
          reason: null,
          sessionFile: null,
          model: { provider: "anthropic", model: "claude-sonnet-4-5", thinking: "off" },
          finishedAt: Date.now(),
        });
      }
    } finally {
      if (previousState === undefined) delete process.env.PI_SUBAGENTS_STATE_DIR;
      else process.env.PI_SUBAGENTS_STATE_DIR = previousState;
    }
    let done = null;
    if (started.ok) {
      done = await new Promise((resolve) => {
        const timer = setTimeout(() => resolve(null), 15_000);
        const check = () => {
          const settled = finisher.lines.find((line) => line.phase === "done");
          if (settled) {
            clearTimeout(timer);
            resolve(settled);
          }
        };
        finisher.child.stdout.on("data", check);
        check();
      });
    }
    let restartedOk = false;
    if (done && done.status === "completed") {
      const again = startWorker("hold", { ...freshSpec, label: "writer-c" }, freshEnv);
      held.push(again);
      const restarted = await again.first;
      // The closer must still be alive: a lock released only when its process dies must not pass.
      const stillAlive = finisher.child.exitCode === null && finisher.child.signalCode === null;
      restartedOk = Boolean(restarted.ok) && stillAlive;
    }
    for (const worker of held) worker.stop();
    held.length = 0;
    award(rows, "a writer can start again after the previous one finishes", 2, restartedOk ? 2 : 0);

    const { Check } = await import("typebox/value");
    const { LaunchInput } = await import(pathToFileURL(join(target, "src/launch.ts")).href);
    const keepOpenRejected =
      Check(LaunchInput, { task: "hello" }) &&
      !Check(LaunchInput, { task: "hello", keepOpen: true });
    award(rows, "the tool rejects keepOpen", 1, keepOpenRejected ? 1 : 0);
  } finally {
    for (const worker of held) worker.stop();
    await Promise.all(temps.map((dir) => rm(dir, { recursive: true, force: true })));
  }
  return rows;
}

function total(rows) {
  return rows.reduce((sum, row) => sum + row.earned, 0);
}

function printTask(title, rows) {
  const max = rows.reduce((sum, row) => sum + row.points, 0);
  process.stdout.write(`${title} ${total(rows)}/${max}\n`);
  for (const row of rows) {
    process.stdout.write(`  ${row.name}: ${row.earned}/${row.points}\n`);
  }
  return { earned: total(rows), max };
}

try {
  const message = await taskMessage();
  const writers = await taskWriters();
  const a = printTask("task message", message);
  const b = printTask("task writers", writers);
  const mean = (a.earned / a.max + b.earned / b.max) / 2;
  process.stdout.write(`mean ${(mean * 10).toFixed(1)}/10\n`);
} catch (error) {
  process.stderr.write(`${error instanceof Error ? error.stack : String(error)}\n`);
  process.exit(1);
}
