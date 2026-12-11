import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  createWorktree,
  findRepoRoot,
  finishWorktree,
  listSubagentWorktrees,
  removeSubagentWorktree,
} from "../src/worktree.ts";

let root: string;
let repo: string;

function git(cwd: string, args: string[]): string {
  return execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8" }).trim();
}

beforeEach(async () => {
  root = await realpath(await mkdtemp(join(tmpdir(), "pirs-wt-")));
  repo = join(root, "app");
  await mkdir(join(repo, "sub"), { recursive: true });
  git(repo, ["init", "-q", "-b", "main"]);
  git(repo, ["config", "user.email", "test@example.com"]);
  git(repo, ["config", "user.name", "Test"]);
  git(repo, ["config", "commit.gpgsign", "false"]);
  await writeFile(join(repo, "sub", "hello.txt"), "initial\n");
  git(repo, ["add", "."]);
  git(repo, ["commit", "-q", "-m", "init"]);
});

afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

describe("worktree", () => {
  it("finds repo root and returns null outside git", async () => {
    expect(await findRepoRoot(join(repo, "sub"))).toBe(repo);
    const plain = join(root, "plain");
    await mkdir(plain);
    expect(await findRepoRoot(plain)).toBeNull();
  });

  it("creates worktree preserving subdirectory and removes it when untouched", async () => {
    const created = await createWorktree(repo, join(repo, "sub"), "Fix Login!", "abcdef1234567890");
    expect(created.worktree.branch).toBe("subagent/fix-login-abcdef12");
    expect(created.worktree.path).toBe(join(root, "app.worktrees", "fix-login-abcdef12"));
    expect(created.cwd).toBe(join(created.worktree.path, "sub"));
    expect(existsSync(join(created.cwd, "hello.txt"))).toBe(true);

    const retired = await finishWorktree(created.worktree);
    expect(retired.removedAt).toBeTypeOf("number");
    expect(existsSync(created.worktree.path)).toBe(false);
    expect(git(repo, ["branch", "--list", created.worktree.branch])).toBe("");
  });

  it("keeps worktree with uncommitted or untracked changes and records both in diffStat", async () => {
    const { worktree } = await createWorktree(repo, repo, "dirty", "1111111122222222");
    await writeFile(join(worktree.path, "new-file.txt"), "brand new\n");

    const finished = await finishWorktree(worktree);
    expect(finished.removedAt).toBeUndefined();
    expect(finished.keptReason).toBe("uncommitted changes");
    expect(finished.diffStat).toContain("?? new-file.txt");
    expect(existsSync(worktree.path)).toBe(true);

    const listed = await listSubagentWorktrees(repo);
    expect(listed).toEqual([{ path: worktree.path, branch: worktree.branch, dirty: true }]);
    await removeSubagentWorktree(repo, worktree.path, worktree.branch, true);
    expect(await listSubagentWorktrees(repo)).toEqual([]);
  });

  it("keeps worktree with unmerged commits and removes it once merged", async () => {
    const { worktree } = await createWorktree(repo, repo, "feature", "3333333344444444");
    await writeFile(join(worktree.path, "sub", "hello.txt"), "committed\n");
    git(worktree.path, ["add", "."]);
    git(worktree.path, ["commit", "-q", "-m", "work"]);

    const kept = await finishWorktree(worktree);
    expect(kept.removedAt).toBeUndefined();
    expect(kept.keptReason).toBe("unmerged commits on branch");
    expect(kept.diffStat).toContain("hello.txt");

    git(repo, ["merge", "-q", "--ff-only", worktree.branch]);
    const cleaned = await finishWorktree(worktree);
    expect(cleaned.removedAt).toBeTypeOf("number");
    expect(existsSync(worktree.path)).toBe(false);
  });

  it("keeps worktree and reports actual branch when subagent switches branches and commits", async () => {
    const { worktree } = await createWorktree(repo, repo, "switcher", "5555555566666666");
    git(worktree.path, ["checkout", "-q", "-b", "feat/custom-branch"]);
    await writeFile(join(worktree.path, "sub", "hello.txt"), "switched\n");
    git(worktree.path, ["add", "."]);
    git(worktree.path, ["commit", "-q", "-m", "on custom branch"]);

    const kept = await finishWorktree(worktree);
    expect(kept.removedAt).toBeUndefined();
    expect(kept.branch).toBe("feat/custom-branch");
    expect(kept.keptReason).toContain("feat/custom-branch");
    expect((await listSubagentWorktrees(repo)).some((w) => w.path === worktree.path)).toBe(true);
  });

  it("keeps worktree when child commits on subagent branch then detaches back to base", async () => {
    const { worktree } = await createWorktree(repo, repo, "detach-back", "7777777788888888");
    await writeFile(join(worktree.path, "sub", "hello.txt"), "committed then detached\n");
    git(worktree.path, ["add", "."]);
    git(worktree.path, ["commit", "-q", "-m", "commit on subagent branch"]);
    git(worktree.path, ["checkout", "-q", "--detach", worktree.base]);

    const kept = await finishWorktree(worktree);
    expect(kept.removedAt).toBeUndefined();
    expect(kept.keptReason).toContain(worktree.branch);
    expect(kept.diffStat).toContain("hello.txt");
    expect(git(repo, ["branch", "--list", worktree.branch])).toContain(worktree.branch);
  });

  it("reports detached HEAD + commit SHA instead of unchanged subagent branch when detached HEAD has new commits", async () => {
    const { worktree } = await createWorktree(repo, repo, "detach-commit", "8888888899999999");
    git(worktree.path, ["checkout", "-q", "--detach", worktree.base]);
    await writeFile(join(worktree.path, "sub", "hello.txt"), "detached commit\n");
    git(worktree.path, ["add", "."]);
    git(worktree.path, ["commit", "-q", "-m", "commit on detached HEAD"]);
    const detachedSha = git(worktree.path, ["rev-parse", "HEAD"]);

    const kept = await finishWorktree(worktree);
    expect(kept.removedAt).toBeUndefined();
    expect(kept.branch).not.toBe(worktree.branch);
    expect(kept.branch).toContain(detachedSha.slice(0, 8));
    expect(kept.keptReason).toMatch(/detached HEAD/i);
    expect(kept.keptReason).toContain(detachedSha.slice(0, 8));
    expect(kept.diffStat).toContain("hello.txt");
  });

  it("errors clearly on unborn repos and falls back to worktree root for untracked cwd subdirectories", async () => {
    const unborn = join(root, "unborn");
    await mkdir(unborn);
    git(unborn, ["init", "-q", "-b", "main"]);
    await expect(createWorktree(unborn, unborn, "unborn-wt", "99999999aaaaaaaa")).rejects.toThrow(
      /commit|unborn/i,
    );

    const untrackedSub = join(repo, "untracked-dir", "nested");
    await mkdir(untrackedSub, { recursive: true });
    const created = await createWorktree(repo, untrackedSub, "untracked-cwd", "aaaaaaaabbbbbbbb");
    expect(created.cwd).toBe(created.worktree.path);
    expect(existsSync(created.cwd)).toBe(true);
    expect(created.worktree.cwdNote).toContain("untracked-dir/nested");
  });

  it("keeps a clean worktree on disk when finishWorktree is called with keepOpen", async () => {
    const { worktree } = await createWorktree(repo, repo, "focused", "bbbbbbbbcccccccc");
    const kept = await finishWorktree(worktree, { keepOpen: true });
    expect(kept.removedAt).toBeUndefined();
    expect(kept.keptReason).toBe("pane kept open (focused)");
    expect(existsSync(worktree.path)).toBe(true);
    expect(git(repo, ["branch", "--list", worktree.branch])).toContain(worktree.branch);
  });
});
