import { join } from "node:path";
import { pathToFileURL } from "node:url";

const target = process.argv[2];
const mode = process.argv[3];
const spec = JSON.parse(process.argv[4] ?? "{}");

function out(value) {
  process.stdout.write(`${JSON.stringify(value)}\n`);
}

function fail(error) {
  out({ ok: false, error: error instanceof Error ? error.message : String(error) });
  process.exit(0);
}

const model = {
  id: "claude-sonnet-4-5",
  name: "claude-sonnet-4-5",
  provider: "anthropic",
  api: "anthropic-messages",
  baseUrl: "https://example.com",
  reasoning: true,
  input: ["text"],
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  contextWindow: 200_000,
  maxTokens: 8192,
};

const listeners = new Map();
const tools = new Map();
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

const extension = (await import(pathToFileURL(join(target, "src/index.ts")).href)).default;
const store = await import(pathToFileURL(join(target, "src/store.ts")).href);
await extension(pi);
const tool = tools.get("subagent");
if (!tool) fail(new Error("subagent tool was not registered"));

const input = {
  task: spec.task ?? "edit the repo",
  label: spec.label ?? mode,
  background: true,
  ...(spec.access ? { access: spec.access } : {}),
  ...(spec.worktree ? { worktree: true } : {}),
};
const ctx = {
  cwd: spec.repo,
  model,
  thinkingLevel: "low",
  modelRegistry: {
    find: (provider, id) => (provider === model.provider && id === model.id ? model : undefined),
  },
  isIdle: () => false,
  sessionManager: {
    getSessionId: () => "parent-sess",
    getSessionFile: () => null,
    getBranch: () => [],
  },
  ui: { setWidget() {}, notify() {} },
};

let launched;
try {
  launched = await tool.execute("probe", input, undefined, undefined, ctx);
} catch (error) {
  fail(error);
}

const runs = await store.listRuns();
const mine = runs.filter((run) => run.label === input.label);
const run = mine.at(-1);
if (!run) fail(new Error("launch returned without a run record"));
out({
  ok: true,
  id: run.id,
  branch: run.worktree?.branch ?? null,
  status: run.status,
  reply: Array.isArray(launched?.content)
    ? launched.content.map((part) => part.text ?? "").join("\n")
    : "",
});

if (mode === "finish") {
  const deadline = Date.now() + 12_000;
  let status = run.status;
  while (Date.now() < deadline) {
    const current = await store.readRun(run.id);
    status = current.status;
    if (status !== "running" && status !== "queued") break;
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
  out({ ok: true, phase: "done", id: run.id, status });
}

// Stay alive after reporting a finished run, so the probe can prove the writer lock was released
// by the run settling rather than by this process exiting.
await new Promise((resolve) => {
  process.stdin.on("end", resolve);
  process.stdin.resume();
});
process.exit(0);
