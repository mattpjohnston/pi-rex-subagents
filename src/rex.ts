import { execFile, spawn, type ChildProcess } from "node:child_process";
import { EventEmitter } from "node:events";
import { delimiter } from "node:path";
import { createInterface } from "node:readline";
import { Type } from "typebox";
import {
  errorText,
  isTakenOver,
  listRuns,
  parse,
  type Placement,
  type RexLocation,
} from "./store.ts";

export interface ProcessStatus {
  state: "live" | "exited" | "unknown";
  pid?: number;
  code?: number | null;
}

export interface BlockEvent {
  sessionId: string;
  blockId: string;
  name: string;
  payload: unknown;
}

export interface SessionViewBlock {
  blockId: string;
  label?: string;
  creatorName?: string;
}

export interface SessionViewLayer {
  layerId: string;
  kind: string;
  state?: string;
  blocks: SessionViewBlock[];
}

export interface SessionViewWindow {
  windowId: string;
  label?: string;
  focusedBlockId?: string | null;
  layers: SessionViewLayer[];
}

export interface SessionView {
  sessionId: string;
  label?: string;
  activeWindowId: string | null;
  windows: SessionViewWindow[];
}

export const MIN_SPLIT_COLS = 120;
export const MAX_TILED_BLOCKS_FOR_SPLIT = 3;

const RexEventSchema = Type.Object({
  type: Type.Literal("session_event"),
  payload: Type.Object({
    session_id: Type.String(),
    event: Type.Object({
      type: Type.Literal("block_event"),
      payload: Type.Object({
        block_id: Type.String(),
        name: Type.String(),
        payload: Type.Unknown(),
      }),
    }),
  }),
});

/** Right-half floating pane over the parent's tab. */
const FLOAT_BOUNDS = [0.5, 0.04, 0.49, 0.92];

/**
 * `--shell none` does not inherit PATH. CLI panes pass `--env PATH`;
 * `session.new_layer` passes the non-empty segments as `path_prepend`.
 */
function childPath(): { args: string[]; prepend: string[] } {
  const path = process.env.PATH;
  const prepend = (path ?? "").split(delimiter).filter(Boolean);
  // Empty segments mean the current directory, so only an unset/empty PATH omits the flag.
  return { args: path ? ["--env", "PATH"] : [], prepend };
}

function asObject(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error("Expected JSON object from Rex");
  }
  return value as Record<string, unknown>;
}

function rexBin(): string {
  return process.env.PI_SUBAGENTS_REX ?? "rex";
}

export async function rexCommand(
  args: string[],
): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    execFile(
      rexBin(),
      args,
      { encoding: "utf8", timeout: 15_000, maxBuffer: 4 * 1024 * 1024 },
      (error, stdout, stderr) => {
        if (error && (error.killed || typeof error.code !== "number")) {
          reject(error);
          return;
        }
        resolve({ code: typeof error?.code === "number" ? error.code : 0, stdout, stderr });
      },
    );
  });
}

export async function rexJson(args: string[]): Promise<Record<string, unknown>> {
  const reply = await rexCommand(args);
  if (reply.code !== 0) throw new Error(`Rex exit ${reply.code}: ${reply.stderr.trim()}`);
  return asObject(JSON.parse(reply.stdout));
}

async function rexApiCall(
  method: string,
  payload: Record<string, unknown>,
): Promise<Record<string, unknown>> {
  return rexJson(["api", "call", method, JSON.stringify(payload)]);
}

