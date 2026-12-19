import { execFileSync, spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { chmod, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import type { Api, Model } from "@earendil-works/pi-ai";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  attachToRun,
  buildChildArgv,
  ConcurrencyGate,
  formatRunResult,
  launchSubagent,
  resolveModelSettings,
  type ActiveRun,
} from "../src/launch.ts";
import { focusBlock, isBlockFocused, openPane, requireLocalRex, RexEvents } from "../src/rex.ts";
import type { Placement } from "../src/store.ts";
import {
  markTakenOver,
  readRun,
  runPaths,
  writeResult,
  writeRun,
  type RunRecord,
} from "../src/store.ts";

let tmp: string;
let prevEnv: Record<string, string | undefined>;
let events: RexEvents;

function fakeModel(provider: string, id: string): Model<Api> {
  return {
    id,
    name: id,
    provider,
    api: "anthropic-messages",
    baseUrl: "https://example.com",
    reasoning: true,
    input: ["text"],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: 200_000,
    maxTokens: 8192,
  };
}

async function createFakeRex(
  logPath: string,
  mode: "complete" | "crash" | "hold",
  fault?: "narrow" | "session.detach_block" | "session.set_block_label" | "session.set_layer_state",
): Promise<string> {
  const script = join(tmp, `fake-rex-${mode}`);
  const code = `#!${process.execPath}
const fs = require("node:fs");
const args = process.argv.slice(2);
const fault = ${JSON.stringify(fault)};
if (fault === "narrow" && args[6] === "size") {
  console.log(JSON.stringify({columns: 80, rows: 24}));
  process.exit(0);
}
if (fault && args[0] === "api" && args[2] === fault) {
  console.error("Rex rejected " + fault);
  process.exit(1);
}
fs.appendFileSync(${JSON.stringify(logPath)}, JSON.stringify(args) + "\\n");

if (args[0] === "whoami") {
  console.log(JSON.stringify({
    endpoint: "unix:/tmp/fake-rex.sock",
    session_id: "session:parent",
    window_id: "win:parent",
    block_id: "block:parent",
  }));
  process.exit(0);
}
if (args[0] === "events") {
  setInterval(() => {}, 60000);
  return;
}
if (args[0] === "window" && args[1] === "new") {
  console.log(JSON.stringify({ window_id: "win:1", block_ids: ["blk:tab"] }));
  process.exit(0);
}
if (args[0] === "split") {
  console.log(JSON.stringify({ block_ids: ["blk:split"] }));
  process.exit(0);
}
if (args[0] === "api" && args[1] === "call" && args[2] === "session.new_layer") {
  console.log(JSON.stringify({ layer_id: "layer:1", block_ids: ["blk:float"] }));
  process.exit(0);
}
if (args[0] === "api" && args[1] === "call" && (args[2] === "session.detach_block" || args[2] === "session.set_block_label")) {
  console.log(JSON.stringify({ ok: true }));
  process.exit(0);
}
if (args[0] === "block" && args[1] === "inspect") {
  const blockId = args[4];
  console.log(JSON.stringify({ session_id: args[3], block: { block_id: blockId, window_id: blockId === "blk:detached" ? null : "win:1" } }));
  process.exit(0);
}
const closedFile = ${JSON.stringify(join(tmp, `closed-${mode}.txt`))};
if (args[0] === "block" && args[1] === "call" && args[6] === "process") {
  const state = ${JSON.stringify(mode)};
  const isClosed = fs.existsSync(closedFile);
  if (state === "crash" || isClosed) {
    console.log(JSON.stringify({ last_exit: { exit_code: state === "crash" ? 1 : 0 } }));
  } else if (state === "complete") {
    const runsDir = ${JSON.stringify(join(tmp, "state", "runs"))};
    const ids = fs.existsSync(runsDir) ? fs.readdirSync(runsDir) : [];
    const done = ids.length > 0 && ids.every((id) =>
      fs.existsSync(runsDir + "/" + id + "/result.json")
    );
    console.log(JSON.stringify(done ? { last_exit: { exit_code: 0 } } : { child: { pid: 999999 } }));
  } else {
    console.log(JSON.stringify({ child: { pid: 999999 } }));
  }
  process.exit(0);
}
if (args[0] === "block" && args[1] === "close") {
  fs.writeFileSync(closedFile, "1");
  process.exit(0);
}
if (args[0] === "capture") {
  console.log("Error: invalid API key\\n");
  process.exit(0);
}
console.log(JSON.stringify({}));
`;
  await writeFile(script, code, { mode: 0o755 });
  await chmod(script, 0o755);
  return script;
}

function fakeCtx(cwd: string): ExtensionContext {
  const models = [
    fakeModel("anthropic", "claude-sonnet-4-5"),
    fakeModel("claude-bridge", "claude-opus-5-5"),
  ];
  return {
    cwd,
    model: models[0],
    thinkingLevel: "low",
    modelRegistry: {
      find: (provider: string, id: string) =>
        models.find((m) => m.provider === provider && m.id === id),
    },
    sessionManager: { getSessionId: () => "parent-sess-1" },
  } as unknown as ExtensionContext;
}

beforeEach(async () => {
  tmp = await realpath(await mkdtemp(join(tmpdir(), "pirs-launch-")));
  prevEnv = {
    PI_SUBAGENTS_STATE_DIR: process.env.PI_SUBAGENTS_STATE_DIR,
    PI_SUBAGENTS_REX: process.env.PI_SUBAGENTS_REX,
    PI_SUBAGENTS_PI: process.env.PI_SUBAGENTS_PI,
    REX_SESSION: process.env.REX_SESSION,
    REX_BLOCK: process.env.REX_BLOCK,
  };
  const fakePi = join(tmp, "fake-pi");
  await writeFile(fakePi, "#!/bin/sh\nexit 0\n", { mode: 0o755 });
  process.env.PI_SUBAGENTS_STATE_DIR = join(tmp, "state");
  process.env.PI_SUBAGENTS_PI = fakePi;
  process.env.REX_SESSION = "session:parent";
  process.env.REX_BLOCK = "block:parent";
  events = new RexEvents();
});

afterEach(async () => {
  events.stop();
  for (const [key, val] of Object.entries(prevEnv)) {
    if (val === undefined) delete process.env[key];
    else process.env[key] = val;
  }
  await rm(tmp, { recursive: true, force: true });
});

describe("launch", () => {
  it("resolves inherited and provider-qualified models without silent fallback", () => {
    const find = (p: string, id: string) =>
      p === "openrouter" && id === "google/gemini-2.5" ? fakeModel(p, id) : undefined;
    expect(
      resolveModelSettings(
        { provider: "openrouter", model: "google/gemini-2.5", thinking: "medium" },
        {},
        find,
      ),
    ).toEqual({ provider: "openrouter", model: "google/gemini-2.5", thinking: "medium" });

    expect(
      resolveModelSettings(undefined, { model: "openrouter/google/gemini-2.5" }, find),
    ).toEqual({ provider: "openrouter", model: "google/gemini-2.5", thinking: "off" });

    expect(() => resolveModelSettings(undefined, { provider: "nope", model: "x" }, find)).toThrow(
      "Unknown model selection",
    );
  });

  it("builds read and inspect argvs while keeping extensions loaded", async () => {
    const run: RunRecord = {
      version: 2,
      id: "aaaaaaaaaaaaaaaaaaaa",
      label: "research",
      parentSessionId: "sess-1",
      cwd: tmp,
      repoRoot: null,
      access: "read",
      background: false,
      placement: "tab",
      keepOpen: false,
      model: { provider: "claude-bridge", model: "claude-opus-5-5", thinking: "low" },
      continueFrom: null,
      rex: null,
      status: "queued",
      waiting: null,
      sessionFile: null,
      diagnostic: null,
      createdAt: 1,
      finishedAt: null,
    };
    const inlineArgv = await buildChildArgv(
      run,
      "/ext/index.ts",
      "Check README.md",
      "/prev/session.jsonl",
    );
    expect(inlineArgv).toContain("--tools");
    expect(inlineArgv).toContain("read,grep,find,ls");
    expect(inlineArgv).toContain("--no-mcp");
    expect(inlineArgv).not.toContain("--no-extensions");
    expect(inlineArgv).toContain("--fork");
    expect(inlineArgv).toContain("/prev/session.jsonl");
    expect(inlineArgv.slice(-2)).toEqual(["--", "Check README.md"]);

    const inspectArgv = await buildChildArgv(
      { ...run, access: "inspect" },
      "/ext/index.ts",
      "Check git log",
    );
    expect(inspectArgv).toContain("--exclude-tools");
    expect(inspectArgv).toContain("edit,write");
    expect(inspectArgv).not.toContain("--no-mcp");

    const fileFallback = await buildChildArgv(run, "/ext/index.ts", "@weird-prefix");
    expect(fileFallback.at(-1)).toMatch(/^@.*task\.md$/);

    const slashFallback = await buildChildArgv(run, "/ext/index.ts", "/subagent-takeover");
    expect(slashFallback.at(-1)).toMatch(/^@.*task\.md$/);

    // Relative PI_SUBAGENTS_STATE_DIR is resolved to an absolute path for the child env.
    const prev = process.env.PI_SUBAGENTS_STATE_DIR;
    process.env.PI_SUBAGENTS_STATE_DIR = "./relative-state";
    try {
      const envArgv = await buildChildArgv(run, "/ext/index.ts", "hi");
      const stateArg = envArgv.find((a) => a.startsWith("PI_SUBAGENTS_STATE_DIR="));
      expect(stateArg).toMatch(/^PI_SUBAGENTS_STATE_DIR=\//);
    } finally {
      process.env.PI_SUBAGENTS_STATE_DIR = prev;
    }
  });

  it("enforces concurrency cap, including when maxConcurrent is lowered below active count", async () => {
    const gate = new ConcurrencyGate();
    const release1 = await gate.acquire(2);
    const release2 = await gate.acquire(2);
    let acquired = false;
    const queued = gate.acquire(1).then((rel) => {
      acquired = true;
      return rel;
    });
    release1();
    await new Promise((r) => setTimeout(r, 20));
    expect(acquired).toBe(false);
    release2();
    const release3 = await queued;
    expect(acquired).toBe(true);
    release3();

    const release4 = await gate.acquire(1);
    const ac = new AbortController();
    const aborted = gate.acquire(1, ac.signal);
    ac.abort();
    await expect(aborted).rejects.toThrow("Aborted while queued");

    // Slot handoff on release must transfer synchronously so a concurrent acquire cannot exceed maxConcurrent.
    let waiterWon = false;
    let snuckIn = false;
    const waiter = gate.acquire(1).then((rel) => {
      waiterWon = true;
      return rel;
    });
    release4();
    const contender = gate.acquire(1).then((rel) => {
      snuckIn = true;
      return rel;
    });
    const relWaiter = await waiter;
    expect(waiterWon).toBe(true);
    expect(snuckIn).toBe(false);
    relWaiter();
    (await contender)();
  });

  it("launches tab, split, float, and detached panes via user config placement", async () => {
    const log = join(tmp, "rex.log");
    process.env.PI_SUBAGENTS_REX = await createFakeRex(log, "complete");
    const gate = new ConcurrencyGate();
    const live = new Map<string, ActiveRun>();
    const reservedRepos = new Map<string, { id: string; label: string }>();
    await mkdir(join(tmp, "state"), { recursive: true });

    for (const placement of ["tab", "split", "float", "detached"] as const) {
      await writeFile(join(tmp, "state", "config.json"), JSON.stringify({ placement }));
      const handle = await launchSubagent({
        input: { task: "say hi", label: `p-${placement}`, background: true },
        ctx: fakeCtx(tmp),
        entry: "/ext/index.ts",
        events,
        gate,
        liveRuns: live,
        reservedRepos,
      });
      await writeResult({
        version: 2,
        runId: handle.run.id,
        outcome: "completed",
        assistantText: `ok ${placement}`,
        stopReason: "stop",
        reason: null,
        sessionFile: "/tmp/s.jsonl",
        model: handle.run.model,
        finishedAt: Date.now(),
      });
      const outcome = await handle.done;
      expect(outcome.run.status).toBe("completed");
      expect(outcome.run.sessionFile).toBe("/tmp/s.jsonl");
      expect(outcome.result?.assistantText).toBe(`ok ${placement}`);
    }

    const calls = await readFile(log, "utf8");
    expect(calls).toContain('"window","new"');
    expect(calls).toContain('"split"');
    expect(calls).toContain('"session.new_layer"');
    expect(calls).toContain('"session.detach_block"');
  });

  it.each([
    ["split", "narrow", "tab"],
    ["detached", "session.detach_block", "tab"],
    ["detached", "session.set_block_label", "detached"],
    ["float", "session.set_layer_state", "float"],
  ] as const)("persists the actual %s placement after %s", async (placement, fault, expected) => {
    process.env.PI_SUBAGENTS_REX = await createFakeRex(join(tmp, "rex.log"), "complete", fault);
    const handle = await launchSubagent({
      input: { task: "probe", placement, background: true },
      ctx: fakeCtx(tmp),
      entry: "/ext/index.ts",
      events,
      gate: new ConcurrencyGate(),
      liveRuns: new Map(),
      reservedRepos: new Map(),
    });
    await writeResult({
      version: 2,
      runId: handle.run.id,
      outcome: "completed",
      assistantText: "ok",
      stopReason: "stop",
      reason: null,
      sessionFile: null,
      model: handle.run.model,
      finishedAt: Date.now(),
    });
    const { run } = await handle.done;
    expect(run.status).toBe("completed");
    expect((await readRun(run.id)).placement).toBe(expected);
    expect(run.rex?.windowId === null).toBe(expected === "detached");
    if (placement === "float") expect(run.diagnostic).toContain("session.set_layer_state");
  });

  it("captures terminal tail when child crashes before writing a result", async () => {
    const log = join(tmp, "rex-crash.log");
    process.env.PI_SUBAGENTS_REX = await createFakeRex(log, "crash");
    const handle = await launchSubagent({
      input: { task: "boom", label: "crasher" },
      ctx: fakeCtx(tmp),
      entry: "/ext/index.ts",
      events,
      gate: new ConcurrencyGate(),
      liveRuns: new Map(),
      reservedRepos: new Map(),
    });
    const outcome = await handle.done;
    expect(outcome.run.status).toBe("failed");
    expect(outcome.run.diagnostic).toContain("invalid API key");
  });

  it("blocks duplicate parallel writers in the same repo, while allowing inspect and worktree runs", async () => {
    const repo = join(tmp, "repo");
    await mkdir(repo);
    execFileSync("git", ["-C", repo, "init", "-q", "-b", "main"]);
    execFileSync("git", ["-C", repo, "config", "user.email", "t@e.com"]);
    execFileSync("git", ["-C", repo, "config", "user.name", "T"]);
    execFileSync("git", ["-C", repo, "config", "commit.gpgsign", "false"]);
    await writeFile(join(repo, "a.txt"), "hi\n");
    execFileSync("git", ["-C", repo, "add", "."]);
    execFileSync("git", ["-C", repo, "commit", "-q", "-m", "init"]);

    const log = join(tmp, "rex-hold.log");
    process.env.PI_SUBAGENTS_REX = await createFakeRex(log, "hold");
    const gate = new ConcurrencyGate();
    const live = new Map<string, ActiveRun>();
    const reservedRepos = new Map<string, { id: string; label: string }>();

    // Parallel non-worktree writers in the same repo: exactly one succeeds, one is refused.
    const results = await Promise.allSettled([
      launchSubagent({
        input: { task: "edit 1", label: "w1", background: true },
        ctx: fakeCtx(repo),
        entry: "/ext/index.ts",
        events,
        gate,
        liveRuns: live,
        reservedRepos,
      }),
      launchSubagent({
        input: { task: "edit 2", label: "w2", background: true },
        ctx: fakeCtx(repo),
        entry: "/ext/index.ts",
        events,
        gate,
        liveRuns: live,
        reservedRepos,
      }),
    ]);
    const fulfilled = results.filter((r) => r.status === "fulfilled");
    const rejected = results.filter((r) => r.status === "rejected");
    expect(fulfilled).toHaveLength(1);
    expect(rejected).toHaveLength(1);
    expect(String(rejected[0]?.reason)).toContain("worktree: true");
    const first = fulfilled[0]?.value;
    if (!first) throw new Error("Expected one writer launch to succeed");

    // Parallel inspect subagents in the same repo succeed concurrently (needed for why/reflect).
    const inspector = await launchSubagent({
      input: { task: "check git log", label: "insp", access: "inspect", background: true },
      ctx: fakeCtx(repo),
      entry: "/ext/index.ts",
      events,
      gate,
      liveRuns: live,
      reservedRepos,
    });

    // Worktree writer in same repo succeeds concurrently.
    const second = await launchSubagent({
      input: { task: "edit 2", label: "w2", worktree: true, background: true },
      ctx: fakeCtx(repo),
      entry: "/ext/index.ts",
      events,
      gate,
      liveRuns: live,
      reservedRepos,
    });
    expect(second.run.worktree?.branch).toContain("subagent/w2-");

    // Detaching stops local watches cleanly without cancelling the run.
    inspector.detach();
    expect(live.has(inspector.run.id)).toBe(false);

    // Taking over first leaves it taken_over; cancelling second cancels cleanly.
    await markTakenOver(first.run.id);
    expect(await first.cancel()).toBe("taken_over");
    expect(await second.cancel()).toBe("cancelled");
    await Promise.all([first.done, second.done]);
    expect(reservedRepos.size).toBe(0);
  });

  it("resolves live Rex context via rex whoami without REX_SESSION and rejects missing session/remote", async () => {
    const log = join(tmp, "rex-whoami.log");
    process.env.PI_SUBAGENTS_REX = await createFakeRex(log, "complete");
    delete process.env.REX_SESSION;
    delete process.env.REX_BLOCK;

    const who = await requireLocalRex();
    expect(who).toEqual({
      sessionId: "session:parent",
      windowId: "win:parent",
      blockId: "block:parent",
    });

    const handle = await launchSubagent({
      input: { task: "say hi", label: "no-rex-session", placement: "split", background: true },
      ctx: fakeCtx(tmp),
      entry: "/ext/index.ts",
      events,
      gate: new ConcurrencyGate(),
      liveRuns: new Map(),
      reservedRepos: new Map(),
    });
    expect(handle.run.rex?.sessionId).toBe("session:parent");
    await writeResult({
      version: 2,
      runId: handle.run.id,
      outcome: "completed",
      assistantText: "ok",
      stopReason: "stop",
      reason: null,
      sessionFile: "/tmp/s.jsonl",
      model: handle.run.model,
      finishedAt: Date.now(),
    });
    await handle.done;

    const calls = await readFile(log, "utf8");
    expect(calls).toContain('"split","-s","session:parent","-b","block:parent"');

    // Rejects remote endpoint and missing session_id.
    const badRex = join(tmp, "bad-rex");
    await writeFile(
      badRex,
      `#!/usr/bin/env node
console.log(JSON.stringify({ endpoint: "tcp://127.0.0.1:9999", session_id: "session:parent" }));
`,
      { mode: 0o755 },
    );
    await chmod(badRex, 0o755);
    process.env.PI_SUBAGENTS_REX = badRex;
    await expect(requireLocalRex()).rejects.toThrow("local Rex");

    await writeFile(
      badRex,
      `#!/usr/bin/env node
console.log(JSON.stringify({ endpoint: "unix:/tmp/fake-rex.sock", session_id: null }));
`,
      { mode: 0o755 },
    );
    await expect(requireLocalRex()).rejects.toThrow("Rex session");
  });

  it("forwards PATH for every pane placement", async () => {
    const placements = ["tab", "split", "float", "detached"] as const;
    const uncovered: Exclude<Placement, (typeof placements)[number]> extends never ? true : never =
      true;
    expect(uncovered).toBe(true);

    const log = join(tmp, "rex-path.log");
    process.env.PI_SUBAGENTS_REX = await createFakeRex(log, "hold");
    const expected = (process.env.PATH ?? "").split(delimiter).filter(Boolean);
    expect(expected.length).toBeGreaterThan(0);

    for (const placement of placements) {
      await openPane({
        sessionId: "session:parent",
        parentBlockId: "block:parent",
        label: `p-${placement}`,
        cwd: tmp,
        placement,
        keepOpen: false,
        argv: ["/usr/bin/env", "pi"],
      });
    }

    const lines = (await readFile(log, "utf8"))
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as string[]);
    const cliSpawns = lines.filter(
      (args) => (args[0] === "window" && args[1] === "new") || args[0] === "split",
    );
    expect(cliSpawns).toHaveLength(3);
    for (const args of cliSpawns) {
      const envIdx = args.indexOf("--env");
      expect(envIdx).toBeGreaterThan(-1);
      expect(args[envIdx + 1]).toBe("PATH");
      expect(envIdx).toBeLessThan(args.indexOf("--"));
    }
    const layers = lines.filter((args) => args[0] === "api" && args[2] === "session.new_layer");
    expect(layers).toHaveLength(1);
    const payload = JSON.parse(layers[0]?.[3] ?? "{}") as {
      layout?: { block?: { options?: { path_prepend?: string[] } } };
    };
    expect(payload.layout?.block?.options?.path_prepend).toEqual(expected);
  });

  it("forwards PATH when every segment is empty", async () => {
    const log = join(tmp, "rex-empty-path.log");
    process.env.PI_SUBAGENTS_REX = await createFakeRex(log, "hold");

    const prevPath = process.env.PATH;
    process.env.PATH = delimiter;
    try {
      for (const placement of ["tab", "split", "detached"] as const) {
        await openPane({
          sessionId: "session:parent",
          parentBlockId: "block:parent",
          label: `p-empty-${placement}`,
          cwd: tmp,
          placement,
          keepOpen: false,
          argv: ["/usr/bin/env", "pi"],
        });
      }
    } finally {
      process.env.PATH = prevPath;
    }

    const lines = (await readFile(log, "utf8"))
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as string[]);
    const cliSpawns = lines.filter(
      (args) => (args[0] === "window" && args[1] === "new") || args[0] === "split",
    );
    expect(cliSpawns).toHaveLength(3);
    for (const args of cliSpawns) {
      const envIdx = args.indexOf("--env");
      expect(envIdx).toBeGreaterThan(-1);
      expect(args[envIdx + 1]).toBe("PATH");
      expect(envIdx).toBeLessThan(args.indexOf("--"));
    }
  });

  it("passes --provider and --model separately so colon-containing model IDs are preserved", async () => {
    for (const model of [
      { provider: "ollama", model: "qwen2.5-coder:32b", thinking: "low" as const },
      { provider: "openrouter", model: "deepseek/deepseek-r1:free", thinking: "medium" as const },
    ]) {
      const run: RunRecord = {
        version: 2,
        id: "aaaaaaaaaaaaaaaaaaaa",
        label: "colon-model",
        parentSessionId: "sess-1",
        cwd: tmp,
        repoRoot: null,
        access: "write",
        background: false,
        placement: "tab",
        keepOpen: false,
        model,
        continueFrom: null,
        rex: null,
        status: "queued",
        waiting: null,
        sessionFile: null,
        diagnostic: null,
        createdAt: 1,
        finishedAt: null,
      };
      const argv = await buildChildArgv(run, "/ext/index.ts", "check");
      const provIdx = argv.indexOf("--provider");
      const modelIdx = argv.indexOf("--model");
      expect(provIdx).toBeGreaterThan(-1);
      expect(modelIdx).toBeGreaterThan(-1);
      expect(argv[provIdx + 1]).toBe(model.provider);
      expect(argv[modelIdx + 1]).toBe(model.model);
    }
  });

  it("closes newly opened pane before worktree cleanup if writeRun fails after openPane", async () => {
    const repo = join(tmp, "repo-post-open");
    await mkdir(repo);
    execFileSync("git", ["-C", repo, "init", "-q", "-b", "main"]);
    execFileSync("git", ["-C", repo, "config", "user.email", "t@e.com"]);
    execFileSync("git", ["-C", repo, "config", "user.name", "T"]);
    await writeFile(join(repo, "a.txt"), "hi\n");
    execFileSync("git", ["-C", repo, "add", "."]);
    execFileSync("git", ["-C", repo, "commit", "-q", "-m", "init"]);

    const log = join(tmp, "rex-post-open.log");
    const runsDir = join(tmp, "state", "runs");
    const rexScript = join(tmp, "fake-rex-post-open");
    await writeFile(
      rexScript,
      `#!/usr/bin/env node
const fs = require("node:fs");
const path = require("node:path");
const args = process.argv.slice(2);
fs.appendFileSync(${JSON.stringify(log)}, JSON.stringify(args) + "\\n");
if (args[0] === "whoami") {
  console.log(JSON.stringify({ endpoint: "unix:/tmp/fake-rex.sock", session_id: "session:p", window_id: "win:p", block_id: "block:p" }));
  process.exit(0);
}
if (args[0] === "window" && args[1] === "new") {
  const runEnv = args.find((a) => a.startsWith("PI_SUBAGENTS_RUN_ID="));
  const runId = runEnv.split("=")[1];
  // Force the subsequent writeRun(run) rename(temp, run.json) to fail with EISDIR.
  const runJson = path.join(${JSON.stringify(runsDir)}, runId, "run.json");
  fs.unlinkSync(runJson);
  fs.mkdirSync(path.join(runJson, "trap"), { recursive: true });
  console.log(JSON.stringify({ window_id: "win:1", block_ids: ["blk:tab"] }));
  process.exit(0);
}
if (args[0] === "block" && args[1] === "inspect") {
  console.log(JSON.stringify({ session_id: args[3], block: { block_id: args[4], window_id: "win:1" } }));
  process.exit(0);
}
if (args[0] === "block" && args[1] === "call") {
  const closed = fs.existsSync(${JSON.stringify(join(tmp, "post-open-closed"))});
  console.log(JSON.stringify(closed ? { last_exit: { exit_code: 0 } } : { child: { pid: 999999 } }));
  process.exit(0);
}
if (args[0] === "block" && args[1] === "close") {
  const wtRoot = ${JSON.stringify(join(tmp, "repo-post-open.worktrees"))};
  const wtStillThere = fs.existsSync(wtRoot) && fs.readdirSync(wtRoot).length > 0;
  fs.writeFileSync(${JSON.stringify(join(tmp, "post-open-closed"))}, wtStillThere ? "wt-intact" : "wt-gone");
  process.exit(0);
}
console.log(JSON.stringify({}));
`,
      { mode: 0o755 },
    );
    await chmod(rexScript, 0o755);
    process.env.PI_SUBAGENTS_REX = rexScript;

    try {
      await expect(
        launchSubagent({
          input: { task: "edit", label: "fail-write", worktree: true, background: true },
          ctx: fakeCtx(repo),
          entry: "/ext/index.ts",
          events,
          gate: new ConcurrencyGate(),
          liveRuns: new Map(),
          reservedRepos: new Map(),
        }),
      ).rejects.toThrow();

      // block close must have happened while the worktree was still present, and worktree must be cleaned up afterward.
      expect(await readFile(join(tmp, "post-open-closed"), "utf8")).toBe("wt-intact");
      const wtRoot = join(tmp, "repo-post-open.worktrees");
      expect(
        existsSync(wtRoot) ? execFileSync("ls", [wtRoot], { encoding: "utf8" }).trim() : "",
      ).toBe("");
    } finally {
      // Restore permissions so afterEach cleanup can remove tmp.
      if (existsSync(runsDir)) {
        for (const entry of await (await import("node:fs/promises")).readdir(runsDir)) {
          await chmod(join(runsDir, entry), 0o700).catch(() => undefined);
        }
      }
    }
  });

  it("cancels newly opened pane if background launch signal aborts during openPane", async () => {
    const log = join(tmp, "rex-bg-abort.log");
    const marker = join(tmp, "open-started");
    const rexScript = join(tmp, "fake-rex-bg-abort");
    await writeFile(
      rexScript,
      `#!/usr/bin/env node
const fs = require("node:fs");
const args = process.argv.slice(2);
fs.appendFileSync(${JSON.stringify(log)}, JSON.stringify(args) + "\\n");
if (args[0] === "whoami") {
  console.log(JSON.stringify({ endpoint: "unix:/tmp/fake-rex.sock", session_id: "session:p", window_id: "win:p", block_id: "block:p" }));
  process.exit(0);
}
if (args[0] === "window" && args[1] === "new") {
  fs.writeFileSync(${JSON.stringify(marker)}, "1");
  setTimeout(() => {
    console.log(JSON.stringify({ window_id: "win:1", block_ids: ["blk:bg-abort"] }));
    process.exit(0);
  }, 120);
  return;
}
if (args[0] === "block" && args[1] === "inspect") {
  console.log(JSON.stringify({ session_id: args[3], block: { block_id: args[4], window_id: "win:1" } }));
  process.exit(0);
}
if (args[0] === "block" && args[1] === "call") {
  const closed = fs.existsSync(${JSON.stringify(join(tmp, "bg-abort-closed"))});
  console.log(JSON.stringify(closed ? { last_exit: { exit_code: 0 } } : { child: { pid: 999999 } }));
  process.exit(0);
}
if (args[0] === "block" && args[1] === "close") {
  fs.writeFileSync(${JSON.stringify(join(tmp, "bg-abort-closed"))}, "1");
  process.exit(0);
}
console.log(JSON.stringify({}));
`,
      { mode: 0o755 },
    );
    await chmod(rexScript, 0o755);
    process.env.PI_SUBAGENTS_REX = rexScript;

    const ac = new AbortController();
    const launchPromise = launchSubagent({
      input: { task: "bg task", label: "bg-abort", background: true },
      ctx: fakeCtx(tmp),
      entry: "/ext/index.ts",
      events,
      gate: new ConcurrencyGate(),
      liveRuns: new Map(),
      reservedRepos: new Map(),
      signal: ac.signal,
    });

    while (!existsSync(marker)) {
      await new Promise((r) => setTimeout(r, 10));
    }
    ac.abort();

    await expect(launchPromise).rejects.toThrow(/Abort/i);
    const calls = await readFile(log, "utf8");
    expect(calls).toContain('"block","close"');
  });

  it("signals the entire process group and waits for SIGKILL reap even when keepOpen is true", async () => {
    const grandchildPidFile = join(tmp, "grandchild.pid");
    // Spawn a detached parent that ignores SIGTERM and spawns a grandchild in the same process group.
    const child = spawn(
      process.execPath,
      [
        "-e",
        `const { spawn } = require("node:child_process");
         const fs = require("node:fs");
         process.on("SIGTERM", () => {});
         const gc = spawn(process.execPath, ["-e", "setInterval(() => {}, 60000)"], { stdio: "ignore" });
         fs.writeFileSync(${JSON.stringify(grandchildPidFile)}, String(gc.pid));
         setInterval(() => {}, 60000);`,
      ],
      { detached: true, stdio: "ignore" },
    );
    const childPid = child.pid;
    expect(childPid).toBeTypeOf("number");
    while (!existsSync(grandchildPidFile)) {
      await new Promise((r) => setTimeout(r, 10));
    }
    const grandchildPid = Number(await readFile(grandchildPidFile, "utf8"));

    try {
      const log = join(tmp, "rex-pgroup.log");
      const rexScript = join(tmp, "fake-rex-pgroup");
      await writeFile(
        rexScript,
        `#!/usr/bin/env node
const fs = require("node:fs");
const args = process.argv.slice(2);
fs.appendFileSync(${JSON.stringify(log)}, JSON.stringify(args) + "\\n");
if (args[0] === "whoami") {
  console.log(JSON.stringify({ endpoint: "unix:/tmp/fake-rex.sock", session_id: "session:p", window_id: "win:p", block_id: "block:p" }));
  process.exit(0);
}
if (args[0] === "events") { setInterval(() => {}, 60000); return; }
if (args[0] === "window" && args[1] === "new") {
  console.log(JSON.stringify({ window_id: "win:1", block_ids: ["blk:pg"] }));
  process.exit(0);
}
if (args[0] === "block" && args[1] === "inspect") {
  console.log(JSON.stringify({ session_id: args[3], block: { block_id: args[4], window_id: "win:1" } }));
  process.exit(0);
}
if (args[0] === "block" && args[1] === "call") {
  let alive = false;
  try {
    process.kill(${childPid}, 0);
    alive = true;
  } catch {}
  console.log(JSON.stringify(alive ? { child: { pid: ${childPid} } } : { last_exit: { exit_code: 137 } }));
  process.exit(0);
}
console.log(JSON.stringify({}));
`,
        { mode: 0o755 },
      );
      await chmod(rexScript, 0o755);
      process.env.PI_SUBAGENTS_REX = rexScript;
      await mkdir(join(tmp, "state"), { recursive: true });
      await writeFile(join(tmp, "state", "config.json"), JSON.stringify({ keepOpen: true }));

      const handle = await launchSubagent({
        input: { task: "hold", label: "pgroup", background: true },
        ctx: fakeCtx(tmp),
        entry: "/ext/index.ts",
        events,
        gate: new ConcurrencyGate(),
        liveRuns: new Map(),
        reservedRepos: new Map(),
      });

      const status = await handle.cancel();
      expect(status).toBe("cancelled");
      await handle.done;

      // Both parent and grandchild must be terminated.
      expect(() => process.kill(childPid ?? -1, 0)).toThrow();
      expect(() => process.kill(grandchildPid, 0)).toThrow();
    } finally {
      try {
        if (childPid) process.kill(-childPid, "SIGKILL");
      } catch {
        // Already exited.
      }
      try {
        process.kill(grandchildPid, "SIGKILL");
      } catch {
        // Already exited.
      }
    }
  }, 15_000);

  it("preserves completed result.json when racing cancel and suppresses quit reason on cancelled runs", async () => {
    const log = join(tmp, "rex-race.log");
    process.env.PI_SUBAGENTS_REX = await createFakeRex(log, "hold");

    const handle = await launchSubagent({
      input: { task: "work", label: "racer", background: true },
      ctx: fakeCtx(tmp),
      entry: "/ext/index.ts",
      events,
      gate: new ConcurrencyGate(),
      liveRuns: new Map(),
      reservedRepos: new Map(),
    });
    await writeResult({
      version: 2,
      runId: handle.run.id,
      outcome: "completed",
      assistantText: "Finished right before cancel",
      stopReason: "stop",
      reason: null,
      sessionFile: "/tmp/s.jsonl",
      model: handle.run.model,
      finishedAt: Date.now(),
    });

    const outcomeStatus = await handle.cancel();
    expect(outcomeStatus).toBe("completed");
    const outcome = await handle.done;
    expect(outcome.run.status).toBe("completed");
    expect(outcome.result?.assistantText).toBe("Finished right before cancel");

    const formatted = formatRunResult(
      { ...handle.run, status: "cancelled" },
      {
        version: 2,
        runId: handle.run.id,
        outcome: "failed",
        assistantText: "",
        stopReason: null,
        reason: "Child quit before settlement",
        sessionFile: "/tmp/s.jsonl",
        model: handle.run.model,
        finishedAt: Date.now(),
      },
    );
    expect(formatted).not.toContain("Reason: Child quit before settlement");
  });

  it("fails cleanly with diagnostic when result.json is corrupt", async () => {
    const log = join(tmp, "rex-corrupt.log");
    process.env.PI_SUBAGENTS_REX = await createFakeRex(log, "hold");

    const handle = await launchSubagent({
      input: { task: "corrupt", label: "bad-json", background: true },
      ctx: fakeCtx(tmp),
      entry: "/ext/index.ts",
      events,
      gate: new ConcurrencyGate(),
      liveRuns: new Map(),
      reservedRepos: new Map(),
    });

    await writeFile(runPaths(handle.run.id).result, "{corrupt json");
    const outcome = await handle.done;
    expect(outcome.run.status).toBe("failed");
    expect(outcome.run.diagnostic).toContain("Corrupt result.json");
    expect((await readRun(handle.run.id)).status).toBe("failed");
  });

  it.each(["original", "continued"])("validates and reuses a %s worktree", async (kind) => {
    const repo = join(tmp, "repo-cont");
    await mkdir(repo);
    execFileSync("git", ["-C", repo, "init", "-q", "-b", "main"]);
    execFileSync("git", ["-C", repo, "config", "user.email", "t@e.com"]);
    execFileSync("git", ["-C", repo, "config", "user.name", "T"]);
    await writeFile(join(repo, "a.txt"), "hi\n");
    execFileSync("git", ["-C", repo, "add", "."]);
    execFileSync("git", ["-C", repo, "commit", "-q", "-m", "init"]);

    const log = join(tmp, "rex-cont.log");
    process.env.PI_SUBAGENTS_REX = await createFakeRex(log, "complete");

    // 1) Missing sessionFile on disk must reject BEFORE spawning Rex.
    const missingId = "1234567890abcdef1234";
    await writeRun({
      version: 2,
      id: missingId,
      label: "missing-sess",
      parentSessionId: "parent-sess-1",
      cwd: repo,
      repoRoot: repo,
      access: "write",
      background: false,
      placement: "tab",
      keepOpen: false,
      model: { provider: "anthropic", model: "claude-sonnet-4-5", thinking: "low" },
      continueFrom: null,
      rex: null,
      status: "completed",
      waiting: null,
      sessionFile: join(tmp, "deleted-session.jsonl"),
      diagnostic: null,
      createdAt: 10,
      finishedAt: 20,
    });
    await expect(
      launchSubagent({
        input: { task: "follow up", continueFrom: missingId },
        ctx: fakeCtx(repo),
        entry: "/ext/index.ts",
        events,
        gate: new ConcurrencyGate(),
        liveRuns: new Map(),
        reservedRepos: new Map(),
      }),
    ).rejects.toThrow(/session/i);
    const logAfterMissing = existsSync(log) ? await readFile(log, "utf8") : "";
    expect(logAfterMissing).not.toContain('"window","new"');

    // 2) Continuing from a kept worktree run defaults cwd to that kept worktree and surfaces it.
    const wtPath = join(tmp, "repo-cont.worktrees", "prev-wt");
    execFileSync("git", ["-C", repo, "worktree", "add", "-q", "-b", "subagent/prev-wt", wtPath]);
    const sessionFile = join(tmp, "prev-session.jsonl");
    await writeFile(sessionFile, "{}\n");
    const wtRunId = "abcdef1234567890abcd";
    await writeRun({
      version: 2,
      id: wtRunId,
      label: "prev-wt",
      parentSessionId: "parent-sess-1",
      cwd: wtPath,
      repoRoot: wtPath,
      access: "write",
      background: false,
      placement: "tab",
      keepOpen: false,
      model: { provider: "anthropic", model: "claude-sonnet-4-5", thinking: "low" },
      continueFrom: null,
      ...(kind === "continued"
        ? { continuedWorktree: { path: wtPath, branch: "subagent/prev-wt" } }
        : {
            worktree: {
              path: wtPath,
              branch: "subagent/prev-wt",
              base: "HEAD",
              repository: repo,
              keptReason: "unmerged commits on branch",
            },
          }),
      rex: null,
      status: "completed",
      waiting: null,
      sessionFile,
      diagnostic: null,
      createdAt: 10,
      finishedAt: 20,
    });

    const contHandle = await launchSubagent({
      input: { task: "continue in wt", continueFrom: wtRunId, background: true },
      ctx: fakeCtx(repo),
      entry: "/ext/index.ts",
      events,
      gate: new ConcurrencyGate(),
      liveRuns: new Map(),
      reservedRepos: new Map(),
    });
    expect(contHandle.run.cwd).toBe(wtPath);
    await writeResult({
      version: 2,
      runId: contHandle.run.id,
      outcome: "completed",
      assistantText: "continued ok",
      stopReason: "stop",
      reason: null,
      sessionFile: "/tmp/s2.jsonl",
      model: contHandle.run.model,
      finishedAt: Date.now(),
    });
    const contOutcome = await contHandle.done;
    const formatted = formatRunResult(contOutcome.run, contOutcome.result);
    expect(formatted).toContain(wtPath);
    expect(formatted).toContain("subagent/prev-wt");
  });

  it("sanitizes multiline labels and reports creating worktree / queued stages", async () => {
    const repo = join(tmp, "repo-stages");
    await mkdir(repo);
    execFileSync("git", ["-C", repo, "init", "-q", "-b", "main"]);
    execFileSync("git", ["-C", repo, "config", "user.email", "t@e.com"]);
    execFileSync("git", ["-C", repo, "config", "user.name", "T"]);
    await writeFile(join(repo, "a.txt"), "hi\n");
    execFileSync("git", ["-C", repo, "add", "."]);
    execFileSync("git", ["-C", repo, "commit", "-q", "-m", "init"]);

    const log = join(tmp, "rex-stages.log");
    process.env.PI_SUBAGENTS_REX = await createFakeRex(log, "hold");
    await mkdir(join(tmp, "state"), { recursive: true });
    await writeFile(join(tmp, "state", "config.json"), JSON.stringify({ maxConcurrent: 1 }));

    const gate = new ConcurrencyGate();
    const liveRuns = new Map<string, ActiveRun>();
    const reservedRepos = new Map<string, { id: string; label: string }>();

    const first = await launchSubagent({
      input: { task: "hold 1", label: "first\nline\ttwo", background: true },
      ctx: fakeCtx(tmp),
      entry: "/ext/index.ts",
      events,
      gate,
      liveRuns,
      reservedRepos,
    });
    expect(first.run.label).toBe("first line two");

    const stages: string[] = [];
    const secondPromise = launchSubagent({
      input: { task: "hold 2", label: "wt-queued", worktree: true, background: true },
      ctx: fakeCtx(repo),
      entry: "/ext/index.ts",
      events,
      gate,
      liveRuns,
      reservedRepos,
      onStage: (info) => stages.push(info.stage),
    });

    while (!stages.includes("queued…")) {
      await new Promise((r) => setTimeout(r, 10));
    }
    expect(stages[0]).toBe("creating worktree…");
    expect(stages).toContain("queued…");

    // Release slot so second completes launch, then cancel both cleanly.
    const closedFile = join(tmp, "closed-hold.txt");
    await writeFile(closedFile, "1");
    await first.cancel();
    const second = await secondPromise;
    await second.cancel();
    await Promise.all([first.done, second.done]);
  });

  it("finalizes immediately without a 3s exit wait when result.keptOpenForFocus is true", async () => {
    const log = join(tmp, "rex-kept-focus.log");
    process.env.PI_SUBAGENTS_REX = await createFakeRex(log, "hold");

    const handle = await launchSubagent({
      input: { task: "quick check", label: "focused-child", background: true },
      ctx: fakeCtx(tmp),
      entry: "/ext/index.ts",
      events,
      gate: new ConcurrencyGate(),
      liveRuns: new Map(),
      reservedRepos: new Map(),
    });

    const start = Date.now();
    await writeResult({
      version: 2,
      runId: handle.run.id,
      outcome: "completed",
      assistantText: "kept open answer",
      stopReason: "stop",
      reason: null,
      sessionFile: "/tmp/kept.jsonl",
      model: handle.run.model,
      keptOpenForFocus: true,
      finishedAt: Date.now(),
    });
    const outcome = await handle.done;
    const elapsedMs = Date.now() - start;

    expect(outcome.run.status).toBe("completed");
    expect(outcome.result?.keptOpenForFocus).toBe(true);
    expect(outcome.result?.assistantText).toBe("kept open answer");
    // Must not spend 3 seconds polling observeProcess when keptOpenForFocus is true.
    expect(elapsedMs).toBeLessThan(1_500);
  });

  it("moves new tabs adjacent to parentWindowId, guards splits, minimizes floats, and expands drawers on focus", async () => {
    const makeLayoutRex = async (
      name: string,
      opts: {
        logPath: string;
        size?: { columns: number; rows: number };
        view: unknown;
        newWindowId?: string;
      },
    ) => {
      const script = join(tmp, name);
      await writeFile(
        script,
        `#!/usr/bin/env node
const fs = require("node:fs");
const args = process.argv.slice(2);
fs.appendFileSync(${JSON.stringify(opts.logPath)}, JSON.stringify(args) + "\\n");
if (args[0] === "window" && args[1] === "new") {
  console.log(JSON.stringify({ window_id: ${JSON.stringify(opts.newWindowId ?? "win:new")}, block_ids: ["blk:newtab"] }));
  process.exit(0);
}
if (args[0] === "split") {
  console.log(JSON.stringify({ block_ids: ["blk:newsplit"] }));
  process.exit(0);
}
if (args[0] === "block" && args[1] === "inspect") {
  console.log(JSON.stringify({ session_id: args[3], block: { block_id: args[4], window_id: "win:parent" } }));
  process.exit(0);
}
if (args[0] === "block" && args[1] === "call" && args[6] === "size") {
  console.log(JSON.stringify(${JSON.stringify(opts.size ?? {})}));
  process.exit(0);
}
if (args[0] === "api" && args[1] === "call" && args[2] === "session.view") {
  console.log(JSON.stringify(${JSON.stringify(opts.view)}));
  process.exit(0);
}
if (args[0] === "api" && args[1] === "call" && args[2] === "session.new_layer") {
  console.log(JSON.stringify({ layer_id: "layer:float1", block_ids: ["blk:newfloat"] }));
  process.exit(0);
}
console.log(JSON.stringify({ ok: true }));
`,
        { mode: 0o755 },
      );
      await chmod(script, 0o755);
      return script;
    };

    const readCalls = async (logPath: string) =>
      (await readFile(logPath, "utf8"))
        .trim()
        .split("\n")
        .filter(Boolean)
        .map((line) => JSON.parse(line) as string[]);

    // 1. Adjacent tab moves before the window immediately after parentWindowId.
    const tabLog = join(tmp, "rex-tab-adj.log");
    process.env.PI_SUBAGENTS_REX = await makeLayoutRex("rex-tab-adj", {
      logPath: tabLog,
      view: {
        active_window_id: "win:parent",
        windows: [
          { window_id: "win:parent", focused_block_id: "blk:parent", layers: [] },
          { window_id: "win:other", layers: [] },
          { window_id: "win:new", layers: [] },
        ],
      },
    });
    await openPane({
      sessionId: "session:1",
      parentWindowId: "win:parent",
      label: "adj-tab",
      cwd: tmp,
      placement: "tab",
      keepOpen: false,
      argv: ["/usr/bin/env", "pi"],
    });
    const tabCalls = await readCalls(tabLog);
    const moveCall = tabCalls.find((a) => a[0] === "api" && a[2] === "session.move_window");
    expect(moveCall).toBeDefined();
    expect(JSON.parse(moveCall?.[3] ?? "{}")).toEqual({
      session_id: "session:1",
      window_id: "win:new",
      before_window_id: "win:other",
    });

    // 2. Split falls back to adjacent tab when parent pane is narrower than 120 columns.
    const narrowLog = join(tmp, "rex-narrow.log");
    process.env.PI_SUBAGENTS_REX = await makeLayoutRex("rex-narrow", {
      logPath: narrowLog,
      size: { columns: 100, rows: 40 },
      view: {
        active_window_id: "win:parent",
        windows: [
          {
            window_id: "win:parent",
            layers: [{ layer_id: "l1", kind: "tiled", blocks: [{ block_id: "blk:parent" }] }],
          },
          { window_id: "win:other", layers: [] },
          { window_id: "win:new", layers: [] },
        ],
      },
    });
    const narrowLoc = await openPane({
      sessionId: "session:1",
      parentWindowId: "win:parent",
      parentBlockId: "blk:parent",
      label: "narrow-split",
      cwd: tmp,
      placement: "split",
      keepOpen: false,
      argv: ["/usr/bin/env", "pi"],
    });
    expect(narrowLoc.blockId).toBe("blk:newtab");
    const narrowCalls = await readCalls(narrowLog);
    expect(narrowCalls.some((a) => a[0] === "split")).toBe(false);
    expect(narrowCalls.some((a) => a[0] === "window" && a[1] === "new")).toBe(true);
    expect(narrowCalls.some((a) => a[2] === "session.move_window")).toBe(true);

    // 3. Split falls back to adjacent tab when parent window already has >= 3 tiled blocks.
    const crowdedLog = join(tmp, "rex-crowded.log");
    process.env.PI_SUBAGENTS_REX = await makeLayoutRex("rex-crowded", {
      logPath: crowdedLog,
      size: { columns: 200, rows: 50 },
      view: {
        active_window_id: "win:parent",
        windows: [
          {
            window_id: "win:parent",
            layers: [
              {
                layer_id: "l1",
                kind: "tiled",
                blocks: [{ block_id: "blk:parent" }, { block_id: "blk:2" }, { block_id: "blk:3" }],
              },
            ],
          },
          { window_id: "win:other", layers: [] },
          { window_id: "win:new", layers: [] },
        ],
      },
    });
    const crowdedLoc = await openPane({
      sessionId: "session:1",
      parentWindowId: "win:parent",
      parentBlockId: "blk:parent",
      label: "crowded-split",
      cwd: tmp,
      placement: "split",
      keepOpen: false,
      argv: ["/usr/bin/env", "pi"],
    });
    expect(crowdedLoc.blockId).toBe("blk:newtab");
    const crowdedCalls = await readCalls(crowdedLog);
    expect(crowdedCalls.some((a) => a[0] === "split")).toBe(false);
    expect(crowdedCalls.some((a) => a[2] === "session.move_window")).toBe(true);

    // 4. Float starts minimized via session.set_layer_state and returns layerId.
    const floatLog = join(tmp, "rex-float-min.log");
    process.env.PI_SUBAGENTS_REX = await makeLayoutRex("rex-float-min", {
      logPath: floatLog,
      view: {
        active_window_id: "win:parent",
        windows: [
          {
            window_id: "win:parent",
            focused_block_id: "blk:parent",
            layers: [{ layer_id: "l1", kind: "tiled", blocks: [{ block_id: "blk:parent" }] }],
          },
        ],
      },
    });
    const floatLoc = await openPane({
      sessionId: "session:1",
      parentWindowId: "win:parent",
      parentBlockId: "blk:parent",
      label: "quiet-float",
      cwd: tmp,
      placement: "float",
      keepOpen: false,
      argv: ["/usr/bin/env", "pi"],
    });
    expect(floatLoc).toEqual({
      sessionId: "session:1",
      windowId: "win:parent",
      blockId: "blk:newfloat",
      layerId: "layer:float1",
    });
    const floatCalls = await readCalls(floatLog);
    const minCall = floatCalls.find((a) => a[0] === "api" && a[2] === "session.set_layer_state");
    expect(minCall).toBeDefined();
    expect(JSON.parse(minCall?.[3] ?? "{}")).toEqual({
      session_id: "session:1",
      layer_id: "layer:float1",
      state: "minimized",
    });

    // 5. Float opens a second minimized floating layer when one already exists in parent window.
    const existingFloatLog = join(tmp, "rex-float-exists.log");
    process.env.PI_SUBAGENTS_REX = await makeLayoutRex("rex-float-exists", {
      logPath: existingFloatLog,
      view: {
        active_window_id: "win:parent",
        windows: [
          {
            window_id: "win:parent",
            focused_block_id: "blk:float0",
            layers: [
              { layer_id: "l1", kind: "tiled", blocks: [{ block_id: "blk:parent" }] },
              {
                layer_id: "layer:float0",
                kind: "floating",
                state: "minimized",
                blocks: [{ block_id: "blk:float0" }],
              },
            ],
          },
          { window_id: "win:other", layers: [] },
          { window_id: "win:new", layers: [] },
        ],
      },
    });
    const secondFloatLoc = await openPane({
      sessionId: "session:1",
      parentWindowId: "win:parent",
      parentBlockId: "blk:parent",
      label: "second-float",
      cwd: tmp,
      placement: "float",
      keepOpen: false,
      argv: ["/usr/bin/env", "pi"],
    });
    expect(secondFloatLoc).toEqual({
      sessionId: "session:1",
      windowId: "win:parent",
      blockId: "blk:newfloat",
      layerId: "layer:float1",
    });
    expect("placement" in secondFloatLoc).toBe(false);
    const existingFloatCalls = await readCalls(existingFloatLog);
    expect(existingFloatCalls.some((a) => a[2] === "session.new_layer")).toBe(true);
    expect(existingFloatCalls.some((a) => a[0] === "window" && a[1] === "new")).toBe(false);
    const secondMinCall = existingFloatCalls.find(
      (a) => a[0] === "api" && a[2] === "session.set_layer_state",
    );
    expect(secondMinCall).toBeDefined();
    expect(JSON.parse(secondMinCall?.[3] ?? "{}")).toEqual({
      session_id: "session:1",
      layer_id: "layer:float1",
      state: "minimized",
    });

    // Minimized floating block is NOT considered focused even if focused_block_id matches.
    expect(
      await isBlockFocused({
        sessionId: "session:1",
        windowId: "win:parent",
        blockId: "blk:float0",
      }),
    ).toBe(false);

    // focusBlock expands a minimized floating layer before focusing it.
    const callsBeforeFocus = await readCalls(existingFloatLog);
    await focusBlock({
      sessionId: "session:1",
      windowId: "win:parent",
      blockId: "blk:float0",
    });
    const focusCalls = (await readCalls(existingFloatLog)).slice(callsBeforeFocus.length);
    const expandIdx = focusCalls.findIndex(
      (a) => a[0] === "api" && a[2] === "session.set_layer_state",
    );
    const focusIdx = focusCalls.findIndex((a) => a[0] === "api" && a[2] === "session.focus_block");
    expect(expandIdx).toBeGreaterThan(-1);
    expect(focusIdx).toBeGreaterThan(expandIdx);
    expect(JSON.parse(focusCalls[expandIdx]?.[3] ?? "{}")).toEqual({
      session_id: "session:1",
      layer_id: "layer:float0",
      state: "normal",
      focus: true,
    });
  });

  it("awaits in-flight finalize() from cancel() instead of returning stale running status", async () => {
    const log = join(tmp, "rex-race.log");
    process.env.PI_SUBAGENTS_REX = await createFakeRex(log, "hold");

    const id = "99999999999999999999";
    const run: RunRecord = {
      version: 2,
      id,
      label: "racer",
      parentSessionId: "parent-sess-1",
      cwd: tmp,
      repoRoot: null,
      access: "write",
      background: true,
      placement: "tab",
      keepOpen: false,
      model: { provider: "anthropic", model: "claude-sonnet-4-5", thinking: "low" },
      continueFrom: null,
      rex: { sessionId: "session:parent", windowId: "win:1", blockId: "blk:race" },
      status: "running",
      waiting: null,
      sessionFile: null,
      diagnostic: null,
      createdAt: Date.now(),
      finishedAt: null,
    };
    await writeRun(run);

    let raceCancelPromise: Promise<RunRecord["status"]> | undefined;
    let handle!: ActiveRun;
    handle = attachToRun({
      run,
      events,
      liveRuns: new Map(),
      releaseSlot: () => {
        // Invoked synchronously inside finalize() while run.status is still "running".
        expect(run.status).toBe("running");
        raceCancelPromise = handle.cancel();
      },
    });

    await markTakenOver(id);
    // Trigger checkDiskAndProcess via child_exited event as well in case fs.watch is coalesced.
    events.changes.emit("blk:race", {
      sessionId: "session:parent",
      blockId: "blk:race",
      name: "child_exited",
      payload: {},
    });

    const outcome = await handle.done;
    expect(outcome.run.status).toBe("taken_over");
    expect(raceCancelPromise).toBeDefined();
    expect(await raceCancelPromise).toBe("taken_over");
    expect(await handle.cancel()).toBe("taken_over");
    expect((await readRun(id)).status).toBe("taken_over");
  });
});
