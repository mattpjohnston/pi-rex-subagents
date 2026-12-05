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

const { launchSubagent, ConcurrencyGate } = await import(
  pathToFileURL(join(target, "src/launch.ts")).href
);
const { RexEvents } = await import(pathToFileURL(join(target, "src/rex.ts")).href);
const events = new RexEvents();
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
  sessionManager: { getSessionId: () => "parent-sess" },
};

try {
  const handle = await launchSubagent({
    input,
    ctx,
    entry: join(target, "src/index.ts"),
    events,
    gate: new ConcurrencyGate(),
    liveRuns: new Map(),
    reservedRepos: new Map(),
  });
  out({
    ok: true,
    id: handle.run.id,
    branch: handle.run.worktree?.branch ?? null,
    status: handle.run.status,
  });
  if (mode === "finish") {
    const outcome = await handle.done;
    out({ ok: true, phase: "done", id: handle.run.id, status: outcome.run.status });
  } else {
    await new Promise((resolve) => {
      process.stdin.on("end", resolve);
      process.stdin.resume();
    });
    handle.detach();
  }
  events.stop();
  process.exit(0);
} catch (error) {
  events.stop();
  fail(error);
}
