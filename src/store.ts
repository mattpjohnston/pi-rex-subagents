import { randomBytes } from "node:crypto";
import {
  chmod,
  link,
  mkdir,
  open,
  readdir,
  readFile,
  rename,
  rm,
  stat,
  unlink,
} from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { getAgentDir } from "@earendil-works/pi-coding-agent";
import { Type, type Static, type TSchema } from "typebox";
import { Check, Errors } from "typebox/value";

const strict = { additionalProperties: false };
const nonEmpty = Type.String({ minLength: 1 });

export const Thinking = Type.Union([
  Type.Literal("off"),
  Type.Literal("minimal"),
  Type.Literal("low"),
  Type.Literal("medium"),
  Type.Literal("high"),
  Type.Literal("xhigh"),
  Type.Literal("max"),
]);
export type Thinking = Static<typeof Thinking>;

export const Placement = Type.Union([
  Type.Literal("tab"),
  Type.Literal("split"),
  Type.Literal("float"),
  Type.Literal("detached"),
]);
export type Placement = Static<typeof Placement>;

export const Access = Type.Union([
  Type.Literal("read"),
  Type.Literal("inspect"),
  Type.Literal("write"),
]);
export type Access = Static<typeof Access>;

export const Outcome = Type.Union([
  Type.Literal("completed"),
  Type.Literal("failed"),
  Type.Literal("aborted"),
  Type.Literal("incomplete"),
  Type.Literal("taken_over"),
  Type.Literal("cancelled"),
]);
export type Outcome = Static<typeof Outcome>;

export const ModelSettings = Type.Object(
  { provider: nonEmpty, model: nonEmpty, thinking: Thinking },
  strict,
);
export type ModelSettings = Static<typeof ModelSettings>;

export const RexLocation = Type.Object(
  {
    sessionId: nonEmpty,
    windowId: Type.Union([nonEmpty, Type.Null()]),
    blockId: nonEmpty,
    layerId: Type.Optional(Type.Union([Type.String(), Type.Null()])),
  },
  strict,
);
export type RexLocation = Static<typeof RexLocation>;

export const WorktreeInfo = Type.Object(
  {
    path: nonEmpty,
    branch: nonEmpty,
    base: nonEmpty,
    repository: nonEmpty,
    cwdNote: Type.Optional(Type.String()),
    diffStat: Type.Optional(Type.String()),
    keptReason: Type.Optional(Type.String()),
    removedAt: Type.Optional(Type.Number()),
  },
  strict,
);
export type WorktreeInfo = Static<typeof WorktreeInfo>;

export const WaitingInfo = Type.Object(
  { kind: nonEmpty, title: Type.String(), since: Type.Number() },
  strict,
);
export type WaitingInfo = Static<typeof WaitingInfo>;

export const RunRecord = Type.Object(
  {
    version: Type.Literal(2),
    id: Type.String({ pattern: "^[a-f0-9]{16,24}$" }),
    label: nonEmpty,
    parentSessionId: nonEmpty,
    cwd: nonEmpty,
    repoRoot: Type.Union([nonEmpty, Type.Null()]),
    access: Access,
    background: Type.Boolean(),
    placement: Placement,
    keepOpen: Type.Boolean(),
    keptOpenForFocus: Type.Optional(Type.Boolean()),
    model: ModelSettings,
    continueFrom: Type.Union([nonEmpty, Type.Null()]),
    continuedWorktree: Type.Optional(Type.Object({ path: nonEmpty, branch: nonEmpty }, strict)),
    worktree: Type.Optional(WorktreeInfo),
    rex: Type.Union([RexLocation, Type.Null()]),
    status: Type.Union([Type.Literal("queued"), Type.Literal("running"), Outcome]),
    waiting: Type.Union([WaitingInfo, Type.Null()]),
    sessionFile: Type.Union([nonEmpty, Type.Null()]),
    diagnostic: Type.Union([Type.String(), Type.Null()]),
    createdAt: Type.Number(),
    finishedAt: Type.Union([Type.Number(), Type.Null()]),
  },
  strict,
);
export type RunRecord = Static<typeof RunRecord>;

