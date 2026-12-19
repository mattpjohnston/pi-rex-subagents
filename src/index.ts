import { fileURLToPath } from "node:url";
import { setTimeout as delay } from "node:timers/promises";
import type {
  ExtensionAPI,
  ExtensionContext,
  MessageRenderer,
  SessionBoundaryDraft,
  Theme,
  ToolDefinition,
} from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { registerCommands, registerDrawerShortcuts, statusLine } from "./commands.ts";
import {
  attachToRun,
  coalesceDelayMs,
  ConcurrencyGate,
  createDeliveryGate,
  createPendingDeliverer,
  deliveredRunIds,
  DISMISSED_TYPE,
  formatCancelOutcome,
  formatRunResult,
  LaunchInput,
  launchSubagent,
  packBatchResults,
  RESULTS_TYPE,
  resultProblem,
  sanitizeLabel,
  type ActiveRun,
  type BatchSummary,
  type DeliveryBatch,
  type LaunchStageInfo,
} from "./launch.ts";
import { registerReporter } from "./reporter.ts";
import { observeProcess, RexEvents, screenTail } from "./rex.ts";
import {
  cleanupOldRuns,
  errorText,
  isTakenOver,
  isTerminal,
  listRuns,
  readConfig,
  readResult,
  readRun,
  runPaths,
  writeRun,
  type ResultFile,
  type RunRecord,
} from "./store.ts";
import { finishWorktree } from "./worktree.ts";

