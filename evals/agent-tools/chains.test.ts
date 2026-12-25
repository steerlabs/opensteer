import { mkdtemp, mkdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { allCases, casesIn, parseCases } from "./cases.js";
import { caseChain, copyWorkspace, plan } from "./chains.js";

it("copies actual output to the cold workspace, excludes harness state, and rejects symlinks", async () => {
  const root = await mkdtemp(join(tmpdir(), "eval-chain-"));
  try {
    const a = join(root, "a"),
      b = join(root, "b");
    await mkdir(a);
    await writeFile(join(a, "answer.txt"), "corrected value");
    await copyWorkspace(a, b);
    expect(await readFile(join(b, "answer.txt"), "utf8")).toBe("corrected value");
    await symlink(join(a, "answer.txt"), join(a, "alias"));
    await expect(copyWorkspace(a, b)).rejects.toThrow("symlink");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

it("resolves the real memory chains and rejects missing or forward dependencies", async () => {
  const cases = await casesIn("memory");
  expect(
    caseChain(
      cases.find((c) => c.id === "memory-reenable-after-erasure")!,
      cases,
    ).map((c) => c.id),
  ).toEqual([
    "memory-stop-while-running",
    "memory-stop-continuation",
    "memory-reenable-after-erasure",
  ]);
  for (const c of cases.filter((c) => c.after && c.id !== "memory-reenable-after-erasure"))
    expect(caseChain(c, cases).map((c) => c.id)).toEqual([c.after, c.id]);
  const c = cases[0]!;
  expect(() => parseCases(JSON.stringify({ ...c, after: "missing" }))).toThrow("earlier");
});

it("starts no run of more turns than allowed, and all cases only when asked for them", async () => {
  const cases = await allCases();
  // The turns before a case count too, once for each sample.
  const last = cases.filter((c) => c.id === "memory-reenable-after-erasure");
  const once = caseChain(last[0]!, cases).flatMap(({ turns }) => turns).length;
  expect(once).toBeGreaterThan(last[0]!.turns.length);
  expect(plan(last, cases, 3, once * 3)).toEqual({ turns: once * 3 });
  expect(plan(last, cases, 3, once * 3 - 1).refusal).toContain("Not started");
  expect(plan(cases, cases, 1).refusal).toContain("Not started");
  const tuning = cases.filter((c) => c.cause !== undefined && !c.heldOut);
  expect(plan(tuning, cases, 3).refusal).toBeUndefined();
});
