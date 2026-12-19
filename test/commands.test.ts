import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { chmod, readFile, mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type {
  ExtensionAPI,
  ExtensionContext,
  ToolDefinition,
} from "@earendil-works/pi-coding-agent";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import registerExtension from "../src/index.ts";
import { writeRun, type RunRecord } from "../src/store.ts";
import { createWorktree } from "../src/worktree.ts";

let tmp: string;
let prevEnv: Record<string, string | undefined>;

function makeRun(id: string, overrides: Partial<RunRecord> = {}): RunRecord {
  return {
    version: 2,
    id,
    label: `job-${id.slice(0, 4)}`,
    parentSessionId: "parent-sess-1",
    cwd: tmp,
    repoRoot: null,
    access: "write",
    background: true,
    placement: "tab",
    keepOpen: false,
    model: { provider: "anthropic", model: "claude-sonnet-4-5", thinking: "low" },
    continueFrom: null,
    rex: { sessionId: "session:p", windowId: "win:1", blockId: `blk:${id.slice(0, 6)}` },
    status: "completed",
    waiting: null,
    sessionFile: null,
    diagnostic: null,
    createdAt: Date.now() - 1000,
    finishedAt: Date.now(),
    ...overrides,
  };
}

interface CompletionItem {
  value: string;
  label: string;
}

function createHarness() {
  const handlers = new Map<
    string,
    ((event: unknown, ctx: ExtensionContext) => Promise<unknown>)[]
  >();
  const shortcuts = new Map<string, (ctx: ExtensionContext) => Promise<void> | void>();
  const tools = new Map<string, ToolDefinition>();
  const commands = new Map<
    string,
    {
      getArgumentCompletions?: (
        prefix: string,
      ) => CompletionItem[] | null | Promise<CompletionItem[] | null>;
      handler: (args: string, ctx: ExtensionContext) => Promise<void>;
    }
  >();
  const eventBus = new Map<string, Set<(data: unknown) => void>>();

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
    registerShortcut(
      key: string,
      options: { handler: (ctx: ExtensionContext) => Promise<void> | void },
    ) {
      shortcuts.set(key, options.handler);
    },
    registerTool: (def: ToolDefinition) => {
      tools.set(def.name, def);
    },
    registerCommand: (
      name: string,
      def: {
        getArgumentCompletions?: (
          prefix: string,
        ) => CompletionItem[] | null | Promise<CompletionItem[] | null>;
        handler: (args: string, ctx: ExtensionContext) => Promise<void>;
      },
    ) => {
      commands.set(name, def);
    },
    sendMessage: () => undefined,
    appendEntry: () => undefined,
  } as unknown as ExtensionAPI;

  const notify = vi.fn();
  const select = vi.fn();
  const setWidget = vi.fn();

  const ctx = {
    cwd: tmp,
    hasUI: true,
    isIdle: () => false,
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
      getBranch: () => [],
    },
    ui: { notify, select, setWidget },
  } as unknown as ExtensionContext;

  const emit = async (name: string, event: unknown) => {
    for (const fn of handlers.get(name) ?? []) {
      await fn(event, ctx);
    }
  };

  return { pi, tools, commands, shortcuts, ctx, notify, select, setWidget, emit };
}

