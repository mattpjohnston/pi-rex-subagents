import type { MessageRenderer, MessageRenderOptions, Theme } from "@earendil-works/pi-coding-agent";
import { describe, expect, it } from "vitest";
import {
  renderControlCall,
  renderControlResult,
  renderSubagentCall,
  renderSubagentResult,
  renderSubagentResults,
} from "../src/index.ts";
import {
  createDeliveryGate,
  createPendingDeliverer,
  deliveredRunIds,
  formatRunResult,
  packBatchResults,
  RESULTS_TYPE,
  type BatchSummary,
} from "../src/launch.ts";
import { deriveOutcome } from "../src/reporter.ts";
import type { ResultFile, RunRecord } from "../src/store.ts";

function makeRun(id: string, overrides: Partial<RunRecord> = {}): RunRecord {
  return {
    version: 2,
    id,
    label: `job-${id.slice(0, 4)}`,
    parentSessionId: "sess-1",
    cwd: "/tmp/repo",
    repoRoot: "/tmp/repo",
    access: "write",
    background: true,
    placement: "tab",
    keepOpen: false,
    model: { provider: "anthropic", model: "claude-sonnet-4-5", thinking: "low" },
    continueFrom: null,
    rex: { sessionId: "session:1", windowId: "window:1", blockId: "block:1" },
    status: "completed",
    waiting: null,
    sessionFile: "/tmp/session.jsonl",
    diagnostic: null,
    createdAt: 100,
    finishedAt: 200,
    ...overrides,
  };
}

function makeResult(runId: string, assistantText: string): ResultFile {
  return {
    version: 2,
    runId,
    outcome: "completed",
    assistantText,
    stopReason: "stop",
    reason: null,
    sessionFile: "/tmp/session.jsonl",
    model: { provider: "anthropic", model: "claude-sonnet-4-5", thinking: "low" },
    finishedAt: 200,
  };
}

