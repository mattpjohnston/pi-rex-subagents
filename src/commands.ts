import { fileURLToPath } from "node:url";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { formatCancelOutcome, sanitizeLabel, type ActiveRun } from "./launch.ts";
import {
  closeBlock,
  focusBlock,
  inspectProcessAt,
  listAllBlockLocations,
  locateBlock,
  observeProcess,
  ownedDrawers,
  requireLocalRex,
  rexJson,
  sessionView,
  setLayerState,
} from "./rex.ts";
import { errorText, isTerminal, listRuns, runPaths, type RunRecord } from "./store.ts";
import { findRepoRoot, listSubagentWorktrees, removeSubagentWorktree } from "./worktree.ts";

export function statusLine(run: RunRecord): string {
  const mode = run.worktree ? "worktree" : run.access;
  const detail = run.waiting ? `waiting (${run.waiting.title})` : run.status;
  return `${sanitizeLabel(run.label, run.id)} [${mode}] ${detail}`;
}

/** Resolves exact ID → unique active label → unique any label → unique ID prefix. */
export function findRun(
  runs: readonly RunRecord[],
  query: string,
  liveRuns: ReadonlyMap<string, ActiveRun>,
): RunRecord | null {
  const exactId = runs.find((r) => r.id === query);
  if (exactId) return exactId;
  const activeLabel = runs.filter((r) => r.label === query && liveRuns.has(r.id));
  if (activeLabel.length === 1) return activeLabel[0] ?? null;
  const anyLabel = runs.filter((r) => r.label === query);
  if (anyLabel.length === 1) return anyLabel[0] ?? null;
  if (query.length >= 4) {
    const prefix = runs.filter((r) => r.id.startsWith(query));
    if (prefix.length === 1) return prefix[0] ?? null;
  }
  return null;
}

async function activeWorktrees(paths: Set<string>, liveRuns: ReadonlyMap<string, ActiveRun>) {
  const active = new Set<string>();
  for (const { run } of liveRuns.values()) {
    const path = run.worktree?.path ?? run.continuedWorktree?.path ?? run.repoRoot;
    if (path && paths.has(path)) active.add(path);
  }
  for (const run of await listRuns()) {
    const path = run.worktree?.path ?? run.continuedWorktree?.path ?? run.repoRoot;
    if (!path || !paths.has(path) || active.has(path)) continue;
    if (isTerminal(run.status) && run.status !== "taken_over" && !run.keptOpenForFocus) continue;
    if (run.rex) {
      if ((await observeProcess(run.rex)).process.state !== "exited") active.add(path);
    } else if (!isTerminal(run.status)) {
      active.add(path);
    }
  }
  return active;
}

async function handleWorktrees(
  ctx: ExtensionContext,
  liveRuns: ReadonlyMap<string, ActiveRun>,
): Promise<void> {
  const repoRoot = await findRepoRoot(ctx.cwd);
  if (!repoRoot) {
    ctx.ui.notify("Not inside a git repository", "warning");
    return;
  }
  const worktrees = await listSubagentWorktrees(repoRoot);
  if (worktrees.length === 0) {
    ctx.ui.notify("No subagent worktrees for this repository", "info");
    return;
  }
  const wtPaths = new Set(worktrees.map((w) => w.path));
  const livePaths = await activeWorktrees(wtPaths, liveRuns);
  if (!ctx.hasUI) {
    ctx.ui.notify(
      worktrees
        .map(
          (w) =>
            `${w.branch} (${livePaths.has(w.path) ? "running" : w.dirty ? "dirty" : "clean"}) — ${w.path}`,
        )
        .join("\n"),
      "info",
    );
    return;
  }

  const removableClean = worktrees.filter((w) => !w.dirty && !livePaths.has(w.path));
  const pruneAllLabel =
    removableClean.length >= 2 ? `Remove all ${removableClean.length} clean worktrees` : null;
  const choices = [
    ...(pruneAllLabel ? [pruneAllLabel] : []),
    ...worktrees.map(
      (w) =>
        `${w.branch} [${livePaths.has(w.path) ? "running" : w.dirty ? "uncommitted changes" : "clean"}] — ${w.path}`,
    ),
  ];
  const picked = await ctx.ui.select("Subagent worktrees (select to remove)", choices);
  if (!picked) return;

  // The picker and confirmation dialog may stay open while another session starts a run.
  const removeIfIdle = async (w: (typeof worktrees)[number]) => {
    if ((await activeWorktrees(new Set([w.path]), liveRuns)).has(w.path)) {
      ctx.ui.notify(`Cannot remove ${w.branch}: a subagent is still running in it`, "warning");
      return false;
    }
    await removeSubagentWorktree(repoRoot, w.path, w.branch, w.dirty);
    return true;
  };
  if (picked === pruneAllLabel) {
    let removed = 0;
    for (const w of removableClean) {
      if (await removeIfIdle(w)) removed++;
    }
    ctx.ui.notify(`Removed ${removed} clean worktree(s)`, "info");
    return;
  }

  const offset = pruneAllLabel ? 1 : 0;
  const selected = worktrees[choices.indexOf(picked) - offset];
  if (!selected) return;
  if (livePaths.has(selected.path)) {
    ctx.ui.notify(`Cannot remove ${selected.branch}: a subagent is still running in it`, "warning");
    return;
  }
  if (selected.dirty) {
    const confirmed = await ctx.ui.confirm(
      `Remove dirty worktree ${selected.branch}?`,
      `${selected.path} has uncommitted changes. Removing it discards them.`,
    );
    if (!confirmed) return;
  }
  if (await removeIfIdle(selected)) ctx.ui.notify(`Removed worktree ${selected.branch}`, "info");
}