beforeEach(async () => {
  tmp = await realpath(await mkdtemp(join(tmpdir(), "pirs-cmd-")));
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

describe("/subagents command UX", () => {
  it.each(["before", "during"] as const)(
    "protects a continuation started %s worktree selection",
    async (when) => {
      const repo = join(tmp, "repo");
      await mkdir(repo);
      const git = (...args: string[]) => execFileSync("git", ["-C", repo, ...args]);
      git("init", "-q", "-b", "main");
      git(
        "-c",
        "user.name=Test",
        "-c",
        "user.email=test@example.com",
        "-c",
        "commit.gpgsign=false",
        "commit",
        "-qm",
        "base",
        "--allow-empty",
      );
      const id = "11111111111111111111";
      const { worktree } = await createWorktree(repo, repo, "keep", id);
      await writeRun(makeRun(id, { worktree, rex: null }));
      const queue = () =>
        writeRun(
          makeRun("22222222222222222222", {
            status: "queued",
            rex: null,
            finishedAt: null,
            continueFrom: id,
            continuedWorktree: { path: worktree.path, branch: worktree.branch },
            cwd: worktree.path,
            repoRoot: worktree.path,
          }),
        );
      if (when === "before") await queue();
      const h = createHarness();
      await registerExtension(h.pi);
      h.select.mockImplementation(async (_title: string, choices: string[]) => {
        expect(choices[0]).toContain(when === "before" ? "[running]" : "[clean]");
        if (when === "during") await queue();
        return choices[0];
      });
      await h.commands.get("subagents")?.handler("worktrees", { ...h.ctx, cwd: repo });
      expect(h.notify).toHaveBeenCalledWith(expect.stringContaining("still running"), "warning");
      expect(existsSync(worktree.path)).toBe(true);
    },
  );
  it("cycles live Pi drawers by creation time, not layer order, and skips unrelated panes", async () => {
    const log = join(tmp, "actions");
    const rex = join(tmp, "drawer-rex");
    const layers = ["a", "c", "b", "logs", "taken"].map((name) => ({
      layer_id: name,
      kind: "floating",
      state: name === "a" || name === "c" ? "minimized" : "normal",
      blocks: [{ block_id: "blk:" + name }],
    }));
    for (const [index, name] of ["a", "b", "c", "taken"].entries()) {
      await writeRun(
        makeRun(String(index + 1).repeat(20), {
          createdAt: index + 1,
          status: name === "taken" ? "taken_over" : "running",
          placement: "float",
          rex: { sessionId: "session:p", windowId: "win:1", blockId: "blk:" + name },
        }),
      );
    }
    await writeFile(
      rex,
      `#!/usr/bin/env node
const args=process.argv.slice(2);
if(args[0]==="whoami") console.log(JSON.stringify({endpoint:"unix:/tmp/fake.sock",session_id:"session:p",window_id:"win:1",block_id:"blk:b"}));
else if(args[0]==="do" && args.includes("defer_float=true")) console.log(JSON.stringify({status:"float", sessionId:"session:p", windowId:"win:1", blockId:"blk:c"}));
else if(args[2]==="session.view") console.log(JSON.stringify({active_window_id:"win:1",windows:[{window_id:"win:1",focused_block_id:"blk:b",layers:${JSON.stringify(layers)}}]}));
else {
 if(args[2]==="session.set_layer_state") {
   const {layer_id,state}=JSON.parse(args[3]);
   require("node:fs").appendFileSync(${JSON.stringify(log)},layer_id+":"+state+"\\n");
 }
 console.log("{}");
}
`,
      { mode: 0o755 },
    );
    process.env.PI_SUBAGENTS_REX = rex;
    const h = createHarness();
    await registerExtension(h.pi);
    await h.commands.get("subagents")?.handler("drawer next", h.ctx);
    await h.shortcuts.get("ctrl+alt+left")?.(h.ctx);
    await h.shortcuts.get("ctrl+alt+d")?.(h.ctx);
    await h.commands.get("subagents")?.handler("go next", h.ctx);
    const actions = (await readFile(log, "utf8")).trim().split("\n");
    expect(actions.filter((s) => s.endsWith(":normal"))).toEqual([
      "c:normal",
      "a:normal",
      "c:normal",
    ]);
    expect(actions.filter((s) => s.endsWith(":minimized"))).toEqual(Array(4).fill("b:minimized"));
  });

  it("allows Jump to Rex pane for failed runs, merges live state, and provides dynamic completions", async () => {
    const rexScript = join(tmp, "fake-rex-picker");
    const closedFlag = join(tmp, "picker-closed");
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
  console.log(JSON.stringify({ window_id: "win:1", block_ids: ["blk:live"] }));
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

    const failedRun = makeRun("aaaaaaaaaaaaaaaaaaaa", {
      label: "crasher",
      status: "failed",
      keepOpen: false,
      rex: { sessionId: "session:p", windowId: "win:1", blockId: "blk:crash" },
    });
    await writeRun(failedRun);

    const h = createHarness();
    await registerExtension(h.pi);
    await h.emit("session_start", { type: "session_start", reason: "startup" });

    // Start a live background run so cancel completions have an active item.
    await h.tools
      .get("subagent")
      ?.execute(
        "c1",
        { task: "hold", label: "live-worker", background: true },
        undefined,
        undefined,
        h.ctx as never,
      );

    const cmd = h.commands.get("subagents");
    expect(cmd).toBeDefined();

    // Dynamic completions for go and cancel.
    const goItems = await cmd?.getArgumentCompletions?.("go ");
    expect(goItems?.some((i) => i.value === "go next")).toBe(true);
    expect(goItems?.some((i) => i.value.includes("crasher"))).toBe(true);
    expect(goItems?.some((i) => i.value.includes("live-worker"))).toBe(true);

    const cancelItems = await cmd?.getArgumentCompletions?.("cancel ");
    expect(cancelItems?.some((i) => i.value.includes("live-worker"))).toBe(true);
    expect(cancelItems?.some((i) => i.value.includes("crasher"))).toBe(false);

    // Picker offers "Jump to Rex pane" for failed runs.
    let actionChoices: string[] = [];
    h.select.mockImplementation(async (title: string, items: string[]) => {
      if (title.startsWith("Subagents")) {
        return items.find((item) => item.includes("crasher"));
      }
      actionChoices = items;
      return undefined;
    });
    await cmd?.handler("", h.ctx);
    expect(actionChoices).toContain("Jump to Rex pane");

    await h.emit("session_shutdown", { type: "session_shutdown", reason: "quit" });
  });

  it("batches /subagents clear block discovery and only counts successful closeBlock calls", async () => {
    const log = join(tmp, "rex-clear.log");
    const rexScript = join(tmp, "fake-rex-clear");
    await writeFile(
      rexScript,
      `#!/usr/bin/env node
const fs = require("node:fs");
const args = process.argv.slice(2);
fs.appendFileSync(${JSON.stringify(log)}, JSON.stringify(args) + "\\n");
if (args[0] === "ls") {
  console.log(JSON.stringify({ sessions: [{ session_id: "session:p" }] }));
  process.exit(0);
}
if (args[0] === "api" && args[1] === "call" && args[2] === "session.list_blocks") {
  // Only blk:open1 and blk:failc exist; blk:closed1..3 are already closed.
  console.log(JSON.stringify({
    blocks: [
      { block_id: "blk:open1", window_id: "win:1" },
      { block_id: "blk:failc", window_id: "win:1" },
    ],
  }));
  process.exit(0);
}
if (args[0] === "block" && args[1] === "call") {
  console.log(JSON.stringify({ last_exit: { exit_code: 0 } }));
  process.exit(0);
}
if (args[0] === "block" && args[1] === "close") {
  if (args[4] === "blk:failc") {
    process.stderr.write("close denied");
    process.exit(1);
  }
  process.exit(0);
}
console.log(JSON.stringify({}));
`,
      { mode: 0o755 },
    );
    await chmod(rexScript, 0o755);
    process.env.PI_SUBAGENTS_REX = rexScript;

    for (const [id, blockId] of [
      ["11111111111111111111", "blk:closed1"],
      ["22222222222222222222", "blk:closed2"],
      ["33333333333333333333", "blk:open1"],
      ["44444444444444444444", "blk:failc"],
    ] as const) {
      await writeRun(
        makeRun(id, {
          status: "completed",
          rex: { sessionId: "session:p", windowId: "win:1", blockId },
        }),
      );
    }

    const h = createHarness();
    await registerExtension(h.pi);
    await h.commands.get("subagents")?.handler("clear", h.ctx);

    const notice = String(h.notify.mock.calls[0]?.[0] ?? "");
    expect(notice).toBe("Closed 1 finished pane(s)");

    const rexCalls = await (await import("node:fs/promises")).readFile(log, "utf8");
    // Should NOT run O(runs * sessions) `block inspect` calls.
    expect(rexCalls).not.toContain('"block","inspect"');
  });

  it("shows queued runs in the widget and partial result while waiting on ConcurrencyGate", async () => {
    const rexScript = join(tmp, "fake-rex-widget-queue");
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
  const closed = fs.existsSync(${JSON.stringify(join(tmp, "q-closed"))});
  console.log(JSON.stringify(closed ? { last_exit: { exit_code: 0 } } : { child: { pid: 999999 } }));
  process.exit(0);
}
if (args[0] === "block" && args[1] === "close") {
  fs.writeFileSync(${JSON.stringify(join(tmp, "q-closed"))}, "1");
  process.exit(0);
}
console.log(JSON.stringify({}));
`,
      { mode: 0o755 },
    );
    await chmod(rexScript, 0o755);
    process.env.PI_SUBAGENTS_REX = rexScript;
    await mkdir(join(tmp, "state"), { recursive: true });
    await writeFile(join(tmp, "state", "config.json"), JSON.stringify({ maxConcurrent: 1 }));

    const h = createHarness();
    await registerExtension(h.pi);
    await h.emit("session_start", { type: "session_start", reason: "startup" });

    const subagentTool = h.tools.get("subagent");
    await subagentTool?.execute(
      "c1",
      { task: "hold 1", label: "active-one", background: true },
      undefined,
      undefined,
      h.ctx as never,
    );

    const updates: string[] = [];
    const secondPromise = subagentTool?.execute(
      "c2",
      { task: "hold 2", label: "queued-two", background: true },
      undefined,
      (partial) => {
        updates.push(partial.content.map((c) => ("text" in c ? c.text : "")).join("\n"));
      },
      h.ctx as never,
    );

    const deadline = Date.now() + 1000;
    while (!updates.some((u) => u.includes("queued…")) && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 10));
    }
    expect(updates.some((u) => u.includes("queued…"))).toBe(true);
    const widgetSnapshots = h.setWidget.mock.calls.map((call) =>
      Array.isArray(call[1]) ? (call[1] as string[]).join("\n") : "",
    );
    expect(widgetSnapshots.some((w) => w.includes("queued-two") && w.includes("queued…"))).toBe(
      true,
    );

    await h.commands.get("subagents")?.handler("cancel active-one", h.ctx);
    await secondPromise;
    await h.emit("session_shutdown", { type: "session_shutdown", reason: "quit" });
  });

  it("offers Jump to Rex pane in /subagents picker for completed keptOpenForFocus runs", async () => {
    await writeRun(
      makeRun("fedcba9876543210", {
        label: "focused-done",
        status: "completed",
        keepOpen: false,
        keptOpenForFocus: true,
      }),
    );

    const h = createHarness();
    h.select
      .mockImplementationOnce(async (_title: string, choices: string[]) => choices[0])
      .mockImplementationOnce(async (_title: string, actions: string[]) => {
        expect(actions).toContain("Jump to Rex pane");
        return "Show run details";
      });

    await registerExtension(h.pi);
    await h.commands.get("subagents")?.handler("", h.ctx);
    expect(h.select).toHaveBeenCalledTimes(2);
  });
});