describe("delivery & outcomes", () => {
  it("derives outcomes accurately from assistant messages", () => {
    expect(
      deriveOutcome({ stopReason: "stop", content: [{ type: "text", text: "all good" }] }, false)
        .outcome,
    ).toBe("completed");
    expect(deriveOutcome(undefined, true).outcome).toBe("aborted");
    expect(
      deriveOutcome({ stopReason: "error", errorMessage: "rate limit", content: [] }, false),
    ).toMatchObject({ outcome: "failed", reason: "rate limit" });
    expect(deriveOutcome({ stopReason: "length", content: [] }, false).outcome).toBe("incomplete");
    expect(deriveOutcome(undefined, false, true)).toMatchObject({
      outcome: "failed",
      reason: "Child quit before settlement",
    });
  });

  it("includes Rex IDs and worktree diff stat in formatted results", () => {
    const run = makeRun("aaaaaaaaaaaaaaaaaaaa", {
      worktree: {
        path: "/tmp/repo.worktrees/fix",
        branch: "subagent/fix",
        base: "abc123",
        repository: "/tmp/repo",
        keptReason: "unmerged commits on branch",
        diffStat: " src/app.ts | 10 ++++++++++\n 1 file changed",
      },
    });
    const text = formatRunResult(run, makeResult(run.id, "Implemented fix."));
    expect(text).toContain("Rex: session=session:1 block=block:1");
    expect(text).toContain("subagent/fix");
    expect(text).toContain("src/app.ts | 10 ++++++++++");
    expect(text).toContain("Implemented fix.");
    expect(text.indexOf("Implemented fix.")).toBeLessThan(text.indexOf("Session:"));
  });

  it("packs multiple results under the byte cap, falling back to path-only entries", () => {
    const a = makeRun("aaaaaaaaaaaaaaaaaaaa");
    const b = makeRun("bbbbbbbbbbbbbbbbbbbb");
    const packed = packBatchResults(
      [
        { run: a, result: makeResult(a.id, "short reply") },
        { run: b, result: makeResult(b.id, "x".repeat(500)) },
      ],
      650,
      100,
    );
    expect(packed.runIds).toEqual([a.id, b.id]);
    expect(packed.summaries).toEqual([
      { runId: a.id, label: a.label, status: "completed" },
      { runId: b.id, label: b.label, status: "completed" },
    ]);
    expect(packed.content).toContain("short reply");
    expect(packed.content).toContain("Result:");
    expect(packed.content).not.toContain("x".repeat(500));
  });

  it("renders background deliveries as a quiet 1-line summary when collapsed and full text when expanded", () => {
    const theme = { fg: (_color: string, text: string) => text } as unknown as Theme;
    const message: Parameters<
      MessageRenderer<{ runIds: string[]; summaries?: BatchSummary[] }>
    >[0] = {
      role: "custom",
      customType: RESULTS_TYPE,
      content: "Full raw payload line 1\nFull raw payload line 2",
      display: true,
      timestamp: 100,
      details: {
        runIds: ["r1", "r2"],
        summaries: [
          { runId: "r1", label: "alpha", status: "completed" },
          { runId: "r2", label: "beta", status: "failed" },
        ],
      },
    };
    const baseOpts: MessageRenderOptions = {
      expanded: false,
      outputPad: 1,
      keyText: () => "ctrl+o",
      keyHint: (_id, desc) => `ctrl+o ${desc}`,
    };

    const collapsed = renderSubagentResults(message, baseOpts, theme)?.render(100) ?? [];
    expect(collapsed).toHaveLength(1);
    expect(collapsed[0]).toContain("subagents finished: alpha (completed), beta (failed)");
    expect(collapsed[0]).toContain("ctrl+o to expand");

    const expanded =
      renderSubagentResults(message, { ...baseOpts, expanded: true }, theme)?.render(100) ?? [];
    expect(expanded.length).toBeGreaterThan(2);
    expect(expanded.join("\n")).toContain("Full raw payload line 1");
  });

  it("surfaces the failure reason in compact background and wait results and opens full mode by default", () => {
    const theme = { fg: (_color: string, text: string) => text } as unknown as Theme;
    const run = makeRun("deadbeefdeadbeefabcd", { status: "failed" });
    const batch = packBatchResults([
      {
        run,
        result: {
          ...makeResult(run.id, "partial response"),
          outcome: "failed",
          reason: "quota exceeded",
        },
      },
    ]);
    const message = {
      role: "custom" as const,
      customType: RESULTS_TYPE,
      display: true,
      timestamp: 0,
      content: batch.content,
      details: { ...batch, full: false },
    };
    const opts: MessageRenderOptions = {
      expanded: false,
      outputPad: 1,
      keyText: () => "ctrl+o",
      keyHint: () => "ctrl+o",
    };
    const compact = renderSubagentResults(message, opts, theme)?.render(80);
    expect(compact).toHaveLength(1);
    expect(compact?.[0]).toContain("quota exceeded");
    message.details.full = true;
    expect(renderSubagentResults(message, opts, theme)?.render(80).join("\n")).toContain(
      "partial response",
    );
    const wait = renderControlResult(
      {
        content: [{ type: "text", text: batch.content }],
        details: { ...batch, operation: "wait" },
      },
      { expanded: false, isPartial: false },
      theme,
      {} as never,
    ).render(80);
    expect(wait.join(" ")).toContain("quota exceeded");
  });

  it("renders foreground subagent calls and results compactly unless expanded", () => {
    const theme = {
      fg: (_color: string, text: string) => text,
      bold: (text: string) => text,
    } as unknown as Theme;

    const callLines = renderSubagentCall(
      { task: "Inspect auth flow\nMore details", label: "auth-check", access: "read" },
      theme,
      {} as never,
    ).render(80);
    expect(callLines[0]).toContain("subagent auth-check [read]");
    expect(callLines[1]).toContain("Inspect auth flow");

    // Narrow width check: no renderer line ever overflows width.
    const narrowCall = renderSubagentCall(
      {
        task: "A very long task description line",
        label: "x".repeat(80),
        access: "inspect",
        background: true,
      },
      theme,
      {} as never,
    ).render(30);
    for (const line of narrowCall) expect(line.length).toBeLessThanOrEqual(30);

    const narrowPartial = renderSubagentResult(
      { content: [{ type: "text", text: "running ".repeat(20) }], details: { runId: "abc" } },
      { expanded: false, isPartial: true },
      theme,
      {} as never,
    ).render(30);
    for (const line of narrowPartial) expect(line.length).toBeLessThanOrEqual(30);

    const collapsed = renderSubagentResult(
      {
        content: [{ type: "text", text: "Run: abc\nOutcome: completed\n\nAll good." }],
        details: {
          runId: "abc",
          label: "auth-check",
          status: "completed",
          elapsedMs: 4200,
          worktreeBranch: "subagent/auth-check-abc",
          worktreeKept: "uncommitted changes",
          preview: "All good.",
        },
      },
      { expanded: false, isPartial: false },
      theme,
      {} as never,
    ).render(80);
    expect(collapsed.join("\n")).toContain("✓ completed · 4.2s");
    expect(collapsed.join("\n")).toContain("branch: subagent/auth-check-abc");
    expect(collapsed.join("\n")).toContain("All good.");
    expect(collapsed.join("\n")).not.toContain("Run: abc");

    const expanded = renderSubagentResult(
      {
        content: [{ type: "text", text: "Run: abc\nOutcome: completed\n\nAll good." }],
        details: { runId: "abc", status: "completed" },
      },
      { expanded: true, isPartial: false },
      theme,
      {} as never,
    ).render(80);
    expect(expanded.join("\n")).toContain("Run: abc");

    // When details is undefined (tool threw an error), render ✗ error + first lines of rawText.
    const errored = renderSubagentResult(
      {
        content: [
          { type: "text", text: "Another writer (w1) is already running\nPass worktree: true" },
        ],
        details: undefined as never,
      },
      { expanded: false, isPartial: false },
      theme,
      {} as never,
    ).render(80);
    expect(errored.join("\n")).toContain("✗ error");
    expect(errored.join("\n")).toContain("Another writer (w1) is already running");
    expect(errored.join("\n")).not.toContain("✗ done");

    // renderSubagentCall shows [worktree] alongside inspect/read, model/thinking overrides, continueFrom, and single-line label.
    const comboCall = renderSubagentCall(
      {
        task: "Investigate",
        label: "line1\nline2\tcol",
        access: "inspect",
        worktree: true,
        provider: "ollama",
        model: "qwen2.5-coder:32b",
        thinking: "high",
        continueFrom: "0123456789abcdef0123",
      },
      theme,
      {} as never,
    ).render(140);
    expect(comboCall[0]).toContain("subagent line1 line2 col");
    expect(comboCall[0]).not.toContain("\n");
    expect(comboCall[0]).toContain("inspect");
    expect(comboCall[0]).toContain("worktree");
    expect(comboCall[0]).toContain("ollama/qwen2.5-coder:32b");
    expect(comboCall[0]).toContain("thinking:high");
    expect(comboCall[0]).toContain("continue:01234567");

    // subagent_control compact renderCall / renderResult.
    const ctrlListCall = renderControlCall({ operation: "list" }, theme, {} as never).render(80);
    expect(ctrlListCall[0]).toContain("subagent_control list");

    const ctrlWaitCall = renderControlCall(
      { operation: "wait", runIds: ["aaaa1111bbbb2222cccc", "dddd3333eeee4444ffff"] },
      theme,
      {} as never,
    ).render(80);
    expect(ctrlWaitCall[0]).toContain("subagent_control wait");
    expect(ctrlWaitCall[0]).toContain("2 runs");

    const ctrlListRes = renderControlResult(
      {
        content: [{ type: "text", text: "{}" }],
        details: {
          operation: "list",
          runs: [
            { runId: "aaaa1111bbbb2222cccc", label: "alpha", status: "running" },
            { runId: "dddd3333eeee4444ffff", label: "beta", status: "completed" },
          ],
        },
      },
      { expanded: false, isPartial: false },
      theme,
      {} as never,
    ).render(80);
    expect(ctrlListRes.join("\n")).toContain("2 runs");
    expect(ctrlListRes.join("\n")).toContain("alpha (running)");
    expect(ctrlListRes.join("\n")).not.toContain("{");

    const ctrlErrRes = renderControlResult(
      {
        content: [{ type: "text", text: "wait refused: invalid runIds" }],
        details: undefined as never,
      },
      { expanded: false, isPartial: false },
      theme,
      {} as never,
    ).render(80);
    expect(ctrlErrRes.join("\n")).toContain("✗ error");
    expect(ctrlErrRes.join("\n")).toContain("wait refused: invalid runIds");

    const ctrlWaitRes = renderControlResult(
      {
        content: [{ type: "text", text: "full wait payload" }],
        details: {
          operation: "wait",
          runIds: ["r1"],
          overflowed: ["r2"],
          stillRunning: ["r3"],
        },
      },
      { expanded: false, isPartial: false },
      theme,
      {} as never,
    ).render(80);
    expect(ctrlWaitRes.join("\n")).toContain("1 returned · 1 omitted · 1 running");

    const partialWait = renderControlResult(
      {
        content: [{ type: "text", text: "answer\n\nwait error: r2" }],
        details: { operation: "wait", runIds: ["r1"], failedReads: ["r2"] },
      },
      { expanded: false, isPartial: false },
      theme,
      {} as never,
    ).render(80);
    expect(partialWait.join("\n")).toContain("✗ 1 returned · 1 unreadable");

    const ctrlCancelRes = renderControlResult(
      {
        content: [{ type: "text", text: "Cancelled run r1 (worker)." }],
        details: { operation: "cancel", outcome: "cancelled", label: "worker", runIds: ["r1"] },
      },
      { expanded: false, isPartial: false },
      theme,
      {} as never,
    ).render(80);
    expect(ctrlCancelRes.join("\n")).toContain("✓ Cancelled run r1 (worker).");

    const ctrlNarrow = renderControlResult(
      {
        content: [{ type: "text", text: "waiting ".repeat(20) }],
        details: { operation: "wait" },
      },
      { expanded: false, isPartial: true },
      theme,
      {} as never,
    ).render(25);
    for (const line of ctrlNarrow) expect(line.length).toBeLessThanOrEqual(25);
  });

  it("tracks delivered run IDs from both background deliveries and wait tool results", () => {
    const ids = deliveredRunIds([
      {
        type: "custom_message",
        customType: RESULTS_TYPE,
        details: { runIds: ["run-1", "run-2"] },
      },
      {
        type: "message",
        message: {
          role: "toolResult",
          toolName: "subagent_control",
          details: { runIds: ["run-3"] },
        },
      },
      {
        type: "message",
        message: {
          role: "toolResult",
          toolName: "subagent_control",
          isError: true,
          details: { operation: "wait", runIds: ["retry"] },
        },
      },
    ]);
    expect([...ids].sort()).toEqual(["run-1", "run-2", "run-3"]);
  });

  it("keeps the send inside the gate so a clear waits for it", async () => {
    const gate = createDeliveryGate();
    const events: string[] = [];
    let releaseSend!: () => void;
    const sendHeld = new Promise<void>((resolve) => {
      releaseSend = resolve;
    });
    let markSendStarted!: () => void;
    const sendStarted = new Promise<void>((resolve) => {
      markSendStarted = resolve;
    });
    const deliver = createPendingDeliverer<object>({
      gate,
      collect: async (_ctx, inflight) => {
        inflight.add("run-a");
        return {
          content: "done",
          runIds: ["run-a"],
          summaries: [{ runId: "run-a", label: "job", status: "completed" }],
          hasMore: false,
        };
      },
      send: async () => {
        events.push("send:start");
        markSendStarted();
        await sendHeld;
        events.push("send:end");
      },
    });
    const delivering = deliver({}, true);
    await sendStarted;

    let clearSawMark = false;
    const clearing = gate.run(async (inflight) => {
      clearSawMark = inflight.has("run-a");
      events.push("clear");
      inflight.clear();
    });
    // The clear must stay queued until the gated send completes.
    await Promise.resolve();
    expect(events).toEqual(["send:start"]);

    releaseSend();
    await Promise.all([delivering, clearing]);
    expect(clearSawMark).toBe(true);
    expect(events).toEqual(["send:start", "send:end", "clear"]);
    expect(await gate.run(async (inflight) => inflight.has("run-a"))).toBe(false);
  });
});
