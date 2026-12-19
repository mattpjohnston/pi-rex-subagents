import { constants, watch, type FSWatcher } from "node:fs";
import { access, realpath, stat, writeFile } from "node:fs/promises";
import { randomBytes } from "node:crypto";
import { delimiter, isAbsolute, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import {
  clampThinkingLevel,
  type Api,
  type Model,
  type ModelThinkingLevel,
} from "@earendil-works/pi-ai";
import {
  DEFAULT_MAX_BYTES,
  DEFAULT_MAX_LINES,
  truncateHead,
  type ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import { Type, type Static } from "typebox";
import {
  closeBlock,
  observeProcess,
  openPaneWithPlacement,
  requireLocalRex,
  screenTail,
  type BlockEvent,
  type RexEvents,
} from "./rex.ts";
import {
  Access,
  ensurePrivateDir,
  errorText,
  isTakenOver,
  isTerminal,
  Placement,
  readConfig,
  readResult,
  readRun,
  runPaths,
  stateDir,
  Thinking,
  writeRun,
  type ModelSettings,
  type ResultFile,
  type RexLocation,
  type RunRecord,
} from "./store.ts";
import { createWorktree, findRepoRoot, finishWorktree } from "./worktree.ts";

export const RESULTS_TYPE = "subagent-results";
export const DISMISSED_TYPE = "subagent-dismissed";
export const COALESCE_MS = 2_000;
const INLINE_TASK_MAX_BYTES = 32_768;

export const LaunchInput = Type.Object(
  {
    task: Type.String({ minLength: 1 }),
    label: Type.Optional(Type.String({ minLength: 1, maxLength: 120 })),
    cwd: Type.Optional(Type.String()),
    access: Type.Optional(Access),
    worktree: Type.Optional(Type.Boolean()),
    background: Type.Optional(Type.Boolean()),
    placement: Type.Optional(Placement),
    continueFrom: Type.Optional(Type.String()),
    provider: Type.Optional(Type.String()),
    model: Type.Optional(Type.String()),
    thinking: Type.Optional(Thinking),
  },
  { additionalProperties: false },
);
export type LaunchInput = Static<typeof LaunchInput>;

export interface BranchNode {
  type: string;
  customType?: string;
  details?: unknown;
  data?: unknown;
  message?: { role?: string; toolName?: string; isError?: boolean; details?: unknown };
}

export function sanitizeLabel(raw: string | undefined, fallback: string): string {
  const clean = (raw ?? "")
    // eslint-disable-next-line no-control-regex
    .replace(/[\r\n\t\x00-\x1f\x7f]+/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 120);
  return clean || fallback;
}

export function resolveModelSettings(
  parent: ModelSettings | undefined,
  input: { provider?: string; model?: string; thinking?: ModelThinkingLevel },
  find: (provider: string, id: string) => Model<Api> | undefined,
): ModelSettings {
  let provider = input.provider?.trim() ?? parent?.provider ?? "";
  let id = input.model?.trim() ?? parent?.model ?? "";
  if (input.provider !== undefined && !provider) throw new Error("Empty provider override");
  if (input.model !== undefined && !id) throw new Error("Empty model override");
  if (input.model?.includes("/")) {
    const slash = id.indexOf("/");
    const prefix = id.slice(0, slash);
    const suffix = id.slice(slash + 1);
    if (!input.provider) {
      provider = prefix;
      id = suffix;
    } else if (prefix === provider) {
      id = suffix;
    }
  }
  const found = find(provider, id);
  if (!found) throw new Error(`Unknown model selection: ${provider}/${id}`);
  const thinking = clampThinkingLevel(found, input.thinking ?? parent?.thinking ?? "off");
  return { provider, model: id, thinking };
}

export async function findExecutable(name: string): Promise<string> {
  const candidates =
    isAbsolute(name) || name.includes("/")
      ? [resolve(name)]
      : (process.env.PATH ?? "").split(delimiter).map((dir) => resolve(dir, name));
  for (const candidate of candidates) {
    try {
      await access(candidate, constants.X_OK);
      if ((await stat(candidate)).isFile()) return candidate;
    } catch {
      // Try next PATH entry.
    }
  }
  throw new Error(`Executable not found on PATH: ${name}`);
}

export async function resolveWorkingDir(parentCwd: string, requested?: string): Promise<string> {
  const target = await realpath(resolve(parentCwd, requested ?? "."));
  if (!(await stat(target)).isDirectory()) throw new Error(`Not a directory: ${target}`);
  return target;
}

export async function buildChildArgv(
  run: RunRecord,
  entry: string,
  task?: string,
  continueSessionFile?: string,
): Promise<string[]> {
  const env = [`PI_SUBAGENTS_RUN_ID=${run.id}`];
  // Always pass the resolved absolute state dir so a child in another cwd finds the same run dir.
  if (process.env.PI_SUBAGENTS_STATE_DIR?.trim()) {
    env.push(`PI_SUBAGENTS_STATE_DIR=${stateDir()}`);
  }
  if (process.env.PI_CODING_AGENT_DIR?.trim()) {
    env.push(`PI_CODING_AGENT_DIR=${resolve(process.env.PI_CODING_AGENT_DIR)}`);
  }
  const piBin = await findExecutable(process.env.PI_SUBAGENTS_PI ?? "pi");
  const paths = runPaths(run.id);
  const args = [
    piBin,
    "--provider",
    run.model.provider,
    "--model",
    run.model.model,
    "--thinking",
    run.model.thinking,
    "--session-dir",
    paths.sessionDir,
    "--name",
    run.label,
  ];
  if (run.access === "read") {
    // Keep extensions loaded so custom providers (e.g. claude-bridge) still work,
    // while restricting callable tools to read-only built-ins and disabling MCP.
    args.push("--tools", "read,grep,find,ls", "--no-mcp");
  } else if (run.access === "inspect") {
    // Keep bash, MCP, and extensions for read-only-by-intent investigations (e.g. why/reflect).
    args.push("--exclude-tools", "edit,write");
  }
  args.push("-e", entry);
  if (continueSessionFile) args.push("--fork", continueSessionFile);
  // Pass normal prompts directly so the child Rex tab displays clean text rather than
  // Pi's <file name=".../task.md"> attachment wrapper; fall back to @task.md for huge, @, or / tasks
  // (Pi interprets leading "/" as a slash command).
  const canInline =
    task !== undefined &&
    Buffer.byteLength(task) <= INLINE_TASK_MAX_BYTES &&
    !task.startsWith("@") &&
    !task.trimStart().startsWith("/") &&
    !task.includes("\0");
  if (canInline) args.push("--", task);
  else args.push(`@${paths.task}`);
  return ["/usr/bin/env", ...env, ...args];
}

export function cappedText(text: string): string {
  const notice = "[Output truncated; full transcript is in the child session file above.]\n";
  const first = truncateHead(text, { maxBytes: DEFAULT_MAX_BYTES, maxLines: DEFAULT_MAX_LINES });
  if (!first.truncated) return first.content;
  return (
    notice +
    truncateHead(text, {
      maxBytes: DEFAULT_MAX_BYTES - Buffer.byteLength(notice),
      maxLines: DEFAULT_MAX_LINES - 1,
    }).content
  );
}

export function formatRunResult(run: RunRecord, result?: ResultFile | null): string {
  const lines = [
    `Run: ${run.id} (${run.label})`,
    `Outcome: ${run.status}`,
    `Model: ${run.model.provider}/${run.model.model} (thinking: ${run.model.thinking})`,
    `Session: ${result?.sessionFile ?? run.sessionFile ?? runPaths(run.id).sessionDir}`,
  ];
  if (run.rex) {
    lines.push(`Rex: session=${run.rex.sessionId} block=${run.rex.blockId}`);
  }
  if (run.worktree) {
    const wt = run.worktree;
    if (wt.removedAt !== undefined) {
      lines.push(
        `Worktree: ${wt.path} (branch ${wt.branch}, removed: clean with no unmerged work)`,
      );
    } else {
      lines.push(
        `Worktree: ${wt.path} (branch ${wt.branch}, kept${wt.keptReason ? `: ${wt.keptReason}` : ""})`,
      );
      if (wt.diffStat) lines.push(`Diff stat:\n${wt.diffStat}`);
    }
    if (wt.cwdNote) lines.push(`Note: ${wt.cwdNote}`);
  } else if (run.continuedWorktree) {
    lines.push(
      `Continued worktree: ${run.continuedWorktree.path} (branch ${run.continuedWorktree.branch})`,
    );
  }
  if (run.diagnostic) lines.push(`Diagnostic: ${run.diagnostic}`);
  if (result?.reason && run.status !== "cancelled") lines.push(`Reason: ${result.reason}`);
  if (result?.assistantText) {
    // Lead with short answers. Keep recovery paths ahead of potentially truncated output.
    const answer = result.assistantText;
    if (answer.length <= 1000 && answer.split("\n").length <= 8) lines.splice(2, 0, "", answer, "");
    else lines.push("", answer);
  }
  return cappedText(lines.join("\n"));
}

export function formatCancelOutcome(
  run: Pick<RunRecord, "id" | "label">,
  outcome: RunRecord["status"],
): { text: string; level: "info" | "warning" } {
  if (outcome === "cancelled") {
    return { text: `Cancelled run ${run.id} (${run.label}).`, level: "info" };
  }
  if (outcome === "taken_over") {
    return {
      text: `Run ${run.id} (${run.label}) was taken over by the user and left running.`,
      level: "warning",
    };
  }
  if (isTerminal(outcome)) {
    return {
      text: `Run ${run.id} (${run.label}) already finished with status ${outcome}.`,
      level: "info",
    };
  }
  return {
    text: `Could not confirm cancellation of run ${run.id} (${run.label}); still ${outcome}.`,
    level: "warning",
  };
}

export interface BatchSummary {
  runId: string;
  label: string;
  status: RunRecord["status"];
  problem?: string;
}

export function resultProblem(run: RunRecord, result: ResultFile | null): string | undefined {
  if (run.status === "completed" && !run.diagnostic) return undefined;
  const reason = run.diagnostic?.trim() || result?.reason?.trim() || result?.assistantText.trim();
  return reason ? sanitizeLabel(reason, "") : undefined;
}

export function packBatchResults(
  items: readonly { run: RunRecord; result: ResultFile | null }[],
  maxBytes = DEFAULT_MAX_BYTES,
  maxLines = DEFAULT_MAX_LINES,
): { content: string; runIds: string[]; summaries: BatchSummary[] } {
  const fits = (text: string) =>
    Buffer.byteLength(text) <= maxBytes && text.split("\n").length <= maxLines;

  const parts: string[] = [];
  const runIds: string[] = [];
  const summaries: BatchSummary[] = [];
  for (const { run, result } of items) {
    const full = formatRunResult(run, result);
    const short = [
      `Run: ${run.id} (${run.label})`,
      `Outcome: ${run.status}`,
      `Result: ${runPaths(run.id).result}`,
      `Session: ${result?.sessionFile ?? run.sessionFile ?? runPaths(run.id).sessionDir}`,
    ].join("\n");
    const withFull = [...parts, full].join("\n\n---\n\n");
    if (fits(withFull)) {
      parts.push(full);
    } else {
      if (!fits([...parts, short].join("\n\n---\n\n"))) break;
      parts.push(short);
    }
    runIds.push(run.id);
    const problem = resultProblem(run, result);
    summaries.push({
      runId: run.id,
      label: run.label,
      status: run.status,
      ...(problem ? { problem } : {}),
    });
  }
  return { content: parts.join("\n\n---\n\n"), runIds, summaries };
}

export interface DeliveryGate {
  run<T>(fn: (inflight: Set<string>) => Promise<T>): Promise<T>;
}

/**
 * Background delivery bookkeeping. The in-flight set exists only inside `run`,
 * so a clear cannot land between marking a run and sending it.
 */
export function createDeliveryGate(): DeliveryGate {
  const inflight = new Set<string>();
  let tail: Promise<unknown> = Promise.resolve();
  return {
    run(fn) {
      const next = tail.then(
        () => fn(inflight),
        () => fn(inflight),
      );
      tail = next.then(
        () => undefined,
        () => undefined,
      );
      return next;
    },
  };
}

export interface DeliveryBatch {
  content: string;
  runIds: string[];
  summaries: BatchSummary[];
  hasMore: boolean;
}

/** Drains ready batches inside one gate callback so marking, sending, and any clear stay ordered. */
export function createPendingDeliverer<TContext>(options: {
  gate: DeliveryGate;
  collect: (ctx: TContext, inflight: Set<string>) => Promise<DeliveryBatch | null>;
  send: (ctx: TContext, batch: DeliveryBatch, triggerTurn: boolean) => void | Promise<void>;
}): (ctx: TContext, triggerTurn: boolean) => Promise<void> {
  return async (ctx, triggerTurn) => {
    await options.gate.run(async (inflight) => {
      for (;;) {
        const batch = await options.collect(ctx, inflight);
        if (!batch) return;
        try {
          // Append overflow first so a single wake sees the whole backlog.
          const sent = options.send(ctx, batch, triggerTurn && !batch.hasMore);
          if (sent) await sent;
        } catch (error) {
          for (const id of batch.runIds) inflight.delete(id);
          throw error;
        }
        if (!batch.hasMore) return;
      }
    });
  };
}

export function deliveredRunIds(branch: readonly BranchNode[]): Set<string> {
  const ids = new Set<string>();
  const addFrom = (details: unknown) => {
    if (!details || typeof details !== "object" || !("runIds" in details)) return;
    if (Array.isArray(details.runIds)) {
      for (const id of details.runIds) if (typeof id === "string") ids.add(id);
    }
  };
  for (const entry of branch) {
    if (entry.type === "custom_message" && entry.customType === RESULTS_TYPE) {
      addFrom(entry.details);
    }
    if (entry.type === "custom" && entry.customType === DISMISSED_TYPE) {
      addFrom(entry.data);
    }
    if (
      entry.message?.role === "toolResult" &&
      entry.message.toolName === "subagent_control" &&
      !entry.message.isError
    ) {
      addFrom(entry.message.details);
    }
  }
  return ids;
}

export function coalesceDelayMs(): number {
  const raw = process.env.PI_SUBAGENTS_COALESCE_MS;
  if (raw === undefined) return COALESCE_MS;
  const parsed = Number(raw);
  return Number.isSafeInteger(parsed) && parsed >= 0 && parsed <= 60_000 ? parsed : COALESCE_MS;
}

/** Simple in-memory concurrency limiter for a parent Pi process. */
export class ConcurrencyGate {
  private active = 0;
  private readonly queue: { max: number; wake: () => void }[] = [];

  private makeRelease(): () => void {
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.active -= 1;
      const idx = this.queue.findIndex((waiter) => this.active < waiter.max);
      if (idx >= 0) {
        const [waiter] = this.queue.splice(idx, 1);
        // Transfer the slot synchronously before resolving the waiter's microtask.
        this.active += 1;
        waiter?.wake();
      }
    };
  }

  /** Accounts for an already-running child reattached on reload/resume. */
  holdExisting(): () => void {
    this.active += 1;
    return this.makeRelease();
  }

  async acquire(
    maxConcurrent: number,
    signal?: AbortSignal,
    onWait?: () => void,
  ): Promise<() => void> {
    if (signal?.aborted) throw new Error("Aborted before launch");
    if (this.active < maxConcurrent) return this.holdExisting();
    onWait?.();
    await new Promise<void>((resolve, reject) => {
      const waiter = {
        max: maxConcurrent,
        wake: () => {
          signal?.removeEventListener("abort", onAbort);
          resolve();
        },
      };
      const onAbort = () => {
        const idx = this.queue.indexOf(waiter);
        if (idx >= 0) this.queue.splice(idx, 1);
        reject(new Error("Aborted while queued"));
      };
      this.queue.push(waiter);
      signal?.addEventListener("abort", onAbort, { once: true });
    });
    const release = this.makeRelease();
    if (signal?.aborted) {
      release();
      throw new Error("Aborted before launch");
    }
    return release;
  }
}

export interface RunOutcome {
  run: RunRecord;
  result: ResultFile | null;
}

export interface ActiveRun {
  run: RunRecord;
  done: Promise<RunOutcome>;
  cancel: () => Promise<RunRecord["status"]>;
  /** Stops local watchers/timers without cancelling the child process (for reload/switch). */
  detach: () => void;
}

function signalProcessGroup(pid: number, sig: NodeJS.Signals): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(-pid, sig);
    return true;
  } catch {
    try {
      process.kill(pid, sig);
      return true;
    } catch {
      return false;
    }
  }
}

