import { writeSync } from "node:fs";
import type { AssistantMessage } from "@earendil-works/pi-ai";
import {
  getAgentDir,
  ProjectTrustStore,
  SettingsManager,
  type ExtensionAPI,
  type ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import {
  isBlockFocused,
  requireLocalRex,
  sessionView,
  setBlockLabel,
  setWindowLabel,
} from "./rex.ts";
import {
  isTakenOver,
  markTakenOver,
  readResult,
  writeResult,
  type ResultFile,
  type RunRecord,
} from "./store.ts";

const TRUST_MSG = Buffer.from("Project trust").toString("base64");

export function shouldPromptForProjectTrust(
  cwd: string,
  hasUI: boolean,
  agentDir = getAgentDir(),
): boolean {
  if (!hasUI) return false;
  try {
    if (new ProjectTrustStore(agentDir).get(cwd) !== null) return false;
    const defaultTrust = SettingsManager.create(cwd, agentDir, {
      projectTrusted: false,
    }).getDefaultProjectTrust();
    return defaultTrust === "ask";
  } catch {
    return true;
  }
}

/**
 * Pi reports every wait to Rex via OSC 7501 except its project-trust prompt.
 * Emit the exact same blocked status while the trust prompt is open so Rex
 * displays tab dots, Activity view entries, and notifications uniformly.
 */
export class TrustStatus {
  private reported = false;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private readonly write: (seq: string) => void;

  constructor(write: (seq: string) => void) {
    this.write = write;
  }

  prompt(): void {
    clearTimeout(this.timer);
    // Trust observers also fire for already-saved decisions; wait briefly for session_start.
    this.timer = setTimeout(() => {
      if (this.reported) return;
      this.reported = true;
      this.write(`\x1b]7501;state=blocked:app=pi:kind=permission:msg=${TRUST_MSG}\x1b\\`);
    }, 500);
  }

  end(): void {
    clearTimeout(this.timer);
    if (!this.reported) return;
    this.reported = false;
    this.write("\x1b]7501;state=idle:app=pi\x1b\\");
  }
}

export function deriveOutcome(
  assistant: Pick<AssistantMessage, "stopReason" | "errorMessage" | "content"> | undefined,
  aborted: boolean,
  shutdown = false,
): Pick<ResultFile, "outcome" | "assistantText" | "stopReason" | "reason"> {
  const assistantText =
    assistant?.content
      .filter((part) => part.type === "text")
      .map((part) => part.text)
      .join("\n") ?? "";
  const stopReason = assistant?.stopReason ?? null;
  if (shutdown) {
    return { outcome: "failed", assistantText, stopReason, reason: "Child quit before settlement" };
  }
  if (aborted || stopReason === "aborted") {
    return { outcome: "aborted", assistantText, stopReason, reason: "Agent aborted" };
  }
  if (stopReason === "error") {
    return {
      outcome: "failed",
      assistantText,
      stopReason,
      reason: assistant?.errorMessage ?? "Provider error",
    };
  }
  if (stopReason === "length" || !assistantText.trim()) {
    return {
      outcome: "incomplete",
      assistantText,
      stopReason,
      reason: stopReason === "length" ? "Length cutoff" : "Missing assistant reply",
    };
  }
  return { outcome: "completed", assistantText, stopReason, reason: null };
}

function lastAssistant(ctx: ExtensionContext): AssistantMessage | undefined {
  for (const entry of ctx.sessionManager.getBranch().toReversed()) {
    if (entry.type !== "message") continue;
    if (entry.message.role === "assistant") return entry.message;
    if (entry.message.role === "user") break;
  }
  return undefined;
}

async function defaultShouldKeepOpen(run: RunRecord): Promise<boolean> {
  const who = await requireLocalRex().catch(() => null);
  const blockId = who?.blockId ?? process.env.REX_BLOCK?.trim() ?? null;
  if (!who || !blockId) return false;
  const focused = await isBlockFocused({
    sessionId: who.sessionId,
    windowId: who.windowId,
    blockId,
  });
  if (!focused) return false;
  const doneLabel = `✓ ${run.label}`;
  await setBlockLabel(who.sessionId, blockId, doneLabel);
  const view = await sessionView(who.sessionId).catch(() => null);
  const win = view?.windows.find((w) =>
    w.layers.some((l) => l.blocks.some((b) => b.blockId === blockId)),
  );
  if (win && win.layers.reduce((sum, l) => sum + l.blocks.length, 0) === 1) {
    await setWindowLabel(who.sessionId, win.windowId, doneLabel);
  }
  return true;
}

export function registerReporter(
  pi: ExtensionAPI,
  run: RunRecord,
  writeStatus?: (seq: string) => void,
  shouldKeepOpen?: (run: RunRecord) => Promise<boolean>,
): void {
  const keepFocused = shouldKeepOpen ?? defaultShouldKeepOpen;
  const trust = new TrustStatus(
    writeStatus ??
      ((seq) => {
        try {
          writeSync(1, seq);
        } catch {
          // Display-only; ignore closed stdout.
        }
      }),
  );

  const currentModel = (ctx: ExtensionContext) => ({
    provider: ctx.model?.provider ?? run.model.provider,
    model: ctx.model?.id ?? run.model.model,
    thinking: pi.getThinkingLevel(),
  });

  pi.on("project_trust", (event, ctx) => {
    if (shouldPromptForProjectTrust(event.cwd, ctx.hasUI)) {
      trust.prompt();
    }
    return { trusted: "undecided" as const };
  });

  // Serialize takeover vs settlement/shutdown so takeover can never report claimed right
  // before agent_settled writes result.json and shuts down.
  let detached = false;
  let gate: Promise<void> = Promise.resolve();
  const serialized = <T>(fn: () => Promise<T>): Promise<T> => {
    const next = gate.then(fn, fn);
    gate = next.then(
      () => undefined,
      () => undefined,
    );
    return next;
  };

  const detachOnSessionSwitch = async () => {
    detached = true;
    delete process.env.PI_SUBAGENTS_RUN_ID;
    await markTakenOver(run.id).catch(() => undefined);
  };

  pi.on("session_start", async (event) => {
    trust.end();
    if (event.reason === "new" || event.reason === "resume") {
      await serialized(detachOnSessionSwitch);
    }
  });

  pi.registerCommand("subagent-takeover", {
    description: "Take ownership of this subagent session so it stops reporting and stays open",
    handler: async (_args, ctx) => {
      await serialized(async () => {
        const state = await markTakenOver(run.id);
        if (state === "finished") {
          ctx.ui.notify("This subagent already finished and reported its result.", "warning");
          return;
        }
        ctx.ui.notify(
          state === "claimed"
            ? "Session taken over. It will no longer report to the parent or exit automatically."
            : "You already own this session.",
          "info",
        );
      });
    },
  });

  pi.on("agent_settled", async (event, ctx) => {
    await serialized(async () => {
      trust.end();
      if (detached) return;
      if (await isTakenOver(run.id)) return;
      if (await readResult(run.id)) return;
      const derived = deriveOutcome(lastAssistant(ctx), event.aborted);
      const keepOpenForFocus = await keepFocused(run).catch(() => false);
      await writeResult({
        version: 2,
        runId: run.id,
        ...derived,
        sessionFile: ctx.sessionManager.getSessionFile() ?? null,
        model: currentModel(ctx),
        ...(keepOpenForFocus ? { keptOpenForFocus: true } : {}),
        finishedAt: Date.now(),
      });
      if (keepOpenForFocus) {
        ctx.ui.notify("Subagent finished. Keeping this pane open because it is focused.", "info");
      } else {
        ctx.shutdown();
      }
    });
  });

  pi.on("session_shutdown", async (event, ctx) => {
    await serialized(async () => {
      trust.end();
      if (event.reason === "new" || event.reason === "resume") {
        await detachOnSessionSwitch();
        return;
      }
      if (detached || event.reason !== "quit") return;
      if (await isTakenOver(run.id)) return;
      if (await readResult(run.id)) return;
      const derived = deriveOutcome(lastAssistant(ctx), false, true);
      await writeResult({
        version: 2,
        runId: run.id,
        ...derived,
        sessionFile: ctx.sessionManager.getSessionFile() ?? null,
        model: currentModel(ctx),
        finishedAt: Date.now(),
      });
    });
  });
}