export async function sessionView(sessionId: string): Promise<SessionView> {
  const raw = await rexApiCall("session.view", { session_id: sessionId });
  const rawWindows = Array.isArray(raw.windows) ? raw.windows : [];
  const windows: SessionViewWindow[] = [];
  for (const w of rawWindows) {
    const wo = asObject(w);
    if (typeof wo.window_id !== "string") continue;
    const rawLayers = Array.isArray(wo.layers) ? wo.layers : [];
    const layers: SessionViewLayer[] = [];
    for (const l of rawLayers) {
      const lo = asObject(l);
      if (typeof lo.layer_id !== "string") continue;
      const rawBlocks = Array.isArray(lo.blocks) ? lo.blocks : [];
      const blocks: SessionViewBlock[] = [];
      for (const b of rawBlocks) {
        const bo = asObject(b);
        if (typeof bo.block_id !== "string") continue;
        blocks.push({
          blockId: bo.block_id,
          ...(typeof bo.label === "string" ? { label: bo.label } : {}),
          ...(typeof bo.creator_name === "string" ? { creatorName: bo.creator_name } : {}),
        });
      }
      layers.push({
        layerId: lo.layer_id,
        kind: typeof lo.kind === "string" ? lo.kind : "tiled",
        ...(typeof lo.state === "string" ? { state: lo.state } : {}),
        blocks,
      });
    }
    windows.push({
      windowId: wo.window_id,
      ...(typeof wo.label === "string" ? { label: wo.label } : {}),
      focusedBlockId: typeof wo.focused_block_id === "string" ? wo.focused_block_id : null,
      layers,
    });
  }
  return {
    sessionId,
    ...(typeof raw.label === "string" ? { label: raw.label } : {}),
    activeWindowId: typeof raw.active_window_id === "string" ? raw.active_window_id : null,
    windows,
  };
}

export async function isBlockFocused(location: RexLocation): Promise<boolean> {
  try {
    const view = await sessionView(location.sessionId);
    const active = view.windows.find((w) => w.windowId === view.activeWindowId);
    if (!active || active.focusedBlockId !== location.blockId) return false;
    const layer = active.layers.find((l) => l.blocks.some((b) => b.blockId === location.blockId));
    return layer?.state !== "minimized";
  } catch {
    return false;
  }
}

export async function terminalSize(
  location: RexLocation,
): Promise<{ cols: number; rows: number } | null> {
  try {
    const reply = await rexJson([
      "block",
      "call",
      "-s",
      location.sessionId,
      "-b",
      location.blockId,
      "size",
    ]);
    const cols = typeof reply.columns === "number" ? reply.columns : null;
    const rows = typeof reply.rows === "number" ? reply.rows : null;
    return cols && rows ? { cols, rows } : null;
  } catch {
    return null;
  }
}

export async function setBlockLabel(
  sessionId: string,
  blockId: string,
  label: string,
): Promise<void> {
  await rexApiCall("session.set_block_label", {
    session_id: sessionId,
    block_id: blockId,
    label,
  }).catch(() => undefined);
}

export async function setWindowLabel(
  sessionId: string,
  windowId: string,
  label: string,
): Promise<void> {
  await rexApiCall("session.set_window_label", {
    session_id: sessionId,
    window_id: windowId,
    label,
  }).catch(() => undefined);
}

export async function setLayerState(
  sessionId: string,
  layerId: string,
  state: "normal" | "minimized",
  focus = false,
): Promise<void> {
  await rexApiCall("session.set_layer_state", {
    session_id: sessionId,
    layer_id: layerId,
    state,
    ...(state === "normal" && focus ? { focus: true } : {}),
  });
}

export interface RexWhoami {
  sessionId: string;
  windowId: string | null;
  blockId: string | null;
}

export async function requireLocalRex(): Promise<RexWhoami> {
  const who = await rexJson(["whoami", "--json"]);
  if (typeof who.endpoint !== "string" || !who.endpoint.startsWith("unix:")) {
    throw new Error("pi-rex-subagents requires a local Rex server");
  }
  if (typeof who.session_id !== "string" || who.session_id.length === 0) {
    throw new Error("Not running inside a Rex session; start Pi inside Rex to use subagents");
  }
  return {
    sessionId: who.session_id,
    windowId: typeof who.window_id === "string" ? who.window_id : null,
    blockId: typeof who.block_id === "string" ? who.block_id : null,
  };
}