export const ResultFile = Type.Object(
  {
    version: Type.Literal(2),
    runId: nonEmpty,
    outcome: Type.Union([
      Type.Literal("completed"),
      Type.Literal("failed"),
      Type.Literal("aborted"),
      Type.Literal("incomplete"),
    ]),
    assistantText: Type.String(),
    stopReason: Type.Union([Type.String(), Type.Null()]),
    reason: Type.Union([Type.String(), Type.Null()]),
    sessionFile: Type.Union([nonEmpty, Type.Null()]),
    model: ModelSettings,
    keptOpenForFocus: Type.Optional(Type.Boolean()),
    finishedAt: Type.Number(),
  },
  strict,
);
export type ResultFile = Static<typeof ResultFile>;

const ConfigFile = Type.Object(
  {
    maxConcurrent: Type.Optional(Type.Integer({ minimum: 1 })),
    placement: Type.Optional(Placement),
    keepOpen: Type.Optional(Type.Boolean()),
    piNotifications: Type.Optional(
      Type.Union([Type.Literal("compact"), Type.Literal("full"), Type.Literal("silent")]),
    ),
    piAutoWake: Type.Optional(Type.Boolean()),
    keepRunsForDays: Type.Optional(Type.Union([Type.Integer({ minimum: 1 }), Type.Literal(false)])),
  },
  strict,
);

export interface SubagentConfig {
  maxConcurrent: number;
  placement: Placement;
  keepOpen: boolean;
  piNotifications: NonNullable<Static<typeof ConfigFile>["piNotifications"]>;
  piAutoWake: boolean;
  keepRunsForMs: number | null;
}

export interface RunPaths {
  dir: string;
  run: string;
  task: string;
  result: string;
  takenOver: string;
  sessionDir: string;
}

export function isMissing(error: unknown): boolean {
  return error instanceof Error && "code" in error && error.code === "ENOENT";
}

export function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export function parse<T extends TSchema>(schema: T, value: unknown): Static<T> {
  if (Check(schema, value)) return value;
  const issues: string[] = [];
  for (const err of Errors(schema, value)) {
    if (err.keyword === "boolean" && err.schemaPath.endsWith("/additionalProperties")) continue;
    const path = err.instancePath || "/";
    const extra =
      err.keyword === "additionalProperties" &&
      "additionalProperties" in err.params &&
      Array.isArray(err.params.additionalProperties)
        ? `: ${err.params.additionalProperties.join(", ")}`
        : "";
    issues.push(`${path} ${err.message}${extra}`);
    if (issues.length >= 5) break;
  }
  throw new Error(
    issues.length > 0 ? `Invalid subagent data (${issues.join("; ")})` : "Invalid subagent data",
  );
}

export function stateDir(): string {
  const override = process.env.PI_SUBAGENTS_STATE_DIR?.trim();
  return override ? resolve(override) : join(getAgentDir(), "subagents");
}

const RUN_ID_RE = /^[a-f0-9]{16,24}$/;

export function runPaths(id: string): RunPaths {
  if (!RUN_ID_RE.test(id)) throw new Error(`Invalid run ID: ${id}`);
  const dir = join(stateDir(), "runs", id);
  return {
    dir,
    run: join(dir, "run.json"),
    task: join(dir, "task.md"),
    result: join(dir, "result.json"),
    takenOver: join(dir, "taken_over"),
    sessionDir: join(dir, "session"),
  };
}

export function isTerminal(status: RunRecord["status"]): status is Outcome {
  return status !== "queued" && status !== "running";
}

