import { mkdtemp, rm } from "node:fs/promises";
import { readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Check } from "typebox/value";
import extension from "../src/index.ts";
import { LaunchInput } from "../src/launch.ts";
import { writeRun, type RunRecord } from "../src/store.ts";

function sampleRun(id: string): RunRecord {
  return {
    version: 2,
    id,
    label: "child",
    parentSessionId: "sess-1",
    cwd: "/tmp",
    repoRoot: null,
    access: "write",
    background: false,
    placement: "tab",
    keepOpen: false,
    model: { provider: "anthropic", model: "claude-sonnet-4-5", thinking: "off" },
    continueFrom: null,
    rex: null,
    status: "running",
    waiting: null,
    sessionFile: null,
    diagnostic: null,
    createdAt: 1,
    finishedAt: null,
  };
}

function fakeHost() {
  const tools: string[] = [];
  const commands: string[] = [];
  const listeners = new Map<string, Set<(data: unknown) => void>>();
  const on = (channel: string, fn: (data: unknown) => void) => {
    let set = listeners.get(channel);
    if (!set) {
      set = new Set();
      listeners.set(channel, set);
    }
    set.add(fn);
    return () => set.delete(fn);
  };
  const emit = (channel: string, data: unknown) => {
    for (const fn of listeners.get(channel) ?? []) fn(data);
  };
  const pi = {
    events: { on, emit },
    on: () => () => undefined,
    registerCommand: (name: string) => {
      commands.push(name);
    },
    registerTool: (tool: { name: string }) => {
      tools.push(tool.name);
    },
    registerMessageRenderer: () => undefined,
    getThinkingLevel: () => "off",
  };
  return { pi: pi as unknown as ExtensionAPI, tools, commands };
}

describe("boundaries the instructions used to state", () => {
  let dir: string | undefined;
  let prevState: string | undefined;
  let prevRun: string | undefined;

  afterEach(async () => {
    if (prevRun === undefined) delete process.env.PI_SUBAGENTS_RUN_ID;
    else process.env.PI_SUBAGENTS_RUN_ID = prevRun;
    if (prevState === undefined) delete process.env.PI_SUBAGENTS_STATE_DIR;
    else process.env.PI_SUBAGENTS_STATE_DIR = prevState;
    if (dir) await rm(dir, { recursive: true, force: true });
    dir = undefined;
  });

  it("rejects keepOpen on the tool input and accepts a plain task", () => {
    expect(Check(LaunchInput, { task: "hello" })).toBe(true);
    expect(Check(LaunchInput, { task: "hello", keepOpen: true })).toBe(false);
  });

  it("registers no subagent tools in a child process, including a second load", async () => {
    dir = await mkdtemp(join(tmpdir(), "pirs-child-"));
    prevState = process.env.PI_SUBAGENTS_STATE_DIR;
    prevRun = process.env.PI_SUBAGENTS_RUN_ID;
    process.env.PI_SUBAGENTS_STATE_DIR = dir;
    const id = "abcdefabcdefabcdefab";
    await writeRun(sampleRun(id));
    process.env.PI_SUBAGENTS_RUN_ID = id;

    const host = fakeHost();
    await extension(host.pi);
    await extension(host.pi);

    expect(host.tools).toEqual([]);
    expect(host.commands).toEqual(["subagent-takeover"]);
  });

  it("reads program_status from Rex and does not touch the filesystem", () => {
    const src = readFileSync("rex/next_waiting.lua", "utf8");
    expect(src).toContain("com.superlogical.terminal.program_status");
    expect(src).not.toMatch(/\bio\.(open|lines|popen)\b/);
    expect(src).not.toMatch(/\bos\.(execute|remove|rename)\b/);
  });
});