export async function locateBlock(
  blockId: string,
  sessionHint?: string,
): Promise<RexLocation | null> {
  const trySession = async (sessionId: string): Promise<RexLocation | null> => {
    const reply = await rexCommand(["block", "inspect", "-s", sessionId, blockId, "--json"]);
    if (reply.code === 3) return null;
    if (reply.code !== 0) throw new Error(`Rex inspect exit ${reply.code}: ${reply.stderr.trim()}`);
    const data = asObject(JSON.parse(reply.stdout));
    const block = asObject(data.block);
    const windowId = typeof block.window_id === "string" ? block.window_id : null;
    return { sessionId, windowId, blockId };
  };

  if (sessionHint) {
    const found = await trySession(sessionHint);
    if (found) return found;
  }
  const listed = await rexJson(["ls", "--json"]);
  if (!Array.isArray(listed.sessions)) return null;
  for (const entry of listed.sessions) {
    const sessionId = asObject(entry).session_id;
    if (typeof sessionId !== "string" || sessionId === sessionHint) continue;
    const found = await trySession(sessionId);
    if (found) return found;
  }
  return null;
}

interface OpenPaneOptions {
  sessionId: string;
  parentWindowId?: string | null;
  parentBlockId?: string;
  label: string;
  cwd: string;
  placement: Placement;
  keepOpen: boolean;
  argv: string[];
}

interface OpenedPane {
  location: RexLocation;
  placement: Placement;
  warning?: string;
}

async function openTabPane(options: {
  sessionId: string;
  parentWindowId?: string | null;
  label: string;
  cwd: string;
  keepOpen: boolean;
  argv: string[];
  detached?: boolean;
}): Promise<OpenedPane> {
  const { sessionId, parentWindowId, label, cwd, keepOpen, argv, detached } = options;
  const safeLabel = label.startsWith("-") ? ` ${label}` : label;
  const path = childPath();
  const reply = await rexJson([
    "window",
    "new",
    "-s",
    sessionId,
    safeLabel,
    "--focus=false",
    "-c",
    cwd,
    ...(keepOpen ? ["--keep-open"] : []),
    "--shell",
    "none",
    ...path.args,
    "--json",
    "--",
    ...argv,
  ]);
  const blockId = Array.isArray(reply.block_ids) ? reply.block_ids[0] : undefined;
  if (typeof reply.window_id !== "string" || typeof blockId !== "string") {
    throw new Error("Rex window new returned invalid IDs");
  }
  const opened: RexLocation = { sessionId, windowId: reply.window_id, blockId };
  if (detached) {
    try {
      await rexApiCall("session.detach_block", { session_id: sessionId, block_id: blockId });
      await setBlockLabel(sessionId, blockId, label);
      return { location: { sessionId, windowId: null, blockId }, placement: "detached" };
    } catch {
      // Detach failed; block remains in its window as a tab.
    }
  }
  if (parentWindowId) {
    const view = await sessionView(sessionId).catch(() => null);
    if (view) {
      const parentIdx = view.windows.findIndex((w) => w.windowId === parentWindowId);
      const nextWin = parentIdx >= 0 ? view.windows[parentIdx + 1] : undefined;
      if (nextWin && nextWin.windowId !== reply.window_id) {
        await rexApiCall("session.move_window", {
          session_id: sessionId,
          window_id: reply.window_id,
          before_window_id: nextWin.windowId,
        }).catch(() => undefined);
      }
    }
  }
  return { location: opened, placement: "tab" };
}

