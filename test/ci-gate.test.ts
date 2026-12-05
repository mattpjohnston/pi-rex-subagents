import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

describe("CI gate", () => {
  it("runs scripts/check.sh so the PATH-stripped vitest is not only a local rule", () => {
    const yml = readFileSync(".github/workflows/ci.yml", "utf8");
    expect(yml).toContain("bash scripts/check.sh");
    expect(yml).not.toContain("pnpm typecheck");
    expect(yml).not.toContain("pnpm lint");
    expect(yml).not.toContain("pnpm fmt:check");
    expect(yml).not.toContain("pnpm test");
  });
});