async function focusRun(run: RunRecord, ctx: ExtensionContext): Promise<void> {
  if (!run.rex) {
    ctx.ui.notify(`${run.label} has no Rex pane`, "warning");
    return;
  }
  const loc = await locateBlock(run.rex.blockId, run.rex.sessionId);
  if (!loc) {
    ctx.ui.notify(`${run.label}'s Rex pane is already closed`, "warning");
    return;
  }
  await focusBlock(loc, process.env.REX_BLOCK);
  ctx.ui.notify(`Focused ${run.label}`, "info");
}

function mergeSessionRuns(
  diskRuns: readonly RunRecord[],
  liveRuns: ReadonlyMap<string, ActiveRun>,
  sessionId?: string,
): RunRecord[] {
  const merged = new Map<string, RunRecord>();
  for (const run of diskRuns) {
    if (!sessionId || run.parentSessionId === sessionId) merged.set(run.id, run);
  }
  for (const entry of liveRuns.values()) {
    if (!sessionId || entry.run.parentSessionId === sessionId) merged.set(entry.run.id, entry.run);
  }
  return [...merged.values()];
}

const drawerKeys = [
  ["next", "ctrl+alt+right", 1],
  ["previous", "ctrl+alt+left", -1],
  ["toggle", "ctrl+alt+d", 0],
] as const;

async function navigateDrawer(step: number, ctx: ExtensionContext) {
  try {
    const who = await requireLocalRex();
    const view = await sessionView(who.sessionId);
    const win = view.windows.find((w) => w.windowId === (who.windowId ?? view.activeWindowId));
    if (!win) throw new Error("No current Rex window");
    const drawers = await ownedDrawers(who.sessionId, win);
    const visible =
      drawers.find((d) => d.blockId === win.focusedBlockId && d.layer.state !== "minimized") ??
      drawers.findLast((d) => d.layer.state !== "minimized");
    if (!step && visible) {
      await setLayerState(who.sessionId, visible.layer.layerId, "minimized", false);
      return;
    }
    // Rex keeps the most recently raised layer last; cycle in stable creation order.
    const current = visible ?? drawers.at(-1);
    if (!current) {
      ctx.ui.notify("No Pi drawers in this window", "info");
      return;
    }
    drawers.sort((a, b) => a.run.createdAt - b.run.createdAt || a.run.id.localeCompare(b.run.id));
    const target = drawers[(drawers.indexOf(current) + step + drawers.length) % drawers.length];
    if (target)
      await focusBlock({
        sessionId: who.sessionId,
        windowId: win.windowId,
        blockId: target.blockId,
        layerId: target.layer.layerId,
      });
  } catch (error) {
    ctx.ui.notify(`Could not navigate drawers: ${errorText(error)}`, "error");
  }
}

export function registerDrawerShortcuts(pi: ExtensionAPI) {
  for (const [action, key, step] of drawerKeys) {
    pi.registerShortcut?.(key, {
      description: `Pi drawer: ${action}`,
      handler: (ctx) => navigateDrawer(step, ctx),
    });
  }
}