export async function openPaneWithPlacement(options: OpenPaneOptions): Promise<OpenedPane> {
  const { sessionId, parentWindowId, parentBlockId, label, cwd, placement, keepOpen, argv } =
    options;

  if (placement === "split") {
    if (!parentBlockId) throw new Error("split placement requires a Rex parent block ID");
    const size = await terminalSize({
      sessionId,
      windowId: parentWindowId ?? null,
      blockId: parentBlockId,
    });
    if (size && size.cols < MIN_SPLIT_COLS) {
      return openTabPane({ sessionId, parentWindowId, label, cwd, keepOpen, argv });
    }
    const view = await sessionView(sessionId).catch(() => null);
    const parentWin =
      view?.windows.find((w) =>
        w.layers.some((l) => l.blocks.some((b) => b.blockId === parentBlockId)),
      ) ?? (parentWindowId ? view?.windows.find((w) => w.windowId === parentWindowId) : undefined);
    if (parentWin) {
      const tiledBlocks = parentWin.layers
        .filter((l) => l.kind !== "floating")
        .reduce((sum, l) => sum + l.blocks.length, 0);
      if (tiledBlocks >= MAX_TILED_BLOCKS_FOR_SPLIT) {
        return openTabPane({
          sessionId,
          parentWindowId: parentWin.windowId,
          label,
          cwd,
          keepOpen,
          argv,
        });
      }
    }
    const path = childPath();
    const args = [
      "split",
      "-s",
      sessionId,
      "-b",
      parentBlockId,
      "--split=right",
      "--focus=false",
      "--label",
      label,
      "-c",
      cwd,
      ...(keepOpen ? ["--keep-open"] : []),
      "--shell",
      "none",
      ...path.args,
      "--json",
      "--",
      ...argv,
    ];
    const reply = await rexJson(args);
    const blockId = Array.isArray(reply.block_ids) ? reply.block_ids[0] : undefined;
    if (typeof blockId !== "string") throw new Error("Rex split returned no block ID");
    const located = await locateBlock(blockId, sessionId).catch(() => null);
    return { location: located ?? { sessionId, windowId: null, blockId }, placement: "split" };
  }

  if (placement === "float") {
    if (!parentBlockId) throw new Error("float placement requires a Rex parent block ID");
    const path = childPath();
    const parent = await locateBlock(parentBlockId, sessionId);
    if (!parent?.windowId) throw new Error("Parent pane is not inside a Rex window");
    const reply = await rexApiCall("session.new_layer", {
      session_id: sessionId,
      window_id: parent.windowId,
      bounds: FLOAT_BOUNDS,
      focus: false,
      layout: {
        block: {
          flavor: "com.superlogical.terminal.shell",
          label,
          options: {
            shell: "none",
            command: argv,
            cwd,
            exit: { on_completion: !keepOpen },
            path_prepend: path.prepend,
          },
        },
      },
    });
    const blockId = Array.isArray(reply.block_ids) ? reply.block_ids[0] : undefined;
    const layerId =
      typeof reply.layer_id === "string" && reply.layer_id.length > 0 ? reply.layer_id : null;
    if (typeof blockId !== "string") throw new Error("Rex new_layer returned no block ID");
    const created: RexLocation = {
      sessionId,
      windowId: parent.windowId,
      blockId,
      ...(layerId ? { layerId } : {}),
    };
    // The worker is already running. A display failure must not lose its handle or kill it.
    try {
      if (!layerId) throw new Error("Rex returned no layer ID");
      await setLayerState(sessionId, layerId, "minimized", false);
    } catch (error) {
      return {
        location: created,
        placement: "float",
        warning: `Could not minimize ${label}: ${errorText(error)}`,
      };
    }
    return { location: created, placement: "float" };
  }

  return openTabPane({
    sessionId,
    parentWindowId,
    label,
    cwd,
    keepOpen,
    argv,
    detached: placement === "detached",
  });
}

export async function openPane(options: OpenPaneOptions): Promise<RexLocation> {
  const pane = await openPaneWithPlacement(options);
  if (pane.warning) process.stderr.write(pane.warning + "\n");
  return pane.location;
}

