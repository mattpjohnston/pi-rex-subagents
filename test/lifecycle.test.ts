import { chmod, mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type {
  ExtensionAPI,
  ExtensionContext,
  ToolDefinition,
} from "@earendil-works/pi-coding-agent";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import registerExtension from "../src/index.ts";
import { readRun, writeResult, writeRun, type RunRecord } from "../src/store.ts";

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

function createHarness() {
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
      sentMessages.push({ message, options });
    },
    appendEntry: (customType: string, data: unknown) => {
      appendedEntries.push({ customType, data });
    },
  } as unknown as ExtensionAPI;

  const notify = vi.fn();
  const setWidget = vi.fn();
  const branch: unknown[] = [];
  let idle = false;

  const ctx = {
    cwd: tmp,
    hasUI: true,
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
  it("reconciles stale/crashed non-background runs on session_start while keeping live ones", async () => {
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
});
