import { execFileSync } from "node:child_process";
import { access, chmod, mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type {
  ExtensionAPI,
  ExtensionContext,
  ToolDefinition,
} from "@earendil-works/pi-coding-agent";
import { afterEach, assert, beforeEach, describe, expect, it, vi } from "vitest";
import registerExtension from "../src/index.ts";
import { RESULTS_TYPE } from "../src/launch.ts";
import { readRun, runPaths, writeResult, writeRun, type RunRecord } from "../src/store.ts";
import { createWorktree } from "../src/worktree.ts";

let tmp: string;
let prevEnv: Record<string, string | undefined>;

function makeRun(id: string, overrides: Partial<RunRecord> = {}): RunRecord {
  return {
    version: 2,
    id,
    label: `run-${id.slice(0, 4)}`,
    parentSessionId: "parent-sess-1",
    cwd: tmp,
    repoRoot: null,
    access: "write",
    background: false,
    placement: "tab",
    keepOpen: false,
    model: { provider: "anthropic", model: "claude-sonnet-4-5", thinking: "low" },
    continueFrom: null,
    rex: { sessionId: "session:p", windowId: "win:1", blockId: `blk:${id.slice(0, 6)}` },
    status: "running",
    waiting: null,
    sessionFile: null,
    diagnostic: null,
    createdAt: 100,
    finishedAt: null,
    ...overrides,
  };
}

async function createRepo() {
  const repo = join(tmp, "repo-wt-cmd");
  await mkdir(repo);
  execFileSync("git", ["-C", repo, "init", "-q", "-b", "main"]);
  execFileSync("git", ["-C", repo, "config", "user.email", "t@e.com"]);
  execFileSync("git", ["-C", repo, "config", "user.name", "T"]);
  await writeFile(join(repo, "a.txt"), "hi\n");
  execFileSync("git", ["-C", repo, "add", "."]);
  execFileSync("git", ["-C", repo, "commit", "-q", "-m", "init"]);
  return repo;
}

function createHarness(mode: ExtensionContext["mode"] = "rpc") {
  const handlers = new Map<
    string,
    ((event: unknown, ctx: ExtensionContext) => Promise<unknown>)[]
  >();
  const tools = new Map<string, ToolDefinition>();
  const commands = new Map<
    string,
    { handler: (args: string, ctx: ExtensionContext) => Promise<void> }
  >();
  const eventBus = new Map<string, Set<(data: unknown) => void>>();
  const sentMessages: { message: unknown; options: unknown }[] = [];
  const appendedEntries: { customType: string; data: unknown }[] = [];
  let sendMessageImpl: ((message: unknown, options: unknown) => void) | undefined;
  const branch: unknown[] = [];

  const pi = {
    events: {
      on: (channel: string, fn: (data: unknown) => void) => {
        const set = eventBus.get(channel) ?? new Set();
        set.add(fn);
        eventBus.set(channel, set);
        return () => set.delete(fn);
      },
      emit: (channel: string, data: unknown) => {
        for (const fn of eventBus.get(channel) ?? []) fn(data);
      },
    },
    on: (name: string, fn: (event: unknown, ctx: ExtensionContext) => Promise<unknown>) => {
      const list = handlers.get(name) ?? [];
      list.push(fn);
      handlers.set(name, list);
      return () => undefined;
    },
    registerMessageRenderer: () => undefined,
    registerTool: (def: ToolDefinition) => {
      tools.set(def.name, def);
    },
    registerCommand: (
      name: string,
      def: { handler: (args: string, ctx: ExtensionContext) => Promise<void> },
    ) => {
      commands.set(name, def);
    },
    sendMessage: (message: unknown, options: unknown) => {
      if (sendMessageImpl) sendMessageImpl(message, options);
      sentMessages.push({ message, options });
      const msg = message as { customType?: string; details?: unknown };
      branch.push({ type: "custom_message", customType: msg.customType, details: msg.details });
    },
    appendEntry: (customType: string, data: unknown) => {
      appendedEntries.push({ customType, data });
      branch.push({ type: "custom", customType, data });
    },
  } as unknown as ExtensionAPI;

  const notify = vi.fn();
  const setWidget = vi.fn();
  let idle = false;

  const ctx = {
    cwd: tmp,
    hasUI: true,
    mode,
    isIdle: () => idle,
    model: { provider: "anthropic", id: "claude-sonnet-4-5" },
    thinkingLevel: "low",
    modelRegistry: {
      find: (provider: string, id: string) =>
        provider === "anthropic" && id === "claude-sonnet-4-5"
          ? {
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
            }
          : undefined,
    },
    sessionManager: {
      getSessionId: () => "parent-sess-1",
      getBranch: () => branch,
    },
    ui: { notify, setWidget },
  } as unknown as ExtensionContext;

  const emit = async (name: string, event: unknown) => {
    let last: unknown;
    for (const fn of handlers.get(name) ?? []) {
      last = await fn(event, ctx);
    }
    return last;
  };

  return {
    pi,
    tools,
    commands,
    ctx,
    notify,
    setWidget,
    sentMessages,
    appendedEntries,
    branch,
    setIdle: (v: boolean) => {
      idle = v;
    },
    setSendMessageImpl: (fn: ((message: unknown, options: unknown) => void) | undefined) => {
      sendMessageImpl = fn;
    },
    emit,
  };
}

beforeEach(async () => {
  tmp = await realpath(await mkdtemp(join(tmpdir(), "pirs-life-")));
  prevEnv = {
    PI_SUBAGENTS_STATE_DIR: process.env.PI_SUBAGENTS_STATE_DIR,
    PI_SUBAGENTS_REX: process.env.PI_SUBAGENTS_REX,
    PI_SUBAGENTS_PI: process.env.PI_SUBAGENTS_PI,
    PI_SUBAGENTS_RUN_ID: process.env.PI_SUBAGENTS_RUN_ID,
  };
  const fakePi = join(tmp, "fake-pi");
  await writeFile(fakePi, "#!/bin/sh\nexit 0\n", { mode: 0o755 });
  await chmod(fakePi, 0o755);
  process.env.PI_SUBAGENTS_STATE_DIR = join(tmp, "state");
  process.env.PI_SUBAGENTS_PI = fakePi;
  delete process.env.PI_SUBAGENTS_RUN_ID;
});

afterEach(async () => {
  for (const [k, v] of Object.entries(prevEnv)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  await rm(tmp, { recursive: true, force: true });
});

describe("lifecycle & cancel reporting", () => {
  async function useReconcileRex() {
    const rexScript = join(tmp, "fake-rex-reconcile");
    await writeFile(
      rexScript,
      `#!/usr/bin/env node
const args = process.argv.slice(2);
if (args[0] === "block" && args[1] === "inspect") {
  console.log(JSON.stringify({ session_id: args[3], block: { block_id: args[4], window_id: "win:1" } }));
  process.exit(0);
}
if (args[0] === "block" && args[1] === "call") {
  const blockId = args[5];
  if (blockId === "blk:live00") {
    console.log(JSON.stringify({ child: { pid: 999999 } }));
  } else {
    console.log(JSON.stringify({ last_exit: { exit_code: 1 } }));
  }
  process.exit(0);
}
if (args[0] === "capture") {
  console.log("Crashed during startup");
  process.exit(0);
}
console.log(JSON.stringify({}));
`,
      { mode: 0o755 },
    );
    await chmod(rexScript, 0o755);
    process.env.PI_SUBAGENTS_REX = rexScript;
  }

  it("reconciles stale/crashed non-background runs on session_start while keeping live ones", async () => {
    await useReconcileRex();
    const deadRunning = makeRun("aaaaaaaaaaaaaaaaaaaa", {
      rex: { sessionId: "session:p", windowId: "win:1", blockId: "blk:dead00" },
      status: "running",
    });
    const deadWithResult = makeRun("bbbbbbbbbbbbbbbbbbbb", {
      rex: { sessionId: "session:p", windowId: "win:1", blockId: "blk:res000" },
      status: "running",
    });
    const staleQueued = makeRun("cccccccccccccccccccc", {
      rex: null,
      status: "queued",
    });
    const stillLive = makeRun("dddddddddddddddddddd", {
      rex: { sessionId: "session:p", windowId: "win:1", blockId: "blk:live00" },
      status: "running",
    });

    await writeRun(deadRunning);
    await writeRun(deadWithResult);
    await writeResult({
      version: 2,
      runId: deadWithResult.id,
      outcome: "completed",
      assistantText: "Recovered answer",
      stopReason: "stop",
      reason: null,
      sessionFile: "/tmp/recovered.jsonl",
      model: deadWithResult.model,
      finishedAt: 200,
    });
    await writeRun(staleQueued);
    await writeRun(stillLive);

    const h = createHarness();
    await registerExtension(h.pi);
    await h.emit("session_start", { type: "session_start", reason: "startup" });

    expect((await readRun(deadRunning.id)).status).toBe("failed");
    expect((await readRun(deadRunning.id)).diagnostic).toContain("Crashed during startup");
    expect((await readRun(deadWithResult.id)).status).toBe("completed");
    expect((await readRun(deadWithResult.id)).sessionFile).toBe("/tmp/recovered.jsonl");
    expect((await readRun(staleQueued.id)).status).toBe("failed");
    expect((await readRun(stillLive.id)).status).toBe("running");

    await h.emit("session_shutdown", { type: "session_shutdown", reason: "reload" });
  });

  it("recovers a focused foreground answer while its child and clean worktree remain open", async () => {
    await useReconcileRex();
    const repo = await createRepo();
    const id = "11111111111111110001";
    const { cwd, worktree } = await createWorktree(repo, repo, "focused", id);
    const run = makeRun(id, {
      cwd,
      worktree,
      repoRoot: worktree.path,
      rex: { sessionId: "session:p", windowId: "win:1", blockId: "blk:live00" },
      waiting: { kind: "input", title: "Answer", since: 150 },
    });
    const result = {
      version: 2,
      runId: id,
      outcome: "completed",
      assistantText: "done",
      stopReason: "stop",
      reason: null,
      sessionFile: "/tmp/focused.jsonl",
      model: { ...run.model, model: "changed" },
      keptOpenForFocus: true,
      finishedAt: Date.now(),
    } as const;
    await writeRun(run);
    await writeResult(result);
    const other = makeRun("22222222222222220002", {
      parentSessionId: "other-parent",
      rex: run.rex,
    });
    await writeRun(other);
    await writeResult({ ...result, runId: other.id });
    const h = createHarness();
    await registerExtension(h.pi);
    await h.emit("session_start", { type: "session_start", reason: "resume" });
    expect(await readRun(id)).toMatchObject({
      status: "completed",
      keptOpenForFocus: true,
      waiting: null,
      sessionFile: result.sessionFile,
      model: result.model,
      finishedAt: result.finishedAt,
      worktree: { keptReason: "pane kept open (focused)" },
    });
    await access(worktree.path);
    expect(await readRun(other.id)).toEqual(other);
    await h.emit("session_shutdown", { type: "session_shutdown", reason: "reload" });
  });

  it("finalizes orphaned queued background worktrees only for this parent", async () => {
    const repo = await createRepo();
    const id = "11111111111111110001";
    const { cwd, worktree } = await createWorktree(repo, repo, "queued", id);
    const run = makeRun(id, {
      cwd,
      worktree,
      repoRoot: worktree.path,
      background: true,
      status: "queued",
      rex: null,
      waiting: { kind: "input", title: "Answer", since: 150 },
    });
    await writeRun(run);
    const other = makeRun("22222222222222220002", {
      parentSessionId: "other-parent",
      background: true,
      status: "queued",
      rex: null,
    });
    await writeRun(other);
    const h = createHarness();
    await registerExtension(h.pi);
    await h.emit("session_start", { type: "session_start", reason: "startup" });
    expect(await readRun(id)).toMatchObject({
      status: "failed",
      diagnostic: "Parent exited before launch",
      waiting: null,
      worktree: { removedAt: expect.any(Number) },
    });
    await expect(access(worktree.path)).rejects.toMatchObject({ code: "ENOENT" });
    expect(await readRun(other.id)).toEqual(other);
    await h.emit("session_shutdown", { type: "session_shutdown", reason: "reload" });
  });

  async function finish(id: string, outcome: "completed" | "failed" = "completed") {
    const run = makeRun(id, { background: true, status: outcome, finishedAt: Date.now() });
    await writeRun(run);
    await writeResult({
      version: 2,
      runId: id,
      outcome,
      assistantText: "full answer " + id,
      stopReason: "stop",
      reason: outcome === "failed" ? "quota exceeded" : null,
      sessionFile: null,
      model: run.model,
      finishedAt: Date.now(),
    });
  }

  it("lets an explicit wait claim only its own answers before Pi saves the tool result", async () => {
    const h = createHarness();
    await registerExtension(h.pi);
    const id = "aaaaaaaaaaaaaaaaaaaa";
    const other = "bbbbbbbbbbbbbbbbbbbb";
    await finish(id);
    await finish(other);
    const wait = h.tools
      .get("subagent_control")
      ?.execute("wait", { operation: "wait", runId: id }, undefined, undefined, h.ctx as never);
    const boundary = await h.emit("turn_end", { outcome: "completed", entries: [] });
    expect((await wait)?.details).toMatchObject({ runIds: [id] });
    expect(boundary).toMatchObject({ entries: [{ details: { runIds: [other] } }] });
    expect(
      await h.emit("agent_before_settle", { outcome: "completed", entries: [] }),
    ).toBeUndefined();
    h.setIdle(true);
    await h.emit("agent_settled", { aborted: false });
    expect(h.sentMessages).toEqual([]);
  });

  it("does not wake again while a sent message is still absent from the branch", async () => {
    const h = createHarness();
    await registerExtension(h.pi);
    h.setIdle(true);
    await finish("aaaaaaaaaaaaaaaaaaaa");
    await h.emit("agent_settled", { aborted: false });
    expect(h.sentMessages).toMatchObject([{ options: { triggerTurn: true } }]);
    h.branch.length = 0;
    await h.emit("agent_settled", { aborted: false });
    expect(h.sentMessages).toHaveLength(1);
  });

  it("delivers silent successes without waking and keeps failures visible at either boundary", async () => {
    const h = createHarness();
    await mkdir(join(tmp, "state"));
    await writeFile(
      join(tmp, "state", "config.json"),
      JSON.stringify({ piAutoWake: false, piNotifications: "silent" }),
    );
    await registerExtension(h.pi);
    h.setIdle(true);
    await h.emit("session_start", { reason: "startup" });
    await finish("aaaaaaaaaaaaaaaaaaaa");
    await h.emit("agent_settled", { aborted: false });
    expect(h.sentMessages).toMatchObject([
      {
        message: { display: false, content: expect.stringContaining("full answer") },
        options: { triggerTurn: false },
      },
    ]);
    h.setIdle(false);
    for (const [event, id, outcome] of [
      ["turn_end", "bbbbbbbbbbbbbbbbbbbb", "completed"],
      ["agent_before_settle", "cccccccccccccccccccc", "failed"],
    ] as const) {
      await finish(id, outcome);
      const proposal = await h.emit(event, {
        outcome: "completed",
        entries: [{ type: "custom", customType: "other" }],
      });
      expect(proposal).toMatchObject({
        entries: [
          { customType: "other" },
          { display: outcome === "failed", content: expect.stringContaining("full answer " + id) },
        ],
      });
      expect(proposal).not.toHaveProperty("continue", true);
    }
  });

  it("keeps unreadable answers visible even when a run was marked completed", async () => {
    const h = createHarness();
    const id = "aaaaaaaaaaaaaaaaaaaa";
    await finish(id);
    await rm(runPaths(id).result);
    await writeFile(
      join(tmp, "state", "config.json"),
      JSON.stringify({ piNotifications: "silent" }),
    );
    await registerExtension(h.pi);
    await h.emit("session_start", { reason: "startup" });
    expect(h.sentMessages).toMatchObject([
      { message: { display: true, content: expect.stringContaining("Missing result") } },
    ]);
  });

  it("appends startup, resume and reload results quietly even in full mode", async () => {
    const h = createHarness();
    await mkdir(join(tmp, "state"));
    await writeFile(join(tmp, "state", "config.json"), JSON.stringify({ piNotifications: "full" }));
    await registerExtension(h.pi);
    h.setIdle(true);
    for (const [i, reason] of ["startup", "resume", "reload"].entries()) {
      await finish(String(i).repeat(20));
      await h.emit("session_start", { reason });
      expect(h.sentMessages[i]).toMatchObject({
        message: {
          display: true,
          details: { full: true },
          content: expect.stringContaining("full answer"),
        },
        options: { triggerTurn: false },
      });
    }
    expect(h.sentMessages).toHaveLength(3);
  });

  it("shows waiting runs first in a single active widget line", async () => {
    await useReconcileRex();
    const h = createHarness("tui");
    await registerExtension(h.pi);
    const rex = { sessionId: "session:p", windowId: "win:1", blockId: "blk:live00" };
    await writeRun(makeRun("aaaaaaaaaaaaaaaaaaaa", { background: true, rex }));
    await writeRun(
      makeRun("bbbbbbbbbbbbbbbbbbbb", {
        background: true,
        rex,
        waiting: { kind: "input", title: "Confirm?", since: 1 },
      }),
    );
    await h.emit("session_start", { reason: "startup" });
    const widget = h.setWidget.mock.lastCall?.[1] as () => { render(width: number): string[] };
    await h.emit("session_shutdown", { reason: "reload" });
    expect(widget().render(80)).toEqual([expect.stringMatching(/2 active.*1 waiting.*run-bbbb/)]);
    const narrow = widget().render(32);
    expect(narrow).toHaveLength(1);
    expect(narrow[0]?.length).toBeLessThanOrEqual(32);
  });

  it("returns completed answers around a wait error and leaves the unread result pending", async () => {
    const ids = ["aaaaaaaaaaaaaaaaaaaa", "bbbbbbbbbbbbbbbbbbbb", "cccccccccccccccccccc"] as const;
    for (const id of ids) {
      const run = makeRun(id, { background: true, status: "completed", finishedAt: Date.now() });
      await writeRun(run);
      await writeResult({
        version: 2,
        runId: id,
        outcome: "completed",
        assistantText: "answer-" + id,
        stopReason: "stop",
        reason: null,
        sessionFile: null,
        model: run.model,
        finishedAt: Date.now(),
      });
    }
    const [first, broken, last] = ids;
    await writeFile(runPaths(broken).result, "{");
    const h = createHarness();
    await registerExtension(h.pi);
    const reply = await h.tools
      .get("subagent_control")
      ?.execute(
        "wait-error",
        { operation: "wait", runIds: ids, timeoutSeconds: 1 },
        undefined,
        undefined,
        h.ctx as never,
      );
    const text = reply?.content.map((part) => ("text" in part ? part.text : "")).join("\n");
    expect(text).toContain("answer-" + first);
    expect(text).toContain("answer-" + last);
    expect(text).toContain("wait error");
    expect(text).toContain(broken);
    expect(text).not.toContain("Still running");
    expect(reply?.details).toMatchObject({ runIds: [first, last], failedReads: [broken] });
    h.branch.push({
      type: "message",
      message: { role: "toolResult", toolName: "subagent_control", details: reply?.details },
    });
    expect(await h.emit("turn_end", { entries: [], outcome: "completed" })).toMatchObject({
      entries: [
        {
          details: { runIds: [broken] },
          content: expect.stringContaining(runPaths(broken).result),
        },
      ],
    });
  });

  it("reports actual cancel outcome in subagent_control and /subagents cancel when cancel fails or races", async () => {
    const rexScript = join(tmp, "fake-rex-stubborn");
    await writeFile(
      rexScript,
      `#!/usr/bin/env node
const args = process.argv.slice(2);
if (args[0] === "whoami") {
  console.log(JSON.stringify({ endpoint: "unix:/tmp/fake.sock", session_id: "session:p", window_id: "win:p", block_id: "blk:p" }));
  process.exit(0);
}
if (args[0] === "events") { setInterval(() => {}, 60000); return; }
if (args[0] === "window" && args[1] === "new") {
  console.log(JSON.stringify({ window_id: "win:1", block_ids: ["blk:stubborn"] }));
  process.exit(0);
}
if (args[0] === "block" && args[1] === "inspect") {
  console.log(JSON.stringify({ session_id: args[3], block: { block_id: args[4], window_id: "win:1" } }));
  process.exit(0);
}
if (args[0] === "block" && args[1] === "call") {
  // Always report unknown so cancel cannot confirm process exit.
  console.log(JSON.stringify({}));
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

    const h = createHarness();
    await registerExtension(h.pi);
    await h.emit("session_start", { type: "session_start", reason: "startup" });

    const subagentTool = h.tools.get("subagent");
    const controlTool = h.tools.get("subagent_control");
    expect(subagentTool).toBeDefined();
    expect(controlTool).toBeDefined();

    const started = await subagentTool?.execute(
      "call-1",
      { task: "hold", label: "stubborn", background: true },
      undefined,
      undefined,
      h.ctx as never,
    );
    const runId = (started?.details as { runId: string } | undefined)?.runId ?? "";
    expect(runId).not.toBe("");

    const ctrlReply = await controlTool?.execute(
      "call-2",
      { operation: "cancel", runId },
      undefined,
      undefined,
      h.ctx as never,
    );
    const ctrlText = ctrlReply?.content.map((c) => ("text" in c ? c.text : "")).join("\n") ?? "";
    expect(ctrlText).not.toContain("Cancelled");
    expect(ctrlText).toContain("running");

    h.notify.mockClear();
    await h.commands.get("subagents")?.handler("cancel stubborn", h.ctx);
    expect(h.notify).toHaveBeenCalled();
    const notifyMsg = String(h.notify.mock.calls[0]?.[0] ?? "");
    expect(notifyMsg).not.toContain("Cancelled");
    expect(notifyMsg).toContain("running");

    // Clean up by writing result so shutdown doesn't stall.
    await writeResult({
      version: 2,
      runId,
      outcome: "completed",
      assistantText: "done",
      stopReason: "stop",
      reason: null,
      sessionFile: "/tmp/s.jsonl",
      model: { provider: "anthropic", model: "claude-sonnet-4-5", thinking: "low" },
      finishedAt: Date.now(),
    });
    await h.emit("session_shutdown", { type: "session_shutdown", reason: "reload" });
  });

  it("serializes inflightDeliveries.clear() inside deliveryQueue and recovers from failed sendMessage", async () => {
    const run = makeRun("aaaaaaaaaaaaaaaaaaaa", {
      background: true,
      status: "completed",
      finishedAt: Date.now(),
    });
    await writeRun(run);
    await writeResult({
      version: 2,
      runId: run.id,
      outcome: "completed",
      assistantText: "bg result",
      stopReason: "stop",
      reason: null,
      sessionFile: "/tmp/s.jsonl",
      model: run.model,
      finishedAt: Date.now(),
    });

    const h = createHarness();
    await registerExtension(h.pi);

    // First delivery attempt fails in sendMessage; must NOT leave runId stuck in inflightDeliveries.
    let failOnce = true;
    h.setSendMessageImpl(() => {
      if (failOnce) {
        failOnce = false;
        throw new Error("transient send failure");
      }
    });
    await expect(
      h.emit("session_start", { type: "session_start", reason: "startup" }),
    ).rejects.toThrow("transient send failure");
    expect(h.sentMessages).toHaveLength(0);

    // Retry on turn_end succeeds (not stuck in inflightDeliveries after failed sendMessage).
    h.setSendMessageImpl(undefined);
    const retryTurn = await h.emit("turn_end", {
      type: "turn_end",
      outcome: "completed",
      entries: [],
    });
    expect(retryTurn).toMatchObject({ continue: true });

    // Now test concurrent delivery + agent_settled on a second run without double delivery.
    const run2 = makeRun("bbbbbbbbbbbbbbbbbbbb", {
      background: true,
      status: "completed",
      finishedAt: Date.now(),
    });
    await writeRun(run2);
    await writeResult({
      version: 2,
      runId: run2.id,
      outcome: "completed",
      assistantText: "bg result 2",
      stopReason: "stop",
      reason: null,
      sessionFile: "/tmp/s2.jsonl",
      model: run2.model,
      finishedAt: Date.now(),
    });

    const p1 = h.emit("session_start", { type: "session_start", reason: "resume" });
    const p2 = h.emit("agent_settled", { type: "agent_settled", aborted: false });
    await Promise.all([p1, p2]);
    expect(h.sentMessages).toHaveLength(1);
    const delivered2 = h.sentMessages.filter((m) =>
      ((m.message as { details?: { runIds?: string[] } }).details?.runIds ?? []).includes(run2.id),
    );
    expect(delivered2).toHaveLength(1);

    await h.emit("session_shutdown", { type: "session_shutdown", reason: "reload" });
  });

  it("delivers all overflow batches without stranding and distinguishes overflowed vs still-running in wait", async () => {
    const prevCoalesce = process.env.PI_SUBAGENTS_COALESCE_MS;
    process.env.PI_SUBAGENTS_COALESCE_MS = "10";
    try {
      // Create 260 finished runs with long labels so packBatchResults hits DEFAULT_MAX_BYTES and splits batches.
      const baseTime = Date.now();
      const finishedIds: string[] = [];
      await Promise.all(
        Array.from({ length: 260 }, async (_, idx) => {
          const id = idx.toString(16).padStart(20, "0");
          finishedIds.push(id);
          const run = makeRun(id, {
            label: `${"lbl-".repeat(25)}${idx}`,
            background: true,
            status: "completed",
            createdAt: baseTime - 1000 + idx,
            finishedAt: baseTime - 500 + idx,
          });
          await writeRun(run);
          await writeResult({
            version: 2,
            runId: id,
            outcome: "completed",
            assistantText: `ok ${idx}`,
            stopReason: "stop",
            reason: null,
            sessionFile: `/tmp/s-${idx}.jsonl`,
            model: run.model,
            finishedAt: baseTime - 500 + idx,
          });
        }),
      );

      // Also add 1 genuinely running run.
      const liveId = "ffffffffffffffffffff";
      await writeRun(
        makeRun(liveId, {
          label: "still-going",
          background: true,
          status: "running",
          rex: null,
        }),
      );

      const h = createHarness();
      await registerExtension(h.pi);
      const controlTool = h.tools.get("subagent_control");
      expect(controlTool).toBeDefined();

      // subagent_control(wait) with short timeout must distinguish finished-but-overflowed runs
      // from genuinely still-running runs.
      const waitReply = await controlTool?.execute(
        "wait-overflow",
        { operation: "wait", runIds: [...finishedIds.slice(0, 259), liveId], timeoutSeconds: 1 },
        undefined,
        undefined,
        h.ctx as never,
      );
      const waitText = waitReply?.content.map((c) => ("text" in c ? c.text : "")).join("\n") ?? "";
      expect(waitText).toContain(`Still running: ${liveId}`);
      expect(waitText).not.toContain(`Still running: ${finishedIds[258]}`);
      expect(waitText).toMatch(/omitted|overflow/i);

      // Now verify idle delivery schedules overflow batches automatically instead of stranding them.
      await rm(join(tmp, "state", "runs", liveId), { recursive: true, force: true });
      const overflow = await h.emit("turn_end", { outcome: "completed", entries: [] });
      assert.isDefined(waitReply);
      const returned = (waitReply.details as { runIds: string[] }).runIds;
      expect(overflow).toMatchObject({
        entries: [{ details: { runIds: finishedIds.filter((id) => !returned.includes(id)) } }],
      });
      // A fresh process without any persisted wait result must recover the whole backlog.
      const fresh = createHarness();
      await registerExtension(fresh.pi);
      fresh.setIdle(true);
      await fresh.emit("session_start", { type: "session_start", reason: "startup" });
      const deliveredIds = () =>
        new Set(
          fresh.sentMessages.flatMap(
            (m) => (m.message as { details?: { runIds?: string[] } }).details?.runIds ?? [],
          ),
        );
      const deadline = Date.now() + 2_000;
      while (deliveredIds().size < 260 && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 20));
      }
      expect(deliveredIds().size).toBe(260);
      expect(fresh.sentMessages.length).toBeGreaterThan(1);

      expect(
        fresh.sentMessages.every(
          (m) => (m.options as { triggerTurn: boolean }).triggerTurn === false,
        ),
      ).toBe(true);
      await fresh.emit("session_shutdown", { type: "session_shutdown", reason: "reload" });
    } finally {
      if (prevCoalesce === undefined) delete process.env.PI_SUBAGENTS_COALESCE_MS;
      else process.env.PI_SUBAGENTS_COALESCE_MS = prevCoalesce;
    }
  });

  it("suppresses post-cancel delivery in turn_end and avoids waking idle Pi on /subagents cancel", async () => {
    const rexScript = join(tmp, "fake-rex-cancel-quiet");
    const closedFlag = join(tmp, "quiet-closed");
    await writeFile(
      rexScript,
      `#!/usr/bin/env node
const fs = require("node:fs");
const args = process.argv.slice(2);
if (args[0] === "whoami") {
  console.log(JSON.stringify({ endpoint: "unix:/tmp/fake.sock", session_id: "session:p", window_id: "win:p", block_id: "blk:p" }));
  process.exit(0);
}
if (args[0] === "events") { setInterval(() => {}, 60000); return; }
if (args[0] === "window" && args[1] === "new") {
  console.log(JSON.stringify({ window_id: "win:1", block_ids: ["blk:q"] }));
  process.exit(0);
}
if (args[0] === "block" && args[1] === "inspect") {
  console.log(JSON.stringify({ session_id: args[3], block: { block_id: args[4], window_id: "win:1" } }));
  process.exit(0);
}
if (args[0] === "block" && args[1] === "call") {
  const closed = fs.existsSync(${JSON.stringify(closedFlag)});
  console.log(JSON.stringify(closed ? { last_exit: { exit_code: 0 } } : { child: { pid: 999999 } }));
  process.exit(0);
}
if (args[0] === "block" && args[1] === "close") {
  fs.writeFileSync(${JSON.stringify(closedFlag)}, "1");
  process.exit(0);
}
console.log(JSON.stringify({}));
`,
      { mode: 0o755 },
    );
    await chmod(rexScript, 0o755);
    process.env.PI_SUBAGENTS_REX = rexScript;

    const prevCoalesce = process.env.PI_SUBAGENTS_COALESCE_MS;
    process.env.PI_SUBAGENTS_COALESCE_MS = "10";
    try {
      const h = createHarness();
      await registerExtension(h.pi);
      await h.emit("session_start", { type: "session_start", reason: "startup" });

      const subagentTool = h.tools.get("subagent");
      const controlTool = h.tools.get("subagent_control");
      const started = await subagentTool?.execute(
        "c1",
        { task: "hold", label: "tool-cancel", background: true },
        undefined,
        undefined,
        h.ctx as never,
      );
      const runId1 = (started?.details as { runId: string } | undefined)?.runId ?? "";

      const cancelRes = await controlTool?.execute(
        "c2",
        { operation: "cancel", runId: runId1 },
        undefined,
        undefined,
        h.ctx as never,
      );
      expect((cancelRes?.details as { runIds?: string[] } | undefined)?.runIds).toEqual([runId1]);
      // Simulate Pi recording the toolResult on the branch.
      h.branch.push({
        type: "message",
        message: { role: "toolResult", toolName: "subagent_control", details: cancelRes?.details },
      });

      const turnRes = await h.emit("turn_end", {
        type: "turn_end",
        outcome: "completed",
        entries: [],
      });
      expect(turnRes).toBeUndefined();

      // Now test user-initiated /subagents cancel while idle: must NOT wake Pi with triggerTurn: true.
      await rm(closedFlag, { force: true });
      h.setIdle(true);
      const started2 = await subagentTool?.execute(
        "c3",
        { task: "hold 2", label: "user-cancel", background: true },
        undefined,
        undefined,
        h.ctx as never,
      );
      const runId2 = (started2?.details as { runId: string } | undefined)?.runId ?? "";
      expect(runId2).not.toBe("");

      await h.commands.get("subagents")?.handler("cancel user-cancel", h.ctx);
      await new Promise((r) => setTimeout(r, 50));
      expect(h.sentMessages).toHaveLength(0);
      expect(h.appendedEntries.some((e) => e.customType !== RESULTS_TYPE)).toBe(true);

      await h.emit("session_shutdown", { type: "session_shutdown", reason: "reload" });
    } finally {
      if (prevCoalesce === undefined) delete process.env.PI_SUBAGENTS_COALESCE_MS;
      else process.env.PI_SUBAGENTS_COALESCE_MS = prevCoalesce;
    }
  });

  it("/subagents worktrees checks live Rex processes instead of treating exited taken_over runs as running", async () => {
    const repo = await createRepo();
    const deadWt = await createWorktree(repo, repo, "exited-wt", "11111111111111110001");
    const liveWt = await createWorktree(repo, repo, "live-wt", "22222222222222220002");

    const rexScript = join(tmp, "fake-rex-wt-cmd");
    await writeFile(
      rexScript,
      `#!/usr/bin/env node
const args = process.argv.slice(2);
if (args[0] === "block" && args[1] === "inspect") {
  console.log(JSON.stringify({ session_id: args[3], block: { block_id: args[4], window_id: "win:1" } }));
  process.exit(0);
}
if (args[0] === "block" && args[1] === "call") {
  const blockId = args[5];
  console.log(JSON.stringify(blockId === "blk:live" ? { child: { pid: 999999 } } : { last_exit: { exit_code: 0 } }));
  process.exit(0);
}
console.log(JSON.stringify({}));
`,
      { mode: 0o755 },
    );
    await chmod(rexScript, 0o755);
    process.env.PI_SUBAGENTS_REX = rexScript;

    await writeRun(
      makeRun("11111111111111110001", {
        label: "exited-wt",
        cwd: deadWt.cwd,
        repoRoot: deadWt.worktree.path,
        worktree: deadWt.worktree,
        rex: { sessionId: "session:p", windowId: "win:1", blockId: "blk:dead" },
        status: "taken_over",
        finishedAt: 200,
      }),
    );
    await writeRun(
      makeRun("22222222222222220002", {
        label: "live-wt",
        cwd: liveWt.cwd,
        repoRoot: liveWt.worktree.path,
        worktree: liveWt.worktree,
        rex: { sessionId: "session:p", windowId: "win:1", blockId: "blk:live" },
        status: "taken_over",
        finishedAt: 200,
      }),
    );

    const h = createHarness();
    await registerExtension(h.pi);
    const cmdCtx = { ...h.ctx, cwd: repo, hasUI: false } as unknown as ExtensionContext;
    await h.commands.get("subagents")?.handler("worktrees", cmdCtx);

    const notice = String(h.notify.mock.calls[0]?.[0] ?? "");
    expect(notice).toContain(`${deadWt.worktree.branch} (clean)`);
    expect(notice).toContain(`${liveWt.worktree.branch} (running)`);
  });
});