const ENTRY = fileURLToPath(import.meta.url);
const RUNTIME_CHANNEL = "pi-rex-subagents:runtime";
// eslint-disable-next-line no-control-regex
const ANSI_RE = /\x1b\[[0-9;]*m/g;

interface ResultsDetails {
  runIds: string[];
  summaries?: BatchSummary[];
  full?: boolean;
}

export interface SubagentToolDetails {
  runId: string;
  label?: string;
  status?: RunRecord["status"];
  mode?: "read" | "inspect" | "worktree" | "write";
  background?: boolean;
  elapsedMs?: number;
  worktreeBranch?: string;
  worktreeKept?: string;
  preview?: string;
}

const ControlInput = Type.Object(
  {
    operation: Type.Union([Type.Literal("list"), Type.Literal("wait"), Type.Literal("cancel")]),
    runId: Type.Optional(Type.String()),
    runIds: Type.Optional(Type.Array(Type.String(), { minItems: 1, maxItems: 30 })),
    timeoutSeconds: Type.Optional(Type.Integer({ minimum: 1, maximum: 3600 })),
  },
  { additionalProperties: false },
);

/** Prevents duplicate registration if loaded twice; /reload resets listeners cleanly. */
function claimRuntime(events: ExtensionAPI["events"]): boolean {
  let claimed = false;
  const probe = events.on(RUNTIME_CHANNEL, (data) => {
    if (data && typeof data === "object" && "pong" in data && data.pong === true) claimed = true;
  });
  events.emit(RUNTIME_CHANNEL, { ping: true });
  probe();
  if (claimed) return false;
  events.on(RUNTIME_CHANNEL, (data) => {
    if (data && typeof data === "object" && "ping" in data && data.ping === true) {
      events.emit(RUNTIME_CHANNEL, { pong: true });
    }
  });
  return true;
}

/** Approximate terminal cell width for plain text (conservative for wide chars/emoji). */
function charWidth(codePoint: number): number {
  if (codePoint <= 0x1f || (codePoint >= 0x7f && codePoint <= 0x9f)) return 0;
  if (
    codePoint >= 0x1100 &&
    (codePoint <= 0x115f ||
      codePoint === 0x2329 ||
      codePoint === 0x232a ||
      (codePoint >= 0x2e80 && codePoint <= 0xa4cf && codePoint !== 0x303f) ||
      (codePoint >= 0xac00 && codePoint <= 0xd7a3) ||
      (codePoint >= 0xf900 && codePoint <= 0xfaff) ||
      (codePoint >= 0xfe10 && codePoint <= 0xfe19) ||
      (codePoint >= 0xfe30 && codePoint <= 0xfe6f) ||
      (codePoint >= 0xff00 && codePoint <= 0xff60) ||
      (codePoint >= 0xffe0 && codePoint <= 0xffe6) ||
      codePoint >= 0x1f000)
  ) {
    return 2;
  }
  return 1;
}

function visibleWidth(text: string): number {
  const clean = text.replace(ANSI_RE, "").replace(/\r/g, "").replace(/\t/g, "  ");
  let cols = 0;
  for (const ch of clean) cols += charWidth(ch.codePointAt(0) ?? 0);
  return cols;
}

/** Clips plain text to at most maxCols visible terminal cells, never overflowing width. */
function clipPlain(text: string, maxCols: number): string {
  const clean = text.replace(ANSI_RE, "").replace(/\r/g, "").replace(/\t/g, "  ");
  if (maxCols <= 0) return "";
  if (visibleWidth(clean) <= maxCols) return clean;
  if (maxCols === 1) return "…";
  let out = "";
  let cols = 0;
  for (const ch of clean) {
    const w = charWidth(ch.codePointAt(0) ?? 0);
    if (cols + w > maxCols - 1) break;
    out += ch;
    cols += w;
  }
  return `${out}…`;
}

function wrapPlain(text: string, maxCols: number): string[] {
  const limit = Math.max(1, maxCols);
  const out: string[] = [];
  for (const raw of text
    .replace(ANSI_RE, "")
    .replace(/\r\n?/g, "\n")
    .replace(/\t/g, "  ")
    .split("\n")) {
    if (visibleWidth(raw) <= limit) {
      out.push(raw);
      continue;
    }
    let line = "";
    let cols = 0;
    for (const ch of raw) {
      const w = charWidth(ch.codePointAt(0) ?? 0);
      if (cols + w > limit && line.length > 0) {
        out.push(line);
        line = ch;
        cols = w;
      } else {
        line += ch;
        cols += w;
      }
    }
    if (line) out.push(line);
  }
  return out;
}

function formatDuration(ms: number | undefined): string {
  if (ms === undefined || ms < 0) return "";
  if (ms < 1000) return `${ms}ms`;
  const secs = ms / 1000;
  return secs < 60 ? `${secs.toFixed(1)}s` : `${Math.floor(secs / 60)}m${Math.round(secs % 60)}s`;
}

function makeTextComponent(buildLines: (width: number) => string[]) {
  return {
    invalidate() {},
    render(width: number): string[] {
      return buildLines(Math.max(1, width));
    },
  };
}

/**
 * Quiet 1-line renderer for background subagent deliveries, replacing Pi's default
 * full-width purple custom-message box. Press Ctrl+O to inspect the raw payload.
 */
export const renderSubagentResults: MessageRenderer<ResultsDetails> = (message, options, theme) => {
  const summaries = message.details?.summaries ?? [];
  const count = summaries.length || message.details?.runIds?.length || 1;
  const expanded = options.expanded || message.details?.full;
  const problem = summaries.find((s) => s.problem);
  const list = problem
    ? `${sanitizeLabel(problem.label, problem.runId)} (${problem.status}): ${problem.problem}${count > 1 ? ` · +${count - 1} more` : ""}`
    : summaries.length
      ? summaries.map((s) => `${sanitizeLabel(s.label, s.runId)} (${s.status})`).join(", ")
      : `${count} run(s)`;
  const pad = " ".repeat(Math.max(0, options.outputPad));
  const hint = expanded ? "" : ` (${options.keyHint("app.tools.expand", "to expand")})`;
  const hintCols = visibleWidth(hint);

  return makeTextComponent((width) => {
    const innerWidth = Math.max(1, width - pad.length * 2);
    const headerPlain = problem ? `✗ ${list}` : `↳ subagents finished: ${list}`;
    const showHint = !expanded && innerWidth > hintCols + (problem ? visibleWidth(headerPlain) : 8);
    const headerBudget = showHint ? innerWidth - hintCols : innerWidth;
    const clipped = clipPlain(headerPlain, headerBudget);
    const lines = [
      `${pad}${theme.fg(problem ? "error" : "muted", clipped)}${showHint ? hint : ""}`,
    ];
    if (!expanded) return lines;

    const raw =
      typeof message.content === "string"
        ? message.content
        : message.content
            .filter((part) => part.type === "text")
            .map((part) => part.text)
            .join("\n");
    lines.push("");
    for (const line of wrapPlain(raw, innerWidth)) {
      lines.push(`${pad}${theme.fg("dim", line)}`);
    }
    return lines;
  });
};

export const renderSubagentCall: NonNullable<
  ToolDefinition<typeof LaunchInput, SubagentToolDetails>["renderCall"]
> = (args, theme) => {
  const tags: string[] = [];
  if (args?.access && args.access !== "write") tags.push(args.access);
  if (args?.worktree) tags.push("worktree");
  if (args?.background) tags.push("bg");
  if (args?.placement && args.placement !== "tab") tags.push(args.placement);
  if (args?.model?.trim()) {
    const m = args.model.trim();
    const p = args.provider?.trim();
    tags.push(p && !m.startsWith(`${p}/`) ? `${p}/${m}` : m);
  } else if (args?.provider?.trim()) {
    tags.push(args.provider.trim());
  }
  if (args?.thinking) tags.push(`thinking:${args.thinking}`);
  if (args?.continueFrom?.trim()) tags.push(`continue:${args.continueFrom.trim().slice(0, 8)}`);
  const label = sanitizeLabel(args?.label, "subagent");
  const badgePlain = tags.length ? ` [${tags.join(" · ")}]` : "";
  const firstLine = (args?.task ?? "").trim().split("\n")[0]?.trim() ?? "";

  return makeTextComponent((width) => {
    const prefixCols = visibleWidth("subagent ");
    const badgeCols = visibleWidth(badgePlain);
    const showBadge = badgePlain.length > 0 && width > prefixCols + badgeCols + 4;
    const labelBudget = Math.max(1, width - prefixCols - (showBadge ? badgeCols : 0));
    const clippedLabel = clipPlain(label, labelBudget);
    const badge = showBadge ? theme.fg("muted", badgePlain) : "";
    const lines = [`${theme.fg("toolTitle", theme.bold("subagent"))} ${clippedLabel}${badge}`];
    if (firstLine && width > 4) {
      lines.push(theme.fg("dim", `  ${clipPlain(firstLine, width - 2)}`));
    }
    return lines;
  });
};

export const renderSubagentResult: NonNullable<
  ToolDefinition<typeof LaunchInput, SubagentToolDetails>["renderResult"]
> = (result, options, theme) => {
  const details = result.details;
  const rawText = result.content
    .filter((part) => part.type === "text")
    .map((part) => part.text)
    .join("\n");

  return makeTextComponent((width) => {
    const inner = Math.max(1, width - 2);
    if (options.isPartial) {
      const status = rawText.trim() || "running…";
      return [theme.fg("muted", `  ${clipPlain(`▸ ${status}`, inner)}`)];
    }

    if (options.expanded) {
      return wrapPlain(rawText, inner).map((line) => `  ${theme.fg("toolOutput", line)}`);
    }

    if (!details) {
      const errLines = wrapPlain(rawText.trim() || "Tool call failed", inner).slice(0, 3);
      return [
        `  ${theme.fg("error", "✗")} ${theme.fg("muted", "error")}`,
        ...errLines.map((line) => `  ${theme.fg("error", line)}`),
      ];
    }

    if (details.background) {
      const wt = details.worktreeBranch ? ` · ${details.worktreeBranch}` : "";
      return [theme.fg("muted", `  ${clipPlain(`↳ running in background${wt}`, inner)}`)];
    }

    const ok = details.status === "completed";
    const icon = ok ? "✓" : details.status === "taken_over" ? "↗" : "✗";
    const color: Parameters<Theme["fg"]>[0] = ok
      ? "success"
      : details.status === "taken_over"
        ? "warning"
        : "error";
    const dur = formatDuration(details.elapsedMs);
    const meta = clipPlain(
      [details.status ?? "done", dur].filter(Boolean).join(" · "),
      Math.max(1, inner - 2),
    );
    const lines = [`  ${theme.fg(color, icon)} ${theme.fg("muted", meta)}`];
    if (details.worktreeBranch) {
      const note = details.worktreeKept ? ` (${details.worktreeKept})` : " (cleaned up)";
      lines.push(
        theme.fg("dim", `  ${clipPlain(`branch: ${details.worktreeBranch}${note}`, inner)}`),
      );
    }
    if (details.preview) {
      for (const line of wrapPlain(details.preview, inner).slice(0, 3)) {
        lines.push(`  ${theme.fg("toolOutput", line)}`);
      }
    }
    return lines;
  });
};

export interface ControlToolDetails {
  operation?: "list" | "wait" | "cancel";
  runIds?: string[];
  runs?: { runId: string; label: string; status: RunRecord["status"] }[];
  outcome?: RunRecord["status"];
  label?: string;
  summaries?: BatchSummary[];
  failedReads?: string[];
  overflowed?: string[];
  stillRunning?: string[];
}

export const renderControlCall: NonNullable<
  ToolDefinition<typeof ControlInput, ControlToolDetails>["renderCall"]
> = (args, theme) => {
  const op = args?.operation ?? "list";
  let target = "";
  if (op === "cancel" && args?.runId) target = ` ${args.runId.slice(0, 8)}`;
  else if (op === "wait") {
    const count = args?.runIds?.length ?? (args?.runId ? 1 : 0);
    target =
      count === 1 && (args?.runIds?.[0] || args?.runId)
        ? ` ${(args.runIds?.[0] ?? args.runId ?? "").slice(0, 8)}`
        : count > 1
          ? ` ${count} runs`
          : "";
  }
  return makeTextComponent((width) => [
    clipPlain(`${theme.fg("toolTitle", theme.bold("subagent_control"))} ${op}${target}`, width),
  ]);
};

export const renderControlResult: NonNullable<
  ToolDefinition<typeof ControlInput, ControlToolDetails>["renderResult"]
> = (result, options, theme) => {
  const details = result.details;
  const rawText = result.content
    .filter((part) => part.type === "text")
    .map((part) => part.text)
    .join("\n");

  return makeTextComponent((width) => {
    const inner = Math.max(1, width - 2);
    if (options.isPartial) {
      return [theme.fg("muted", `  ${clipPlain(`▸ ${rawText.trim() || "working…"}`, inner)}`)];
    }
    if (options.expanded) {
      return wrapPlain(rawText, inner).map((line) => `  ${theme.fg("toolOutput", line)}`);
    }
    if (!details) {
      const errLines = wrapPlain(rawText.trim() || "Tool call failed", inner).slice(0, 3);
      return [
        `  ${theme.fg("error", "✗")} ${theme.fg("muted", "error")}`,
        ...errLines.map((line) => `  ${theme.fg("error", line)}`),
      ];
    }
    if (details.operation === "list" && details.runs) {
      const list = details.runs;
      if (list.length === 0) return [`  ${theme.fg("muted", "0 runs")}`];
      const summary = list
        .map((r) => `${sanitizeLabel(r.label, r.runId)} (${r.status})`)
        .join(", ");
      return [
        `  ${theme.fg("success", "✓")} ${theme.fg("muted", clipPlain(`${list.length} runs: ${summary}`, Math.max(1, inner - 2)))}`,
      ];
    }
    if (details.operation === "cancel") {
      const ok = details.outcome === "cancelled";
      const taken = details.outcome === "taken_over";
      const icon = ok ? "✓" : taken ? "↗" : "✗";
      const color: Parameters<Theme["fg"]>[0] = ok ? "success" : taken ? "warning" : "error";
      const summary = rawText.trim().split("\n")[0] ?? details.outcome ?? "done";
      return [
        `  ${theme.fg(color, icon)} ${theme.fg("muted", clipPlain(summary, Math.max(1, inner - 2)))}`,
      ];
    }
    const returned = details.runIds?.length ?? 0;
    const failedCount = details.failedReads?.length ?? 0;
    const overflowCount = details.overflowed?.length ?? 0;
    const runningCount = details.stillRunning?.length ?? 0;
    const parts = [`${returned} returned`];
    if (failedCount > 0) parts.push(`${failedCount} unreadable`);
    if (overflowCount > 0) parts.push(`${overflowCount} omitted`);
    if (runningCount > 0) parts.push(`${runningCount} running`);
    const failed = details.summaries?.find((s) => s.problem || s.status !== "completed");
    const problem = failed
      ? `${sanitizeLabel(failed.label, failed.runId)} (${failed.status})${failed.problem ? `: ${failed.problem}` : ""}`
      : rawText
          .split("\n")
          .find((line) => line.startsWith("wait error:") || line.startsWith("wait refused:"));
    const icon = failedCount || problem ? theme.fg("error", "✗") : theme.fg("success", "✓");
    const lines = [
      `  ${icon} ${theme.fg("muted", clipPlain(parts.join(" · "), Math.max(1, inner - 2)))}`,
    ];
    if (problem) lines.push(`  ${theme.fg("error", clipPlain(problem, inner))}`);
    return lines;
  });
};

export default async function (pi: ExtensionAPI): Promise<void> {
  if (!claimRuntime(pi.events)) return;
  registerDrawerShortcuts(pi);

  // Child subagent process: register only the lightweight reporter (flat depth = 1).
  const childRunId = process.env.PI_SUBAGENTS_RUN_ID;
  if (childRunId) {
    const run = await readRun(childRunId);
    registerReporter(pi, run);
    return;
  }

  pi.registerMessageRenderer<ResultsDetails>(RESULTS_TYPE, renderSubagentResults);

  const { piNotifications, piAutoWake } = await readConfig();
  const events = new RexEvents();
  const gate = new ConcurrencyGate();
  const liveRuns = new Map<string, ActiveRun>();
  const pendingRuns = new Map<string, LaunchStageInfo>();
  const reservedRepos = new Map<string, { id: string; label: string }>();
  const deliveries = createDeliveryGate();
  const activeWaits = new Set<Set<string>>();
  const suppressedDeliveries = new Set<string>();
  let context: ExtensionContext | undefined;
  let coalesceTimer: ReturnType<typeof setTimeout> | undefined;

  const updateWidget = () => {
    if (!context) return;
    const lines = [
      ...[...liveRuns.values()].map((entry) => ({
        waiting: Boolean(entry.run.waiting),
        createdAt: entry.run.createdAt,
        line: sanitizeLabel(entry.run.label, entry.run.id),
      })),
      ...[...pendingRuns.values()].map((info) => ({
        waiting: false,
        createdAt: info.createdAt,
        line: `${sanitizeLabel(info.label, info.id)} ${info.stage}`,
      })),
    ].sort((a, b) => Number(b.waiting) - Number(a.waiting) || a.createdAt - b.createdAt);
    const waiting = lines.filter((entry) => entry.waiting).length;
    const labels = lines
      .slice(0, 3)
      .map((entry) => clipPlain(entry.line, 20))
      .join(", ");
    const extra = lines.length > 3 ? ` +${lines.length - 3}` : "";
    const line = `Subagents · ${lines.length} active · ${waiting} waiting · ${labels}${extra}`;
    if (!lines.length) context.ui.setWidget("subagents", undefined);
    else if (context.mode === "tui") {
      context.ui.setWidget("subagents", () =>
        makeTextComponent((width) => [clipPlain(line, width)]),
      );
    } else context.ui.setWidget("subagents", [line]);
  };

  const notifyWaiting = (run: RunRecord) => {
    if (!context || !run.waiting) return;
    const notice = `${run.label} is waiting (${run.waiting.title}). Run /subagents go ${run.label}`;
    context.ui.notify(notice, "warning");
  };

  const enqueueDelivery = <T>(fn: (inflight: Set<string>) => Promise<T>): Promise<T> =>
    deliveries.run(fn);

  const collectPendingLocked = async (ctx: ExtensionContext, inflight: Set<string>) => {
    const sessionId = ctx.sessionManager.getSessionId();
    const delivered = deliveredRunIds(ctx.sessionManager.getBranch());
    for (const id of inflight) if (delivered.has(id)) inflight.delete(id);

    const ready: { run: RunRecord; result: Awaited<ReturnType<typeof readResult>> }[] = [];
    for (const run of await listRuns()) {
      if (run.parentSessionId !== sessionId || !run.background || !isTerminal(run.status)) {
        continue;
      }
      if (delivered.has(run.id) || inflight.has(run.id) || suppressedDeliveries.has(run.id)) {
        continue;
      }
      try {
        const result = await readResult(run.id);
        if (!result && run.status === "completed") {
          ready.push({
            run: { ...run, diagnostic: `Missing result: ${runPaths(run.id).result}` },
            result,
          });
        } else ready.push({ run, result });
      } catch (error) {
        const diagnostic = `Cannot read ${runPaths(run.id).result}: ${errorText(error)}`;
        ready.push({ run: { ...run, diagnostic }, result: null });
      }
    }
    if (ready.length === 0) return null;
    // A wait can start while the filesystem reads above are pending.
    const available = ready.filter(({ run }) => ![...activeWaits].some((ids) => ids.has(run.id)));
    const packed = packBatchResults(available);
    if (packed.runIds.length === 0) return null;
    for (const id of packed.runIds) inflight.add(id);
    return { ...packed, hasMore: packed.runIds.length < available.length };
  };

  const scheduleDelivery = () => {
    if (!context || !context.isIdle() || coalesceTimer) return;
    coalesceTimer = setTimeout(() => {
      coalesceTimer = undefined;
      if (context?.isIdle()) void deliverPending(context, true).catch(() => undefined);
    }, coalesceDelayMs());
  };

  const resultMessage = (batch: DeliveryBatch) => ({
    customType: RESULTS_TYPE,
    content: batch.content,
    display:
      piNotifications !== "silent" ||
      batch.summaries.some((s) => s.status !== "completed" || s.problem),
    details: { runIds: batch.runIds, summaries: batch.summaries, full: piNotifications === "full" },
  });

  const deliverPending = createPendingDeliverer({
    gate: deliveries,
    collect: collectPendingLocked,
    send: (ctx, batch, triggerTurn) => {
      pi.sendMessage(resultMessage(batch), {
        triggerTurn: triggerTurn && piAutoWake && ctx.isIdle(),
        deliverAs: "followUp",
      });
    },
  });

  const injectAtBoundary = async (
    event: { entries: SessionBoundaryDraft[]; outcome: string },
    ctx: ExtensionContext,
  ) => {
    if (event.outcome !== "completed") return;
    return enqueueDelivery(async (inflight) => {
      const entries = [...event.entries];
      for (;;) {
        const packed = await collectPendingLocked(ctx, inflight);
        if (!packed) break;
        entries.push({ type: "custom_message", ...resultMessage(packed) });
        if (!packed.hasMore) break;
      }
      if (entries.length === event.entries.length) return;
      clearTimeout(coalesceTimer);
      coalesceTimer = undefined;
      return { entries, ...(piAutoWake ? { continue: true } : {}) };
    });
  };

  const reconcileRuns = async (ctx: ExtensionContext) => {
    const sessionId = ctx.sessionManager.getSessionId();
    for (const run of await listRuns()) {
      if (run.parentSessionId !== sessionId) continue;
      if (isTerminal(run.status) || liveRuns.has(run.id)) continue;

      if (!run.rex) {
        run.status = "failed";
        run.diagnostic = "Parent exited before launch";
        run.waiting = null;
        if (run.worktree) run.worktree = await finishWorktree(run.worktree);
        run.finishedAt = Date.now();
        await writeRun(run);
        continue;
      }

      if (!run.background) {
        if (await isTakenOver(run.id)) {
          run.status = "taken_over";
          run.waiting = null;
          run.finishedAt = Date.now();
          await writeRun(run);
          continue;
        }
        const obs = await observeProcess(run.rex);

        let result: ResultFile | null = null;
        let resultError: unknown;
        try {
          result = await readResult(run.id);
        } catch (error) {
          resultError = error;
        }
        if (obs.process.state !== "exited" && !result?.keptOpenForFocus) continue;
        run.waiting = null;
        if (result) {
          if (result.keptOpenForFocus) run.keptOpenForFocus = true;
          run.sessionFile = result.sessionFile;
          run.model = result.model;
          run.status = result.outcome;
        } else if (resultError) {
          run.status = "failed";
          run.diagnostic = `Corrupt result.json: ${errorText(resultError)}`;
        } else {
          run.status = "failed";
          const tail = await screenTail(run.rex);
          run.diagnostic = tail
            ? `Exited without writing a result.\nLast terminal lines:\n${tail}`
            : "Exited without writing a result.";
        }
        if (run.worktree) {
          run.worktree = await finishWorktree(run.worktree, {
            keepOpen: Boolean(result?.keptOpenForFocus),
          });
        }
        run.finishedAt = result?.finishedAt ?? Date.now();
        await writeRun(run);
        continue;
      }

      let releaseRepo: (() => void) | undefined;
      if (run.access === "write" && !run.worktree && run.repoRoot) {
        const repoKey = run.repoRoot;
        reservedRepos.set(repoKey, { id: run.id, label: run.label });
        releaseRepo = () => {
          if (reservedRepos.get(repoKey)?.id === run.id) reservedRepos.delete(repoKey);
        };
      }
      const handle = attachToRun({
        run,
        events,
        liveRuns,
        releaseSlot: gate.holdExisting(),
        releaseRepo,
        onChange: updateWidget,
        onWaiting: notifyWaiting,
      });
      void handle.done.then(
        () => {
          if (!suppressedDeliveries.has(run.id)) scheduleDelivery();
        },
        () => undefined,
      );
    }
  };

  pi.on("session_start", async (event, ctx) => {
    context = ctx;
    void cleanupOldRuns().catch(() => undefined);
    if (event.reason === "reload" || event.reason === "resume" || event.reason === "startup") {
      await reconcileRuns(ctx);
    }
    updateWidget();
    await deliverPending(ctx, false);
  });

  // Deliver finished background results right inside the active loop before the model wraps up.
  pi.on("turn_end", async (event, ctx) => {
    context = ctx;
    return injectAtBoundary(event, ctx);
  });

  pi.on("agent_before_settle", async (event, ctx) => {
    context = ctx;
    return injectAtBoundary(event, ctx);
  });

  pi.on("agent_settled", async (event, ctx) => {
    context = ctx;
    clearTimeout(coalesceTimer);
    coalesceTimer = undefined;
    if (event.aborted) {
      await enqueueDelivery(async (inflight) => {
        inflight.clear();
      });
      return;
    }
    await deliverPending(ctx, true);
  });

  pi.on("session_shutdown", async (event, ctx) => {
    clearTimeout(coalesceTimer);
    coalesceTimer = undefined;
    if (event.reason !== "reload") {
      const toCancel = [...liveRuns.values()].filter(
        (entry) => !entry.run.background || event.reason === "quit",
      );
      await Promise.all(toCancel.map((entry) => entry.cancel()));
      await deliverPending(ctx, false);
    }
    // Detach any surviving background watchers so reload/switch never leaks timers or races.
    for (const entry of Array.from(liveRuns.values())) entry.detach();
    events.stop();
    await enqueueDelivery(async (inflight) => {
      inflight.clear();
    });
    suppressedDeliveries.clear();
    context = undefined;
  });

  const cancelRunByUser = async (active: ActiveRun): Promise<RunRecord["status"]> => {
    suppressedDeliveries.add(active.run.id);
    const outcome = await active.cancel();
    if (outcome === "cancelled" || outcome === "taken_over") {
      pi.appendEntry(DISMISSED_TYPE, { runIds: [active.run.id] });
    } else {
      suppressedDeliveries.delete(active.run.id);
      if (isTerminal(outcome) && active.run.background && context?.isIdle()) {
        scheduleDelivery();
      }
    }
    return outcome;
  };

  registerCommands(pi, liveRuns, updateWidget, cancelRunByUser, () =>
    context?.sessionManager.getSessionId(),
  );

  pi.registerTool({
    name: "subagent",
    label: "Subagent",
    description:
      "Delegate a task to a fresh interactive Pi session in Rex (opens unfocused by default). Multiple foreground calls in one turn run in parallel — prefer the default foreground mode whenever you need the results for your reply. Use background: true only when the user wants to keep chatting while a long task runs. access is write (default, full tools), inspect (full tools including bash/MCP except edit and write; runs in parallel freely), or read (read, grep, find, ls only, no MCP). Use worktree: true for parallel writers in the same git repository (checks out HEAD without parent's uncommitted edits); continueFrom resumes in a kept worktree when available. Omit placement to respect the configured layout (tab unless configured otherwise). Specify tab, split, float or detached only on explicit request. Returns Rex session/block IDs so you can also inspect or arrange panes with the rex CLI.",
    parameters: LaunchInput,
    renderCall: renderSubagentCall,
    renderResult: renderSubagentResult,
    async execute(_id, input, signal, onUpdate, ctx) {
      context = ctx;
      let pendingId: string | undefined;
      let handle: ActiveRun;
      try {
        handle = await launchSubagent({
          input,
          ctx,
          entry: ENTRY,
          events,
          gate,
          liveRuns,
          reservedRepos,
          signal,
          onStage: (info) => {
            pendingId = info.id;
            pendingRuns.set(info.id, info);
            updateWidget();
            onUpdate?.({
              content: [{ type: "text", text: info.stage }],
              details: { runId: info.id, label: info.label, status: "queued" },
            });
          },
          onChange: (run) => {
            if (pendingId) {
              pendingRuns.delete(pendingId);
              pendingId = undefined;
            }
            updateWidget();
            onUpdate?.({
              content: [{ type: "text", text: statusLine(run) }],
              details: { runId: run.id, label: run.label, status: run.status },
            });
          },
          onWaiting: notifyWaiting,
        });
      } finally {
        if (pendingId) {
          pendingRuns.delete(pendingId);
          updateWidget();
        }
      }

      const mode: SubagentToolDetails["mode"] = handle.run.worktree
        ? "worktree"
        : handle.run.access;

      if (handle.run.background) {
        void handle.done.then(
          () => {
            if (!suppressedDeliveries.has(handle.run.id)) scheduleDelivery();
          },
          () => undefined,
        );
        const rexInfo = handle.run.rex
          ? ` (Rex session=${handle.run.rex.sessionId} block=${handle.run.rex.blockId})`
          : "";
        const wtInfo = handle.run.worktree
          ? ` in worktree ${handle.run.worktree.path} (${handle.run.worktree.branch})${handle.run.worktree.cwdNote ? ` [${handle.run.worktree.cwdNote}]` : ""}`
          : handle.run.continuedWorktree
            ? ` in kept worktree ${handle.run.continuedWorktree.path} (${handle.run.continuedWorktree.branch})`
            : "";
        return {
          content: [
            {
              type: "text" as const,
              text: `Started background subagent ${handle.run.id} (${handle.run.label})${wtInfo}${rexInfo}. Its result will arrive automatically when it finishes.`,
            },
          ],
          details: {
            runId: handle.run.id,
            label: handle.run.label,
            status: handle.run.status,
            mode,
            background: true,
            worktreeBranch: handle.run.worktree?.branch,
          },
        };
      }

      const outcome = await handle.done;
      const preview =
        resultProblem(outcome.run, outcome.result) || outcome.result?.assistantText.trim();
      return {
        content: [{ type: "text" as const, text: formatRunResult(outcome.run, outcome.result) }],
        details: {
          runId: outcome.run.id,
          label: outcome.run.label,
          status: outcome.run.status,
          mode,
          background: false,
          elapsedMs: Math.max(0, (outcome.run.finishedAt ?? Date.now()) - outcome.run.createdAt),
          worktreeBranch: outcome.run.worktree?.branch,
          worktreeKept: outcome.run.worktree?.keptReason,
          preview: preview ? preview.split("\n").slice(0, 4).join("\n").slice(0, 300) : undefined,
        },
      };
    },
  });

  pi.registerTool({
    name: "subagent_control",
    label: "Subagent Control",
    description:
      "Inspect or manage this session's subagents: list (shows status, worktree, and Rex IDs), wait (blocks until named runs finish or timeoutSeconds elapses), or cancel (stops a running subagent unless taken over by the user).",
    parameters: ControlInput,
    renderCall: renderControlCall,
    renderResult: renderControlResult,
    async execute(_id, input, signal, _onUpdate, ctx) {
      const sessionId = ctx.sessionManager.getSessionId();
      const ownedRuns = async () =>
        (await listRuns()).filter((r) => r.parentSessionId === sessionId);

      if (input.operation === "list") {
        const summary = (await ownedRuns()).slice(-30).map((run) => ({
          runId: run.id,
          label: run.label,
          status: run.status,
          access: run.access,
          background: run.background,
          placement: run.placement,
          waiting: run.waiting,
          rex: run.rex,
          worktree: run.worktree ? { path: run.worktree.path, branch: run.worktree.branch } : null,
          elapsedMs: Math.max(0, (run.finishedAt ?? Date.now()) - run.createdAt),
        }));
        return {
          content: [{ type: "text" as const, text: JSON.stringify({ runs: summary }, null, 2) }],
          details: {
            operation: "list" as const,
            runs: summary.map((r) => ({ runId: r.runId, label: r.label, status: r.status })),
          },
        };
      }

      if (input.operation === "cancel") {
        const target = (await ownedRuns()).find((r) => r.id === input.runId);
        if (!target) {
          return {
            content: [{ type: "text" as const, text: "cancel refused: unknown runId" }],
            details: { operation: "cancel" as const },
          };
        }
        const active = liveRuns.get(target.id);
        if (!active) {
          return {
            content: [
              { type: "text" as const, text: `Run ${target.id} is already ${target.status}` },
            ],
            details: {
              operation: "cancel" as const,
              outcome: target.status,
              label: target.label,
            },
          };
        }
        suppressedDeliveries.add(target.id);
        const outcome = await active.cancel();
        updateWidget();
        const dismissed = outcome === "cancelled" || outcome === "taken_over";
        if (!dismissed) suppressedDeliveries.delete(target.id);
        return {
          content: [{ type: "text" as const, text: formatCancelOutcome(target, outcome).text }],
          details: {
            operation: "cancel" as const,
            outcome,
            label: target.label,
            ...(dismissed ? { runIds: [target.id] } : {}),
          },
        };
      }

      // operation === "wait"
      const requested = new Set(input.runIds ?? (input.runId ? [input.runId] : []));
      activeWaits.add(requested);
      try {
        const ids = [...requested];
        const owned = await ownedRuns();
        const unknown = ids.filter((id) => !owned.some((r) => r.id === id));
        if (ids.length === 0 || unknown.length > 0) {
          return {
            content: [
              {
                type: "text" as const,
                text: `wait refused: invalid runIds${unknown.length ? ` (${unknown.join(", ")})` : ""}`,
              },
            ],
            details: { operation: "wait" as const, runIds: [] },
          };
        }

        const deadline = Date.now() + (input.timeoutSeconds ?? 600) * 1000;
        const doneItems = new Map<
          string,
          { run: RunRecord; result: Awaited<ReturnType<typeof readResult>> }
        >();
        const readErrors = new Map<string, string>();
        while (doneItems.size < ids.length && Date.now() < deadline && !signal?.aborted) {
          for (const id of ids) {
            if (doneItems.has(id)) continue;
            try {
              const run = await readRun(id);
              if (isTerminal(run.status)) {
                const result = await readResult(id);
                if (!result && run.status === "completed")
                  throw new Error(`Missing result: ${runPaths(id).result}`);
                doneItems.set(id, { run, result });
              }
            } catch (error) {
              readErrors.set(id, errorText(error));
            }
          }
          if (readErrors.size || doneItems.size === ids.length) break;
          const remaining = deadline - Date.now();
          if (remaining <= 0) break;
          await delay(Math.min(400, remaining), undefined, { signal }).catch(() => undefined);
        }

        const packed = packBatchResults(ids.flatMap((id) => doneItems.get(id) ?? []));
        // Bridge the gap between returning the tool result and Pi persisting it.
        await enqueueDelivery(async (inflight) => {
          if (!signal?.aborted) for (const id of packed.runIds) inflight.add(id);
        });
        const overflowed = ids.filter((id) => doneItems.has(id) && !packed.runIds.includes(id));
        const stillRunning = ids.filter((id) => !doneItems.has(id) && !readErrors.has(id));
        const notes = Array.from(readErrors, ([id, message]) => `wait error: ${id}: ${message}`);
        if (overflowed.length > 0) {
          notes.push(
            `Finished but omitted due to output limit: ${overflowed.join(", ")}. Their results will arrive automatically.`,
          );
          scheduleDelivery();
        }
        if (stillRunning.length > 0) {
          notes.push(
            `Still running: ${stillRunning.join(", ")}. Their results will arrive automatically.`,
          );
        }
        const summary = packed.content || (readErrors.size ? "" : "No runs finished yet.");
        return {
          content: [
            {
              type: "text" as const,
              text: [summary, notes.join("\n")].filter(Boolean).join("\n\n"),
            },
          ],
          details: {
            operation: "wait" as const,
            runIds: packed.runIds,
            summaries: packed.summaries,
            ...(readErrors.size ? { failedReads: [...readErrors.keys()] } : {}),
            ...(overflowed.length > 0 ? { overflowed } : {}),
            ...(stillRunning.length > 0 ? { stillRunning } : {}),
          },
        };
      } finally {
        activeWaits.delete(requested);
      }
    },
  });
}