async function waitForExit(
  location: RexLocation,
  timeoutMs: number,
  intervalMs: number,
): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if ((await observeProcess(location)).process.state === "exited") return true;
    await delay(intervalMs);
  }
  return (await observeProcess(location)).process.state === "exited";
}

export async function terminateRexPane(location: RexLocation, keepOpen: boolean): Promise<boolean> {
  const obs = await observeProcess(location);
  if (obs.process.state === "live" && obs.process.pid) {
    if (signalProcessGroup(obs.process.pid, "SIGTERM")) {
      const exited = await waitForExit(location, 5_000, 200);
      if (!exited && signalProcessGroup(obs.process.pid, "SIGKILL")) {
        await waitForExit(location, 2_000, 100);
      }
    }
  }
  if (!keepOpen && obs.location) {
    await closeBlock(obs.location).catch(() => undefined);
  }
  return (await observeProcess(location)).process.state === "exited";
}

/**
 * Prepares a run record, creates optional worktree, spawns Pi in Rex, and returns
 * a handle that resolves when the subagent completes, is taken over, or is cancelled.
 */
export interface LaunchStageInfo {
  id: string;
  label: string;
  access: RunRecord["access"];
  worktree: boolean;
  stage: string;
  createdAt: number;
}

export async function launchSubagent(options: {
  input: LaunchInput;
  ctx: ExtensionContext;
  entry: string;
  events: RexEvents;
  gate: ConcurrencyGate;
  liveRuns: Map<string, ActiveRun>;
  reservedRepos: Map<string, { id: string; label: string }>;
  signal?: AbortSignal;
  onStage?: (info: LaunchStageInfo) => void;
  onChange?: (run: RunRecord) => void;
  onWaiting?: (run: RunRecord) => void;
}): Promise<ActiveRun> {
  const {
    input,
    ctx,
    entry,
    events,
    gate,
    liveRuns,
    reservedRepos,
    signal,
    onStage,
    onChange,
    onWaiting,
  } = options;
  if (!input.task.trim()) throw new Error("Subagent task must not be empty");

  const rex = await requireLocalRex();
  const config = await readConfig();
  const parentModel: ModelSettings | undefined = ctx.model
    ? { provider: ctx.model.provider, model: ctx.model.id, thinking: ctx.thinkingLevel ?? "off" }
    : undefined;
  const model = resolveModelSettings(parentModel, input, (p, id) => ctx.modelRegistry.find(p, id));
  let requestedCwd = await resolveWorkingDir(ctx.cwd, input.cwd);
  let baseRepo = await findRepoRoot(requestedCwd);
  const runAccess = input.access ?? "write";

  let continueSessionFile: string | undefined;
  let continuedWorktree: RunRecord["continuedWorktree"];
  if (input.continueFrom) {
    const prev = await readRun(input.continueFrom);
    if (!isTerminal(prev.status)) throw new Error(`Run ${prev.id} is still running`);
    const prevResult = await readResult(prev.id);
    const sessionFile = prevResult?.sessionFile ?? prev.sessionFile;
    if (!sessionFile) throw new Error(`Run ${prev.id} has no saved session to continue from`);
    try {
      await access(sessionFile, constants.R_OK);
      if (!(await stat(sessionFile)).isFile()) throw new Error("Not a file");
    } catch {
      throw new Error(`Session file for run ${prev.id} does not exist on disk: ${sessionFile}`);
    }
    continueSessionFile = sessionFile;
    const kept =
      prev.worktree?.removedAt === undefined
        ? (prev.worktree ?? prev.continuedWorktree)
        : undefined;
    if (kept && !input.cwd && !input.worktree) {
      const wtStat = await stat(kept.path).catch(() => null);
      if (wtStat?.isDirectory()) {
        requestedCwd = await realpath(kept.path);
        baseRepo = await findRepoRoot(requestedCwd);
        continuedWorktree = { path: kept.path, branch: kept.branch };
      }
    }
  }

  const id = randomBytes(10).toString("hex");
  const label = sanitizeLabel(input.label, `sub-${id.slice(0, 6)}`);
  const createdAt = Date.now();
  const placement = input.placement ?? config.placement;
  const keepOpen = config.keepOpen;

  // Synchronous reservation eliminates the parallel-call TOCTOU race for non-worktree writers.
  let reservedRepoKey: string | null = null;
  if (runAccess === "write" && !input.worktree && baseRepo) {
    const existing = reservedRepos.get(baseRepo);
    if (existing) {
      throw new Error(
        `Another writer (${existing.label}, ${existing.id}) is already running in ${baseRepo}. Pass worktree: true for parallel writers, or access: "inspect" / "read" for non-editing work.`,
      );
    }
    reservedRepos.set(baseRepo, { id, label });
    reservedRepoKey = baseRepo;
  }

  const releaseRepo = () => {
    if (reservedRepoKey && reservedRepos.get(reservedRepoKey)?.id === id) {
      reservedRepos.delete(reservedRepoKey);
    }
  };

  let effectiveCwd = requestedCwd;
  let worktree: RunRecord["worktree"];
  let releaseSlot: (() => void) | undefined;
  let run: RunRecord | undefined;

  try {
    if (input.worktree) {
      if (!baseRepo) throw new Error(`worktree: true requires a git repository (${requestedCwd})`);
      onStage?.({
        id,
        label,
        access: runAccess,
        worktree: true,
        stage: "creating worktree…",
        createdAt,
      });
      const created = await createWorktree(baseRepo, requestedCwd, label, id);
      worktree = created.worktree;
      effectiveCwd = created.cwd;
    }

    const paths = runPaths(id);
    await ensurePrivateDir(stateDir());
    await ensurePrivateDir(paths.dir);
    await ensurePrivateDir(paths.sessionDir);
    await writeFile(paths.task, `# Delegated task\n\n${input.task}\n`, { mode: 0o600 });

    run = {
      version: 2,
      id,
      label,
      parentSessionId: ctx.sessionManager.getSessionId(),
      cwd: effectiveCwd,
      repoRoot: worktree ? worktree.path : baseRepo,
      access: runAccess,
      background: input.background === true,
      placement,
      keepOpen,
      model,
      continueFrom: input.continueFrom ?? null,
      ...(continuedWorktree ? { continuedWorktree } : {}),
      ...(worktree ? { worktree } : {}),
      rex: null,
      status: "queued",
      waiting: null,
      sessionFile: null,
      diagnostic: null,
      createdAt,
      finishedAt: null,
    };
    await writeRun(run);

    releaseSlot = await gate.acquire(config.maxConcurrent, signal, () => {
      onStage?.({
        id,
        label,
        access: runAccess,
        worktree: input.worktree === true,
        stage: "queued…",
        createdAt,
      });
    });
    if (signal?.aborted) throw new Error("Aborted before launch");

    const argv = await buildChildArgv(run, entry, input.task, continueSessionFile);
    const opened = await openPaneWithPlacement({
      sessionId: rex.sessionId,
      parentWindowId: rex.windowId,
      parentBlockId: rex.blockId ?? process.env.REX_BLOCK,
      label,
      cwd: effectiveCwd,
      placement,
      keepOpen,
      argv,
    });
    run.rex = opened.location;
    run.placement = opened.placement;
    if (opened.warning) {
      run.diagnostic = opened.warning;
      ctx.ui?.notify(opened.warning, "warning");
    }
    if (signal?.aborted) throw new Error("Aborted during launch");
    run.status = "running";
    await writeRun(run);
  } catch (error) {
    releaseSlot?.();
    releaseRepo();
    if (run) {
      let stopped = true;
      if (run.rex) {
        stopped = await terminateRexPane(run.rex, false).catch(() => false);
      }
      if (run.worktree && stopped) {
        run.worktree = await finishWorktree(run.worktree);
      }
      run.status = signal?.aborted ? "cancelled" : "failed";
      run.diagnostic = errorText(error);
      run.finishedAt = Date.now();
      await writeRun(run).catch(() => undefined);
    } else if (worktree) {
      await finishWorktree(worktree);
    }
    throw error;
  }

  return attachToRun({
    run,
    events,
    liveRuns,
    releaseSlot,
    releaseRepo,
    signal: run.background ? undefined : signal,
    onChange,
    onWaiting,
  });
}

