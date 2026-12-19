import { mkdtemp, rm, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  cleanupOldRuns,
  isTakenOver,
  listRuns,
  markTakenOver,
  readConfig,
  readResult,
  readRun,
  runPaths,
  writeResult,
  writeRun,
  type RunRecord,
} from "../src/store.ts";

let dir: string;
let prevState: string | undefined;

function sampleRun(overrides: Partial<RunRecord> = {}): RunRecord {
  return {
    version: 2,
    id: "0123456789abcdef0123",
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
    createdAt: 1_000,
    finishedAt: null,
    ...overrides,
  };
}

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "pirs-store-"));
  prevState = process.env.PI_SUBAGENTS_STATE_DIR;
  process.env.PI_SUBAGENTS_STATE_DIR = dir;
});

afterEach(async () => {
  if (prevState === undefined) delete process.env.PI_SUBAGENTS_STATE_DIR;
  else process.env.PI_SUBAGENTS_STATE_DIR = prevState;
  await rm(dir, { recursive: true, force: true });
});

describe("store", () => {
  it("writes, reads, and lists runs sorted by creation time", async () => {
    const newer = sampleRun({ id: "aaaaaaaaaaaaaaaaaaaa", createdAt: 200 });
    const older = sampleRun({ id: "bbbbbbbbbbbbbbbbbbbb", createdAt: 100 });
    await writeRun(newer);
    await writeRun(older);

    expect((await readRun(newer.id)).createdAt).toBe(200);
    expect((await listRuns()).map((r) => r.id)).toEqual([older.id, newer.id]);
  });

  it("reads default config and rejects malformed config.json", async () => {
    expect(await readConfig()).toEqual({
      maxConcurrent: 4,
      placement: "tab",
      keepOpen: false,
      piNotifications: "compact",
      piAutoWake: true,
      keepRunsForMs: 30 * 86_400_000,
    });

    await writeFile(
      join(dir, "config.json"),
      JSON.stringify({ maxConcurrent: 8, placement: "split", keepOpen: true }),
    );
    expect(await readConfig()).toEqual({
      maxConcurrent: 8,
      placement: "split",
      keepOpen: true,
      piNotifications: "compact",
      piAutoWake: true,
      keepRunsForMs: 30 * 86_400_000,
    });

    for (const invalid of [{ piNotifications: "quiet" }, { piAutoWake: "false" }]) {
      await writeFile(join(dir, "config.json"), JSON.stringify(invalid));
      await expect(readConfig()).rejects.toThrow(/piNotifications|piAutoWake/);
    }

    await writeFile(join(dir, "config.json"), JSON.stringify({ maxConcurrent: 0 }));
    await expect(readConfig()).rejects.toThrow(/\/maxConcurrent.*>= 1/);

    await writeFile(join(dir, "config.json"), JSON.stringify({ maxConcurent: 2 }));
    await expect(readConfig()).rejects.toThrow(/maxConcurent/);

    await writeFile(join(dir, "config.json"), JSON.stringify({ placement: "popup" }));
    await expect(readConfig()).rejects.toThrow(/\/placement/);
  });

  it("does not steal a lock whose owner has not written its PID yet", async () => {
    const id = "33333333333333333333";
    await writeRun(sampleRun({ id, status: "cancelled", finishedAt: 50 }));
    const lock = join(runPaths(id).dir, ".write.lock");
    await writeFile(lock, "");

    const stale = writeRun(sampleRun({ id, status: "running", finishedAt: null }));
    expect(
      await Promise.race([stale.then(() => "settled"), delay(150).then(() => "waiting")]),
    ).toBe("waiting");

    await rm(lock);
    await stale;
    expect((await readRun(id)).status).toBe("cancelled");
  });

  it("reclaims an unreadable lock left behind by a crashed writer", async () => {
    const id = "44444444444444444444";
    await writeRun(sampleRun({ id, status: "running" }));
    const lock = join(runPaths(id).dir, ".write.lock");
    await writeFile(lock, "");
    await utimes(lock, new Date(0), new Date(0));

    await writeRun(sampleRun({ id, status: "completed", finishedAt: 60 }));
    expect((await readRun(id)).status).toBe("completed");
  });

  it("keeps the first terminal status and its record when a stale copy is written again", async () => {
    const id = "0123456789abcdef0123";
    const watcher = sampleRun({
      id,
      status: "running",
      diagnostic: "from watcher",
      sessionFile: "/tmp/watcher.jsonl",
      worktree: {
        path: "/tmp/worker",
        branch: "subagent/stale",
        base: "base-sha",
        repository: "/tmp/repo",
      },
    });
    const ended = sampleRun({
      id,
      status: "cancelled",
      finishedAt: 50,
      diagnostic: "cancelled by parent",
      sessionFile: "/tmp/ended.jsonl",
      worktree: {
        path: "/tmp/worker",
        branch: "subagent/ended",
        base: "base-sha",
        repository: "/tmp/repo",
        diffStat: " 1 file changed, 2 insertions(+)",
        removedAt: 60,
      },
      waiting: { kind: "permission", title: "Project trust", since: 10 },
    });
    await writeRun(watcher);
    await writeRun(ended);
    const endedDisk = await readRun(id);
    expect(endedDisk.status).toBe("cancelled");
    expect(endedDisk.finishedAt).toBe(50);
    expect(endedDisk.waiting).toBeNull();

    await writeRun(watcher);
    const disk = await readRun(id);
    expect(disk.status).toBe("cancelled");
    expect(disk.finishedAt).toBe(50);
    expect(disk.waiting).toBeNull();
    expect(disk.sessionFile).toBe("/tmp/ended.jsonl");
    expect(disk.diagnostic).toBe("cancelled by parent");
    expect(disk.worktree).toEqual(ended.worktree);

    await writeRun(
      sampleRun({
        id,
        status: "failed",
        finishedAt: 80,
        diagnostic: "SIGTERM shutdown",
        sessionFile: "/tmp/late.jsonl",
      }),
    );
    const kept = await readRun(id);
    expect(kept.status).toBe("cancelled");
    expect(kept.finishedAt).toBe(50);
    expect(kept.waiting).toBeNull();
    expect(kept.sessionFile).toBe("/tmp/ended.jsonl");
    expect(kept.diagnostic).toBe("cancelled by parent");
    expect(kept.worktree).toEqual(ended.worktree);
  });

  it("still applies a non-terminal update, including waiting", async () => {
    const id = "abcdefabcdefabcdefab";
    await writeRun(sampleRun({ id, status: "queued", rex: null }));
    await writeRun(
      sampleRun({
        id,
        status: "running",
        rex: { sessionId: "session:p", windowId: null, blockId: "block:1" },
        waiting: { kind: "input", title: "Ask", since: 4 },
      }),
    );
    const disk = await readRun(id);
    expect(disk.status).toBe("running");
    expect(disk.rex?.blockId).toBe("block:1");
    expect(disk.waiting?.title).toBe("Ask");
  });

  it("handles atomic takeover claims and respects existing results", async () => {
    const id = "11111111111111111111";
    await writeRun(sampleRun({ id }));
    expect(await isTakenOver(id)).toBe(false);
    expect(await markTakenOver(id)).toBe("claimed");
    expect(await isTakenOver(id)).toBe(true);
    expect(await markTakenOver(id)).toBe("already_taken");

    const finishedId = "22222222222222222222";
    await writeRun(sampleRun({ id: finishedId }));
    await writeResult({
      version: 2,
      runId: finishedId,
      outcome: "completed",
      assistantText: "done",
      stopReason: "stop",
      reason: null,
      sessionFile: null,
      model: { provider: "anthropic", model: "claude-sonnet-4-5", thinking: "off" },
      finishedAt: 500,
    });
    expect(await readResult(finishedId)).not.toBeNull();
    expect(await markTakenOver(finishedId)).toBe("finished");
    expect(await isTakenOver(finishedId)).toBe(false);
  });

  it("cleans up old finished runs while keeping recent, running, and taken_over runs", async () => {
    const now = 100 * 86_400_000;
    const oldDone = sampleRun({
      id: "00000000000000000001",
      status: "completed",
      finishedAt: now - 40 * 86_400_000,
    });
    const recentDone = sampleRun({
      id: "00000000000000000002",
      status: "completed",
      finishedAt: now - 5 * 86_400_000,
    });
    const oldTakenOver = sampleRun({
      id: "00000000000000000003",
      status: "taken_over",
      finishedAt: now - 50 * 86_400_000,
    });
    const live = sampleRun({ id: "00000000000000000004", status: "running", finishedAt: null });

    for (const r of [oldDone, recentDone, oldTakenOver, live]) await writeRun(r);
    expect(await cleanupOldRuns(now)).toBe(1);
    expect((await listRuns()).map((r) => r.id)).toEqual([recentDone.id, oldTakenOver.id, live.id]);
    await expect(readRun(oldDone.id)).rejects.toThrow();
    expect(runPaths(recentDone.id).run).toContain(recentDone.id);
    expect(() => runPaths("../escape")).toThrow("Invalid run ID");
  });
});