/**
 * The first terminal status written for a run stays, and a terminal run is never waiting.
 * Writers save a whole record from memory; one that has not seen the end must not reopen it
 * or leave a dialog wait on an ended run.
 */
export function mergeRunRecord(saved: RunRecord | null, incoming: RunRecord): RunRecord {
  if (saved && isTerminal(saved.status)) {
    return {
      ...incoming,
      status: saved.status,
      finishedAt: saved.finishedAt,
      waiting: null,
      sessionFile: saved.sessionFile,
      diagnostic: saved.diagnostic,
      worktree: saved.worktree,
    };
  }
  if (isTerminal(incoming.status)) return { ...incoming, waiting: null };
  return { ...incoming };
}

const writeChains = new Map<string, Promise<void>>();

function enqueueRunWrite<T>(id: string, fn: () => Promise<T>): Promise<T> {
  const prev = writeChains.get(id) ?? Promise.resolve();
  const result = prev.then(fn, fn);
  let settled: Promise<void> = Promise.resolve();
  settled = result.then(
    () => {
      if (writeChains.get(id) === settled) writeChains.delete(id);
    },
    () => {
      if (writeChains.get(id) === settled) writeChains.delete(id);
    },
  );
  writeChains.set(id, settled);
  return result;
}

async function lockHolderDead(path: string): Promise<boolean> {
  let text: string;
  try {
    text = await readFile(path, "utf8");
  } catch (error) {
    return isMissing(error);
  }
  const pid = Number(text.trim());
  if (!Number.isInteger(pid) || pid <= 0) {
    // A writer may have created the lock but not written its PID yet; only give up once the
    // empty file is old enough that no live writer could still be between those two steps.
    try {
      return Date.now() - (await stat(path)).mtimeMs > 1_000;
    } catch (error) {
      return isMissing(error);
    }
  }
  try {
    process.kill(pid, 0);
    return false;
  } catch (error) {
    return error instanceof Error && "code" in error && error.code === "ESRCH";
  }
}

/** Publishes a lock file with its PID already inside, so waiters never see an empty owner. */
async function createRunLock(path: string): Promise<void> {
  const temp = `${path}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`;
  try {
    const file = await open(temp, "wx", 0o600);
    try {
      await file.writeFile(`${process.pid}\n`);
    } finally {
      await file.close();
    }
    await link(temp, path);
  } finally {
    await unlink(temp).catch(() => undefined);
  }
}

async function acquireRunLock(path: string): Promise<() => Promise<void>> {
  const deadline = Date.now() + 5_000;
  for (;;) {
    try {
      await createRunLock(path);
      return async () => {
        await unlink(path).catch((error: unknown) => {
          if (!isMissing(error)) throw error;
        });
      };
    } catch (error) {
      if (!(error instanceof Error) || !("code" in error) || error.code !== "EEXIST") throw error;
      if (await lockHolderDead(path)) {
        await unlink(path).catch((unlinkError: unknown) => {
          if (!isMissing(unlinkError)) throw unlinkError;
        });
        continue;
      }
      if (Date.now() > deadline) throw new Error(`Timed out writing run record (${path})`);
      await delay(20);
    }
  }
}

async function readSavedRun(path: string): Promise<RunRecord | null> {
  try {
    return parse(RunRecord, await readJson(path));
  } catch (error) {
    if (isMissing(error)) return null;
    throw error;
  }
}

export async function ensurePrivateDir(path: string): Promise<void> {
  await mkdir(path, { recursive: true, mode: 0o700 });
  await chmod(path, 0o700);
}

export async function atomicWriteJson(path: string, value: unknown): Promise<void> {
  await ensurePrivateDir(dirname(path));
  const temp = `${path}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`;
  const file = await open(temp, "wx", 0o600);
  try {
    await file.writeFile(`${JSON.stringify(value, null, 2)}\n`, "utf8");
    await file.sync();
  } finally {
    await file.close();
  }
  try {
    await rename(temp, path);
  } catch (error) {
    await unlink(temp).catch(() => undefined);
    throw error;
  }
}