export async function listAllBlockLocations(): Promise<Map<string, RexLocation> | null> {
  try {
    const listed = await rexJson(["ls", "--json"]);
    if (!Array.isArray(listed.sessions)) return new Map();
    const blocks = new Map<string, RexLocation>();
    for (const entry of listed.sessions) {
      const sessionId = asObject(entry).session_id;
      if (typeof sessionId !== "string") continue;
      const reply = await rexJson([
        "api",
        "call",
        "session.list_blocks",
        JSON.stringify({ session_id: sessionId }),
      ]);
      if (!Array.isArray(reply.blocks)) continue;
      for (const rawBlock of reply.blocks) {
        const block = asObject(rawBlock);
        if (typeof block.block_id !== "string") continue;
        const windowId = typeof block.window_id === "string" ? block.window_id : null;
        blocks.set(block.block_id, { sessionId, windowId, blockId: block.block_id });
      }
    }
    return blocks;
  } catch {
    return null;
  }
}

export async function inspectProcessAt(location: RexLocation): Promise<ProcessStatus> {
  try {
    const reply = await rexCommand([
      "block",
      "call",
      "-s",
      location.sessionId,
      "-b",
      location.blockId,
      "process",
    ]);
    if (reply.code !== 0) return { state: "unknown" };
    const data = asObject(JSON.parse(reply.stdout));
    if (data.last_exit && typeof data.last_exit === "object") {
      const code = asObject(data.last_exit).exit_code;
      return { state: "exited", code: typeof code === "number" ? code : null };
    }
    if (data.child && typeof data.child === "object") {
      const pid = asObject(data.child).pid;
      if (typeof pid === "number") return { state: "live", pid };
    }
    return { state: "unknown" };
  } catch {
    return { state: "unknown" };
  }
}

export async function observeProcess(
  location: RexLocation,
): Promise<{ location: RexLocation | null; process: ProcessStatus }> {
  try {
    const current = await locateBlock(location.blockId, location.sessionId);
    if (!current) return { location: null, process: { state: "exited", code: null } };
    return { location: current, process: await inspectProcessAt(current) };
  } catch {
    return { location, process: { state: "unknown" } };
  }
}

export async function closeBlock(location: RexLocation): Promise<void> {
  const reply = await rexCommand(["block", "close", "-s", location.sessionId, location.blockId]);
  if (reply.code !== 0 && reply.code !== 3) {
    throw new Error(`Rex block close exit ${reply.code}: ${reply.stderr.trim()}`);
  }
}

/** Intersect persisted ownership with live single-block layers. Never hide a mixed layer. */
export async function ownedDrawers(sessionId: string, win: SessionViewWindow) {
  const runs = new Map(
    (await listRuns())
      .filter((r) => r.rex?.sessionId === sessionId && r.status !== "taken_over")
      .map((r) => [r.rex?.blockId, r]),
  );
  const drawers = [];
  for (const layer of win.layers) {
    if (layer.kind !== "floating" || layer.blocks.length !== 1) continue;
    const run = runs.get(layer.blocks[0]?.blockId);
    if (run?.rex && !(await isTakenOver(run.id))) {
      drawers.push({ layer, run, blockId: run.rex.blockId });
    }
  }
  return drawers;
}