/** Attaches event-driven watching to an already-started run (used on launch and reload/resume). */
export function attachToRun(options: {
  run: RunRecord;
  events: RexEvents;
  liveRuns: Map<string, ActiveRun>;
  releaseSlot?: () => void;
  releaseRepo?: () => void;
  signal?: AbortSignal;
  onChange?: (run: RunRecord) => void;
  onWaiting?: (run: RunRecord) => void;
}): ActiveRun {
  const { run, events, liveRuns, releaseSlot, releaseRepo, signal, onChange, onWaiting } = options;
  const blockId = run.rex?.blockId;
  let cancelled = false;
  let detached = false;
  let finalizePromise: Promise<void> | undefined;
  let checking = false;
  let recheckNeeded = false;
  let cancelPromise: Promise<RunRecord["status"]> | undefined;
  const pendingFinalize = (): Promise<void> | undefined => finalizePromise;
  const isClosed = () => detached || finalizePromise !== undefined;
  let settleDone: (outcome: RunOutcome) => void = () => undefined;
  let rejectDone: (error: unknown) => void = () => undefined;
  const done = new Promise<RunOutcome>((resolve, reject) => {
    settleDone = resolve;
    rejectDone = reject;
  });

  const paths = runPaths(run.id);
  let watcher: FSWatcher | undefined;
  let fallbackTimer: ReturnType<typeof setInterval> | undefined;
  const persistRun = (swallow = true): Promise<void> => {
    const pending = writeRun(run);
    return swallow ? pending.catch(() => undefined) : pending;
  };

  const cleanup = () => {
    watcher?.close();
    watcher = undefined;
    clearInterval(fallbackTimer);
    fallbackTimer = undefined;
    if (blockId) {
      events.changes.off(blockId, onRexEvent);
      events.unwatch(blockId);
    }
    signal?.removeEventListener("abort", onAbort);
    liveRuns.delete(run.id);
    releaseRepo?.();
    releaseSlot?.();
  };

  const detach = () => {
    if (isClosed()) return;
    detached = true;
    cleanup();
  };

  const finalize = (forced?: {
    status: RunRecord["status"];
    result?: ResultFile | null;
    diagnostic?: string | null;
  }): Promise<void> => {
    if (finalizePromise) return finalizePromise;
    if (detached) return Promise.resolve();
    finalizePromise = Promise.resolve().then(async () => {
      try {
        let result: ResultFile | null = null;
        let resultError: unknown;
        if (forced?.result !== undefined) {
          result = forced.result;
        } else {
          try {
            result = await readResult(run.id);
          } catch (error) {
            resultError = error;
          }
        }
        const taken = await isTakenOver(run.id);
        run.waiting = null;

        if (result && !taken) {
          run.sessionFile = result.sessionFile;
          run.model = result.model;
          if (result.keptOpenForFocus) run.keptOpenForFocus = true;
        }

        if (taken && !result) {
          run.status = "taken_over";
        } else if (cancelled) {
          run.status = "cancelled";
        } else if (forced) {
          run.status = forced.status;
          if (forced.diagnostic) run.diagnostic = forced.diagnostic;
        } else if (resultError) {
          run.status = "failed";
          run.diagnostic = `Corrupt result.json: ${errorText(resultError)}`;
        } else if (result) {
          run.status = result.outcome;
        } else {
          run.status = "failed";
          const tail = run.rex ? await screenTail(run.rex) : null;
          run.diagnostic = tail
            ? `Exited without writing a result.\nLast terminal lines:\n${tail}`
            : "Exited without writing a result.";
        }

        if (run.worktree && run.status !== "taken_over") {
          run.worktree = await finishWorktree(run.worktree, {
            keepOpen: Boolean(result?.keptOpenForFocus),
          });
        }
        run.finishedAt = Date.now();
        await persistRun(false);
        onChange?.(run);
        settleDone({ run, result });
      } catch (error) {
        rejectDone(error);
      }
    });
    cleanup();
    return finalizePromise;
  };

  const checkDiskAndProcess = async () => {
    if (isClosed()) return;
    if (checking) {
      recheckNeeded = true;
      return;
    }
    checking = true;
    try {
      do {
        recheckNeeded = false;
        if (isClosed()) return;
        if (await isTakenOver(run.id)) {
          await finalize({ status: "taken_over", result: null });
          return;
        }
        let result: ResultFile | null = null;
        try {
          result = await readResult(run.id);
        } catch (error) {
          await finalize({
            status: "failed",
            result: null,
            diagnostic: `Corrupt result.json: ${errorText(error)}`,
          });
          return;
        }
        if (result) {
          if (run.rex && !result.keptOpenForFocus) {
            const deadline = Date.now() + 3_000;
            while (Date.now() < deadline && !isClosed()) {
              const obs = await observeProcess(run.rex);
              if (obs.process.state === "exited") break;
              await delay(150);
            }
          }
          await finalize({ status: result.outcome, result });
          return;
        }
        if (run.rex) {
          const obs = await observeProcess(run.rex);
          if (obs.process.state === "exited") {
            await finalize();
            return;
          }
        }
      } while (recheckNeeded && !isClosed());
    } finally {
      checking = false;
    }
  };

  const onRexEvent = (event: BlockEvent) => {
    if (isClosed()) return;
    if (event.name === "child_exited") {
      void checkDiskAndProcess().catch(() => undefined);
      return;
    }
    if (event.name === "program_status_changed") {
      const payload =
        event.payload && typeof event.payload === "object"
          ? (event.payload as Record<string, unknown>)
          : null;
      const rec =
        payload?.record && typeof payload.record === "object"
          ? (payload.record as Record<string, unknown>)
          : null;
      if (rec?.state === "blocked") {
        run.waiting = {
          kind: typeof rec.kind === "string" ? rec.kind : "input",
          title:
            typeof rec.msg === "string"
              ? rec.msg
              : typeof rec.title === "string"
                ? rec.title
                : "Waiting for input",
          since: Date.now(),
        };
        void persistRun();
        onWaiting?.(run);
        onChange?.(run);
      } else if (run.waiting) {
        run.waiting = null;
        void persistRun();
        onChange?.(run);
      }
    }
  };

  const cancelRun = (): Promise<RunRecord["status"]> => {
    if (cancelPromise) return cancelPromise;
    cancelPromise = (async () => {
      const waitIfFinalizing = async (): Promise<RunRecord["status"] | null> => {
        const inflight = pendingFinalize();
        if (!inflight) return null;
        await inflight;
        return run.status;
      };

      const already = await waitIfFinalizing();
      if (already !== null) return already;
      if (detached) return run.status;
      if (await isTakenOver(run.id)) {
        await finalize({ status: "taken_over", result: null });
        return run.status;
      }
      const afterTaken = await waitIfFinalizing();
      if (afterTaken !== null) return afterTaken;
      const existing = await readResult(run.id).catch(() => null);
      if (existing && (existing.outcome === "completed" || existing.keptOpenForFocus)) {
        if (run.rex && !existing.keptOpenForFocus) await waitForExit(run.rex, 3_000, 150);
        await finalize({ status: existing.outcome, result: existing });
        return run.status;
      }
      const afterExisting = await waitIfFinalizing();
      if (afterExisting !== null) return afterExisting;
      cancelled = true;
      if (run.rex) {
        const stopped = await terminateRexPane(run.rex, run.keepOpen);
        const afterStop = await waitIfFinalizing();
        if (afterStop !== null) return afterStop;
        if (!stopped) {
          // Rex couldn't confirm process exit (e.g. unreachable with keepOpen: true); keep reservation
          // and allow retrying cancel instead of pretending the writer stopped.
          cancelled = false;
          cancelPromise = undefined;
          return run.status;
        }
      }
      const raced = await readResult(run.id).catch(() => null);
      if (raced && (raced.outcome === "completed" || raced.keptOpenForFocus)) {
        cancelled = false;
        await finalize({ status: raced.outcome, result: raced });
        return run.status;
      }
      await finalize({ status: "cancelled", result: null });
      return run.status;
    })();
    return cancelPromise;
  };

  const onAbort = () => {
    void cancelRun();
  };

  if (blockId) {
    events.watch(blockId);
    events.changes.on(blockId, onRexEvent);
  }
  try {
    watcher = watch(paths.dir, () => {
      void checkDiskAndProcess().catch(() => undefined);
    });
  } catch {
    // Fallback interval covers environments where fs.watch isn't available.
  }
  // Lightweight safety check ONLY while this run is actively live (cleared immediately on exit).
  fallbackTimer = setInterval(() => {
    void checkDiskAndProcess().catch(() => undefined);
  }, 1500);
  signal?.addEventListener("abort", onAbort, { once: true });

  const handle: ActiveRun = { run, done, cancel: cancelRun, detach };
  liveRuns.set(run.id, handle);
  onChange?.(run);
  if (signal?.aborted) {
    void cancelRun();
  } else {
    void checkDiskAndProcess().catch(() => undefined);
  }
  return handle;
}