export async function readJson(path: string): Promise<unknown> {
  return JSON.parse(await readFile(path, "utf8")) as unknown;
}

export async function writeRun(run: RunRecord): Promise<void> {
  const paths = runPaths(run.id);
  await ensurePrivateDir(paths.dir);
  await enqueueRunWrite(run.id, async () => {
    const release = await acquireRunLock(join(paths.dir, ".write.lock"));
    try {
      const saved = await readSavedRun(paths.run);
      await atomicWriteJson(paths.run, mergeRunRecord(saved, run));
    } finally {
      await release();
    }
  });
}

export async function readRun(id: string): Promise<RunRecord> {
  return parse(RunRecord, await readJson(runPaths(id).run));
}

export async function listRuns(): Promise<RunRecord[]> {
  const dir = join(stateDir(), "runs");
  let entries: string[];
  try {
    entries = await readdir(dir);
  } catch (error) {
    if (isMissing(error)) return [];
    throw error;
  }
  const runs: RunRecord[] = [];
  for (const name of entries) {
    try {
      runs.push(parse(RunRecord, await readJson(join(dir, name, "run.json"))));
    } catch {
      // Ignore legacy v1 records or partial directories.
    }
  }
  return runs.sort((a, b) => a.createdAt - b.createdAt);
}

export async function readResult(id: string): Promise<ResultFile | null> {
  try {
    return parse(ResultFile, await readJson(runPaths(id).result));
  } catch (error) {
    if (isMissing(error)) return null;
    throw error;
  }
}

export async function writeResult(result: ResultFile): Promise<void> {
  await atomicWriteJson(runPaths(result.runId).result, result);
}

export async function isTakenOver(id: string): Promise<boolean> {
  try {
    await stat(runPaths(id).takenOver);
    return true;
  } catch (error) {
    if (isMissing(error)) return false;
    throw error;
  }
}

/** Atomically claims human takeover. Returns false if result.json already exists. */
export async function markTakenOver(id: string): Promise<"claimed" | "already_taken" | "finished"> {
  const paths = runPaths(id);
  if (await readResult(id)) return "finished";
  try {
    const file = await open(paths.takenOver, "wx", 0o600);
    try {
      await file.writeFile(`${new Date().toISOString()}\n`, "utf8");
      await file.sync();
    } finally {
      await file.close();
    }
    return "claimed";
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "EEXIST") {
      return "already_taken";
    }
    throw error;
  }
}

export async function readConfig(): Promise<SubagentConfig> {
  const path = join(stateDir(), "config.json");
  let raw: Static<typeof ConfigFile> = {};
  try {
    raw = parse(ConfigFile, await readJson(path));
  } catch (error) {
    if (!isMissing(error)) {
      throw new Error(`Invalid subagent config ${path}: ${errorText(error)}`, { cause: error });
    }
  }
  const keepDays = raw.keepRunsForDays ?? 30;
  return {
    maxConcurrent: raw.maxConcurrent ?? 4,
    placement: raw.placement ?? "tab",
    keepOpen: raw.keepOpen ?? false,
    piNotifications: raw.piNotifications ?? "compact",
    piAutoWake: raw.piAutoWake ?? true,
    keepRunsForMs: keepDays === false ? null : keepDays * 86_400_000,
  };
}

export async function cleanupOldRuns(now = Date.now()): Promise<number> {
  const config = await readConfig();
  if (config.keepRunsForMs === null) return 0;
  let removed = 0;
  for (const run of await listRuns()) {
    if (!isTerminal(run.status) || run.status === "taken_over") continue;
    if (run.finishedAt === null || now - run.finishedAt < config.keepRunsForMs) continue;
    await rm(runPaths(run.id).dir, { recursive: true, force: true });
    removed += 1;
  }
  return removed;
}