export function registerCommands(
  pi: ExtensionAPI,
  liveRuns: Map<string, ActiveRun>,
  onUpdate: () => void,
  onCancel: (active: ActiveRun) => Promise<RunRecord["status"]> = (active) => active.cancel(),
  getSessionId: () => string | undefined = () => undefined,
): void {
  pi.registerCommand("subagents", {
    description:
      "Manage subagents: /subagents [go <label|id|next> | drawer <next|previous|toggle> | cancel <label|id> | worktrees | clear]",
    getArgumentCompletions: async (prefix) => {
      if (prefix.startsWith("go ")) {
        const query = prefix.slice(3).toLowerCase();
        const sessionId = getSessionId();
        const runs = mergeSessionRuns(await listRuns(), liveRuns, sessionId).filter((r) =>
          Boolean(r.rex),
        );
        const labelCounts = new Map<string, number>();
        for (const r of runs) {
          const clean = sanitizeLabel(r.label, r.id);
          labelCounts.set(clean, (labelCounts.get(clean) ?? 0) + 1);
        }
        const items = [
          { value: "go next", label: "next — jump to oldest waiting terminal" },
          ...runs.map((r) => {
            const clean = sanitizeLabel(r.label, r.id);
            const target = (labelCounts.get(clean) ?? 0) === 1 ? clean : r.id;
            return { value: `go ${target}`, label: `${clean} (${r.status})` };
          }),
        ];
        return items.filter((item) => item.value.slice(3).toLowerCase().startsWith(query));
      }

      if (prefix.startsWith("cancel ")) {
        const query = prefix.slice(7).toLowerCase();
        const sessionId = getSessionId();
        const active = [...liveRuns.values()]
          .map((entry) => entry.run)
          .filter((r) => !sessionId || r.parentSessionId === sessionId);
        const labelCounts = new Map<string, number>();
        for (const r of active) {
          const clean = sanitizeLabel(r.label, r.id);
          labelCounts.set(clean, (labelCounts.get(clean) ?? 0) + 1);
        }
        return active
          .map((r) => {
            const clean = sanitizeLabel(r.label, r.id);
            const target = (labelCounts.get(clean) ?? 0) === 1 ? clean : r.id;
            return { value: `cancel ${target}`, label: `${clean} (${r.status})` };
          })
          .filter((item) => item.value.slice(7).toLowerCase().startsWith(query));
      }

      const subcommands = [
        "go next",
        "go ",
        "cancel ",
        "worktrees",
        "clear",
        ...drawerKeys.map(([name]) => `drawer ${name}`),
      ];
      return subcommands
        .filter((cmd) => cmd.startsWith(prefix))
        .map((value) => ({ value, label: value.trim() }));
    },
    handler: async (args, ctx) => {
      const trimmed = args.trim();
      const action = drawerKeys.find(([name]) => trimmed === `drawer ${name}`);
      if (action) return navigateDrawer(action[2], ctx);
      const sessionId = ctx.sessionManager.getSessionId();
      if (trimmed === "worktrees") {
        await handleWorktrees(ctx, liveRuns);
        return;
      }

      if (trimmed === "go next") {
        try {
          const script = fileURLToPath(new URL("../rex/next_waiting.lua", import.meta.url));
          const result = await rexJson([
            "do",
            script,
            "defer_float=true",
            ...(process.env.REX_BLOCK ? [`anchor=${process.env.REX_BLOCK}`] : []),
            "--json",
          ]);
          if (
            result.status === "float" &&
            typeof result.sessionId === "string" &&
            typeof result.windowId === "string" &&
            typeof result.blockId === "string"
          ) {
            await focusBlock({
              sessionId: result.sessionId,
              windowId: result.windowId,
              blockId: result.blockId,
            });
            ctx.ui.notify("Jumped to oldest waiting terminal", "info");
          } else if (result.status === "error") {
            ctx.ui.notify(`Could not jump to waiting terminal: ${String(result.error)}`, "error");
          } else {
            ctx.ui.notify(
              result.status === "selected"
                ? "Jumped to oldest waiting terminal"
                : "No waiting terminals right now",
              "info",
            );
          }
        } catch (error) {
          ctx.ui.notify(`Could not jump to waiting terminal: ${errorText(error)}`, "error");
        }
        return;
      }

      const owned = mergeSessionRuns(await listRuns(), liveRuns, sessionId);
      if (trimmed.startsWith("go ")) {
        const target = findRun(owned, trimmed.slice(3).trim(), liveRuns);
        if (!target) {
          ctx.ui.notify("Specify a unique label or run ID belonging to this session", "error");
          return;
        }
        await focusRun(target, ctx);
        return;
      }

      if (trimmed.startsWith("cancel ")) {
        const target = findRun(owned, trimmed.slice(7).trim(), liveRuns);
        if (!target) {
          ctx.ui.notify("Specify a unique label or run ID belonging to this session", "error");
          return;
        }
        const active = liveRuns.get(target.id);
        if (!active) {
          ctx.ui.notify(`${target.label} is not running (${target.status})`, "warning");
          return;
        }
        const outcome = await onCancel(active);
        onUpdate();
        const notice = formatCancelOutcome(target, outcome);
        ctx.ui.notify(notice.text, notice.level);
        return;
      }

      if (trimmed === "clear") {
        let closed = 0;
        const blocks = await listAllBlockLocations();
        for (const run of owned) {
          if (!isTerminal(run.status) || run.status === "taken_over" || !run.rex) continue;
          if (blocks !== null) {
            const loc = blocks.get(run.rex.blockId);
            if (!loc) continue;
            const proc = await inspectProcessAt(loc);
            if (proc.state !== "exited") continue;
            try {
              await closeBlock(loc);
              closed += 1;
            } catch {
              // Leave count unchanged if Rex refuses or fails to close the block.
            }
          } else {
            const obs = await observeProcess(run.rex);
            if (obs.location && obs.process.state === "exited") {
              try {
                await closeBlock(obs.location);
                closed += 1;
              } catch {
                // Leave count unchanged on failure.
              }
            }
          }
        }
        ctx.ui.notify(`Closed ${closed} finished pane(s)`, "info");
        return;
      }

      if (trimmed) {
        ctx.ui.notify(
          "Usage: /subagents [go <label|id|next> | drawer <next|previous|toggle> | cancel <label|id> | worktrees | clear]",
          "error",
        );
        return;
      }

      if (owned.length === 0) {
        ctx.ui.notify("No subagents in this session", "info");
        return;
      }

      // Waiting first, then active, then most recent finished.
      const sorted = [...owned]
        .sort(
          (a, b) =>
            Number(Boolean(b.waiting)) - Number(Boolean(a.waiting)) ||
            Number(liveRuns.has(b.id)) - Number(liveRuns.has(a.id)) ||
            b.createdAt - a.createdAt,
        )
        .slice(0, 20);

      if (ctx.hasUI) {
        const choices = sorted.map((run) => {
          const wt = run.worktree && !run.worktree.removedAt ? ` · ${run.worktree.branch}` : "";
          return `${statusLine(run)}${wt} (${run.id.slice(0, 8)})`;
        });
        const picked = await ctx.ui.select("Subagents (select to act)", choices);
        if (!picked) return;
        const selected = sorted[choices.indexOf(picked)];
        if (!selected) return;

        const isActive = liveRuns.has(selected.id);
        const canJump = Boolean(
          selected.rex &&
          (isActive ||
            selected.keepOpen ||
            selected.keptOpenForFocus ||
            selected.status === "taken_over" ||
            selected.status === "failed"),
        );
        const actions = [
          ...(canJump ? ["Jump to Rex pane"] : []),
          ...(isActive ? ["Cancel subagent"] : []),
          "Show run details",
        ];
        const action =
          actions.length === 1 ? actions[0] : await ctx.ui.select(selected.label, actions);
        if (action === "Jump to Rex pane") {
          await focusRun(selected, ctx);
        } else if (action === "Cancel subagent") {
          const active = liveRuns.get(selected.id);
          if (!active) return;
          const outcome = await onCancel(active);
          onUpdate();
          const notice = formatCancelOutcome(selected, outcome);
          ctx.ui.notify(notice.text, notice.level);
        } else if (action === "Show run details") {
          const paths = runPaths(selected.id);
          const lines = [
            `${statusLine(selected)} (${selected.id})`,
            `model: ${selected.model.provider}/${selected.model.model} (${selected.model.thinking})`,
            ...(selected.rex
              ? [`rex: session=${selected.rex.sessionId} block=${selected.rex.blockId}`]
              : []),
            ...(selected.worktree
              ? [
                  `worktree: ${selected.worktree.path} (${selected.worktree.branch}${
                    selected.worktree.removedAt
                      ? ", removed"
                      : selected.worktree.keptReason
                        ? `, ${selected.worktree.keptReason}`
                        : ""
                  })`,
                ]
              : []),
            `session: ${selected.sessionFile ?? paths.sessionDir}`,
            `result: ${paths.result}`,
            ...(selected.diagnostic ? [`diagnostic: ${selected.diagnostic}`] : []),
          ];
          ctx.ui.notify(lines.join("\n"), "info");
        }
        return;
      }

      ctx.ui.notify(sorted.map((run) => `${statusLine(run)} (${run.id})`).join("\n"), "info");
    },
  });
}