export async function focusBlock(location: RexLocation, anchorBlockId?: string): Promise<void> {
  let target = location;
  if (target.windowId === null) {
    if (!anchorBlockId) throw new Error("Detached pane needs REX_BLOCK to reattach as a split");
    await rexApiCall("session.move_block", {
      session_id: target.sessionId,
      block_id: target.blockId,
      anchor_block_id: anchorBlockId,
    });
    const relocated = await locateBlock(target.blockId, target.sessionId);
    if (!relocated?.windowId) return;
    target = relocated;
  }
  const view = await sessionView(target.sessionId).catch(() => null);
  const win = view?.windows.find((w) =>
    w.layers.some((l) => l.blocks.some((b) => b.blockId === target.blockId)),
  );
  const layer = win?.layers.find((l) => l.blocks.some((b) => b.blockId === target.blockId));
  if (layer?.kind === "floating" && layer.state === "minimized") {
    await setLayerState(target.sessionId, layer.layerId, "normal", true);
  } else if (!layer && target.layerId) {
    await setLayerState(target.sessionId, target.layerId, "normal", true);
  }
  await rexApiCall("session.focus_block", {
    session_id: target.sessionId,
    block_id: target.blockId,
  });
  await rexCommand([
    "do",
    "session.select",
    `session_id=${target.sessionId}`,
    `window_id=${win?.windowId ?? target.windowId}`,
    "--json",
  ]);
  if (win && layer?.kind === "floating" && layer.blocks.length === 1) {
    const drawers = await ownedDrawers(target.sessionId, win);
    if (!drawers.some((d) => d.blockId === target.blockId)) return;
    for (const sibling of drawers) {
      if (sibling.blockId !== target.blockId && sibling.layer.state !== "minimized") {
        await setLayerState(target.sessionId, sibling.layer.layerId, "minimized", false);
      }
    }
  }
}

export async function screenTail(location: RexLocation, lines = 15): Promise<string | null> {
  try {
    const reply = await rexCommand([
      "capture",
      "-s",
      location.sessionId,
      "-b",
      location.blockId,
      "--trim",
      "--unwrap",
    ]);
    if (reply.code !== 0) return null;
    const text = reply.stdout.trimEnd().split("\n").slice(-lines).join("\n").trim();
    return text ? text.slice(-2000) : null;
  } catch {
    return null;
  }
}

export function parseBlockEvent(raw: unknown): BlockEvent | null {
  try {
    const event = parse(RexEventSchema, raw).payload;
    return {
      sessionId: event.session_id,
      blockId: event.event.payload.block_id,
      name: event.event.payload.name,
      payload: event.event.payload.payload,
    };
  } catch {
    return null;
  }
}

/** Single push stream for all active subagents; started lazily, zero polling when idle. */
export class RexEvents {
  readonly changes = new EventEmitter();
  private child: ChildProcess | undefined;
  private reconnect: ReturnType<typeof setTimeout> | undefined;
  private stopped = false;
  private readonly watched = new Set<string>();

  watch(blockId: string): void {
    this.watched.add(blockId);
    this.start();
  }

  unwatch(blockId: string): void {
    this.watched.delete(blockId);
    if (this.watched.size === 0) {
      clearTimeout(this.reconnect);
      this.reconnect = undefined;
      this.child?.kill();
      this.child = undefined;
    }
  }

  private start(): void {
    if (this.child || this.stopped) return;
    const child = spawn(rexBin(), ["events", "--all", "--json"], {
      stdio: ["ignore", "pipe", "ignore"],
    });
    this.child = child;
    if (!child.stdout) return;
    const lines = createInterface({ input: child.stdout });
    lines.on("line", (line) => {
      if (line.length > 1024 * 1024) return;
      try {
        const event = parseBlockEvent(JSON.parse(line));
        if (
          event &&
          this.watched.has(event.blockId) &&
          (event.name === "child_exited" || event.name === "program_status_changed")
        ) {
          this.changes.emit(event.blockId, event);
        }
      } catch {
        // Ignore unrelated server events.
      }
    });
    child.on("error", () => undefined);
    child.once("close", () => {
      lines.close();
      if (this.child !== child) return;
      this.child = undefined;
      if (!this.stopped && this.watched.size > 0) {
        this.reconnect = setTimeout(() => this.start(), 1000);
      }
    });
  }

  stop(): void {
    this.stopped = true;
    clearTimeout(this.reconnect);
    this.child?.kill();
    this.child = undefined;
    this.watched.clear();
    this.changes.removeAllListeners();
  }
}
