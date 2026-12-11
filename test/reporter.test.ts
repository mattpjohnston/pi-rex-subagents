import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  ProjectTrustStore,
  type ExtensionAPI,
  type ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { registerReporter, TrustStatus } from "../src/reporter.ts";
import { isTakenOver, readResult, writeRun, type RunRecord } from "../src/store.ts";

let dir: string;
let agentDir: string;
let prevState: string | undefined;
let prevAgentDir: string | undefined;
let prevRunId: string | undefined;
let prevRex: string | undefined;

function sampleRun(id: string): RunRecord {
  return {
    version: 2,
    id,
    label: "worker",
    parentSessionId: "sess-1",
    cwd: "/tmp",
    repoRoot: null,
    access: "write",
    background: false,
    placement: "tab",
    keepOpen: false,
    model: { provider: "anthropic", model: "claude-sonnet-4-5", thinking: "low" },
    continueFrom: null,
    rex: null,
    status: "running",
    waiting: null,
    sessionFile: null,
    diagnostic: null,
    createdAt: 100,
    finishedAt: null,
  };
}

function fakePi() {
  const handlers = new Map<string, (...args: unknown[]) => unknown>();
  const commands = new Map<
    string,
    { handler: (args: string, ctx: ExtensionContext) => Promise<void> }
  >();
  const pi = {
    on: (name: string, fn: (...args: unknown[]) => unknown) => {
      handlers.set(name, fn);
      return () => handlers.delete(name);
    },
    registerCommand: (
      name: string,
      def: { handler: (args: string, ctx: ExtensionContext) => Promise<void> },
    ) => {
      commands.set(name, def);
    },
    getThinkingLevel: () => "low" as const,
  } as unknown as ExtensionAPI;

  const shutdown = vi.fn();
  const notify = vi.fn();
  const ctx = {
    hasUI: true,
    model: { provider: "anthropic", id: "claude-sonnet-4-5" },
    sessionManager: {
      getSessionFile: () => "/tmp/child-session.jsonl",
      getBranch: () => [
        {
          type: "message",
          message: {
            role: "assistant",
            stopReason: "stop",
            content: [{ type: "text", text: "Finished task." }],
          },
        },
      ],
    },
    ui: { notify },
    shutdown,
  } as unknown as ExtensionContext;

  return { pi, handlers, commands, ctx, shutdown, notify };
}

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "pirs-rep-"));
  agentDir = join(dir, "agent");
  await mkdir(agentDir, { recursive: true });
  prevState = process.env.PI_SUBAGENTS_STATE_DIR;
  prevAgentDir = process.env.PI_CODING_AGENT_DIR;
  prevRunId = process.env.PI_SUBAGENTS_RUN_ID;
  prevRex = process.env.PI_SUBAGENTS_REX;
  process.env.PI_SUBAGENTS_STATE_DIR = join(dir, "state");
  process.env.PI_CODING_AGENT_DIR = agentDir;
  // Isolate reporter tests from any live Rex server on PATH unless a test overrides it.
  process.env.PI_SUBAGENTS_REX = join(dir, "no-rex");
});

afterEach(async () => {
  vi.useRealTimers();
  if (prevState === undefined) delete process.env.PI_SUBAGENTS_STATE_DIR;
  else process.env.PI_SUBAGENTS_STATE_DIR = prevState;
  if (prevAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
  else process.env.PI_CODING_AGENT_DIR = prevAgentDir;
  if (prevRunId === undefined) delete process.env.PI_SUBAGENTS_RUN_ID;
  else process.env.PI_SUBAGENTS_RUN_ID = prevRunId;
  if (prevRex === undefined) delete process.env.PI_SUBAGENTS_REX;
  else process.env.PI_SUBAGENTS_REX = prevRex;
  await rm(dir, { recursive: true, force: true });
});

describe("reporter", () => {
  it("writes result.json and shuts down on agent_settled", async () => {
    const run = sampleRun("aaaaaaaaaaaaaaaaaaaa");
    await writeRun(run);
    const { pi, handlers, ctx, shutdown } = fakePi();
    registerReporter(pi, run);

    await handlers.get("agent_settled")?.({ type: "agent_settled", aborted: false }, ctx);
    const result = await readResult(run.id);
    expect(result).toMatchObject({
      outcome: "completed",
      assistantText: "Finished task.",
      sessionFile: "/tmp/child-session.jsonl",
    });
    expect(shutdown).toHaveBeenCalledTimes(1);
  });

  it("stops reporting and stays open after /subagent-takeover", async () => {
    const run = sampleRun("bbbbbbbbbbbbbbbbbbbb");
    await writeRun(run);
    const { pi, handlers, commands, ctx, shutdown } = fakePi();
    registerReporter(pi, run);

    await commands.get("subagent-takeover")?.handler("", ctx);
    expect(await isTakenOver(run.id)).toBe(true);

    await handlers.get("agent_settled")?.({ type: "agent_settled", aborted: false }, ctx);
    expect(await readResult(run.id)).toBeNull();
    expect(shutdown).not.toHaveBeenCalled();
  });

  it("writes a failed result on unexpected quit before settlement", async () => {
    const run = sampleRun("cccccccccccccccccccc");
    await writeRun(run);
    const { pi, handlers, ctx } = fakePi();
    registerReporter(pi, run);

    await handlers.get("session_shutdown")?.({ type: "session_shutdown", reason: "quit" }, ctx);
    const result = await readResult(run.id);
    expect(result?.outcome).toBe("failed");
    expect(result?.reason).toContain("quit");
  });

  it("emits OSC 7501 blocked status for project_trust and clears on end", () => {
    vi.useFakeTimers();
    const writes: string[] = [];
    const trust = new TrustStatus((seq) => writes.push(seq));

    trust.prompt();
    expect(writes).toEqual([]);
    vi.advanceTimersByTime(500);
    expect(writes).toHaveLength(1);
    expect(writes[0]).toContain("state=blocked:app=pi:kind=permission");

    trust.end();
    expect(writes).toHaveLength(2);
    expect(writes[1]).toContain("state=idle:app=pi");
  });

  it("suppresses OSC 7501 project_trust alert for already-trusted or non-ask repos", async () => {
    vi.useFakeTimers();
    const project = join(dir, "trusted-project");
    await mkdir(join(project, ".pi"), { recursive: true });
    new ProjectTrustStore(agentDir).set(project, true);

    const writes: string[] = [];
    const run = sampleRun("dddddddddddddddddddd");
    await writeRun(run);
    const { pi, handlers, ctx } = fakePi();
    registerReporter(pi, run, (seq) => writes.push(seq));

    await handlers.get("project_trust")?.(
      { type: "project_trust", cwd: project },
      {
        ...ctx,
        hasUI: true,
      },
    );
    vi.advanceTimersByTime(1000);
    expect(writes).toEqual([]);

    // Untrusted repo with hasUI: true still emits blocked after 500ms.
    const untrusted = join(dir, "untrusted-project");
    await mkdir(join(untrusted, ".pi"), { recursive: true });
    await handlers.get("project_trust")?.(
      { type: "project_trust", cwd: untrusted },
      {
        ...ctx,
        hasUI: true,
      },
    );
    vi.advanceTimersByTime(500);
    expect(writes).toHaveLength(1);
    expect(writes[0]).toContain("state=blocked");

    // Non-interactive (hasUI: false) or defaultProjectTrust: "always" never emits blocked.
    await handlers.get("session_start")?.({ type: "session_start", reason: "startup" }, ctx);
    await writeFile(
      join(agentDir, "settings.json"),
      JSON.stringify({ defaultProjectTrust: "always" }),
    );
    await handlers.get("project_trust")?.(
      { type: "project_trust", cwd: untrusted },
      {
        ...ctx,
        hasUI: true,
      },
    );
    vi.advanceTimersByTime(1000);
    expect(writes).toHaveLength(2); // only the idle from session_start
  });

  it("detaches and clears PI_SUBAGENTS_RUN_ID on /new or /resume without reporting back", async () => {
    for (const reason of ["new", "resume"] as const) {
      const id = reason === "new" ? "eeeeeeeeeeeeeeeeeeee" : "ffffffffffffffffffff";
      const run = sampleRun(id);
      await writeRun(run);
      process.env.PI_SUBAGENTS_RUN_ID = id;
      const { pi, handlers, ctx, shutdown } = fakePi();
      registerReporter(pi, run);

      await handlers.get("session_shutdown")?.({ type: "session_shutdown", reason }, ctx);
      expect(process.env.PI_SUBAGENTS_RUN_ID).toBeUndefined();
      expect(await isTakenOver(id)).toBe(true);

      await handlers.get("agent_settled")?.({ type: "agent_settled", aborted: false }, ctx);
      expect(await readResult(id)).toBeNull();
      expect(shutdown).not.toHaveBeenCalled();
    }

    // /reload keeps reporting active.
    const reloadId = "12121212121212121212";
    const reloadRun = sampleRun(reloadId);
    await writeRun(reloadRun);
    process.env.PI_SUBAGENTS_RUN_ID = reloadId;
    const { pi, handlers, ctx, shutdown } = fakePi();
    registerReporter(pi, reloadRun);
    await handlers.get("session_shutdown")?.({ type: "session_shutdown", reason: "reload" }, ctx);
    await handlers.get("session_start")?.({ type: "session_start", reason: "reload" }, ctx);
    expect(process.env.PI_SUBAGENTS_RUN_ID).toBe(reloadId);
    await handlers.get("agent_settled")?.({ type: "agent_settled", aborted: false }, ctx);
    expect((await readResult(reloadId))?.outcome).toBe("completed");
    expect(shutdown).toHaveBeenCalledTimes(1);
  });

  it("keeps focused pane open with keptOpenForFocus: true and shuts down when unfocused", async () => {
    const keptRun = sampleRun("13131313131313131313");
    await writeRun(keptRun);
    const kept = fakePi();
    registerReporter(kept.pi, keptRun, undefined, async () => true);

    await kept.handlers.get("agent_settled")?.({ type: "agent_settled", aborted: false }, kept.ctx);
    const keptResult = await readResult(keptRun.id);
    expect(keptResult).toMatchObject({
      outcome: "completed",
      assistantText: "Finished task.",
      keptOpenForFocus: true,
    });
    expect(kept.shutdown).not.toHaveBeenCalled();
    expect(kept.notify).toHaveBeenCalledWith(
      "Subagent finished. Keeping this pane open because it is focused.",
      "info",
    );

    const closedRun = sampleRun("14141414141414141414");
    await writeRun(closedRun);
    const closed = fakePi();
    registerReporter(closed.pi, closedRun, undefined, async () => false);

    await closed.handlers.get("agent_settled")?.(
      { type: "agent_settled", aborted: false },
      closed.ctx,
    );
    const closedResult = await readResult(closedRun.id);
    expect(closedResult?.outcome).toBe("completed");
    expect(closedResult?.keptOpenForFocus).toBeUndefined();
    expect(closed.shutdown).toHaveBeenCalledTimes(1);
    expect(closed.notify).not.toHaveBeenCalled();
  });

  it("default focus check relabels block and dedicated window when focused in Rex", async () => {
    const makeRex = async (name: string, view: unknown, logPath: string) => {
      const script = join(dir, name);
      await writeFile(
        script,
        `#!/usr/bin/env node
const fs = require("node:fs");
const args = process.argv.slice(2);
fs.appendFileSync(${JSON.stringify(logPath)}, JSON.stringify(args) + "\\n");
if (args[0] === "whoami") {
  console.log(JSON.stringify({
    endpoint: "unix:/tmp/fake-rex.sock",
    session_id: "session:1",
    window_id: "win:child",
    block_id: "blk:child",
  }));
  process.exit(0);
}
if (args[0] === "api" && args[1] === "call" && args[2] === "session.view") {
  console.log(JSON.stringify(${JSON.stringify(view)}));
  process.exit(0);
}
console.log(JSON.stringify({ ok: true }));
`,
        { mode: 0o755 },
      );
      await chmod(script, 0o755);
      return script;
    };

    // Dedicated single-block window: focused -> keeps open and relabels both block and window.
    const singleLog = join(dir, "rex-single.log");
    process.env.PI_SUBAGENTS_REX = await makeRex(
      "fake-rex-single",
      {
        active_window_id: "win:child",
        windows: [
          {
            window_id: "win:child",
            focused_block_id: "blk:child",
            layers: [{ layer_id: "layer:1", kind: "tiled", blocks: [{ block_id: "blk:child" }] }],
          },
        ],
      },
      singleLog,
    );
    const singleRun = sampleRun("15151515151515151515");
    await writeRun(singleRun);
    const single = fakePi();
    registerReporter(single.pi, singleRun);
    await single.handlers.get("agent_settled")?.(
      { type: "agent_settled", aborted: false },
      single.ctx,
    );
    expect((await readResult(singleRun.id))?.keptOpenForFocus).toBe(true);
    expect(single.shutdown).not.toHaveBeenCalled();
    const singleCalls = await readFile(singleLog, "utf8");
    expect(singleCalls).toContain("session.set_block_label");
    expect(singleCalls).toContain("session.set_window_label");
    expect(singleCalls).toContain("✓ worker");

    // Shared multi-block window: focused -> keeps open and relabels block only, not window.
    const splitLog = join(dir, "rex-split.log");
    process.env.PI_SUBAGENTS_REX = await makeRex(
      "fake-rex-split",
      {
        active_window_id: "win:child",
        windows: [
          {
            window_id: "win:child",
            focused_block_id: "blk:child",
            layers: [
              {
                layer_id: "layer:1",
                kind: "tiled",
                blocks: [{ block_id: "blk:parent" }, { block_id: "blk:child" }],
              },
            ],
          },
        ],
      },
      splitLog,
    );
    const splitRun = sampleRun("16161616161616161616");
    await writeRun(splitRun);
    const split = fakePi();
    registerReporter(split.pi, splitRun);
    await split.handlers.get("agent_settled")?.(
      { type: "agent_settled", aborted: false },
      split.ctx,
    );
    expect((await readResult(splitRun.id))?.keptOpenForFocus).toBe(true);
    expect(split.shutdown).not.toHaveBeenCalled();
    const splitCalls = await readFile(splitLog, "utf8");
    expect(splitCalls).toContain("session.set_block_label");
    expect(splitCalls).not.toContain("session.set_window_label");
  });
});
