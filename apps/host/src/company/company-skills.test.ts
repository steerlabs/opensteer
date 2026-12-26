import { withoutCompany } from "@opensteer/database/test-support/company";
import { parseCompanyRules } from "@opensteer/core";
import { Company, companyInForce } from "@opensteer/database";
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, onTestFinished, vi } from "vitest";
import { agentToolsPlanForRun } from "../agents/agent-tools-plan.js";
import { CompanySkills } from "./company-skills.js";

function rules(files: Record<string, string>) {
  const parsed = parseCompanyRules({ revision: "r1", files });
  if (!parsed.ok) throw new Error(parsed.problem);
  return companyInForce({ rules: parsed.rules, name: "Acme" });
}

/** A Home's packages, in a directory of their own, and its clock. */
async function home() {
  vi.useFakeTimers({ toFake: ["setTimeout"] });
  onTestFinished(() => void vi.useRealTimers());
  const directory = await mkdtemp(join(tmpdir(), "company-skills-"));
  onTestFinished(() => rm(directory, { force: true, recursive: true }));
  const errors: unknown[] = [];
  const onError = (error: unknown) => errors.push(error);
  const start = (company: Company) =>
    new CompanySkills({ company, packageDirectory: directory, onError });
  const company = withoutCompany();
  return {
    company,
    directory,
    errors,
    onDisk: () => readdir(directory),
    skills: start(company),
    start,
  };
}
const minutes = (count: number) => vi.advanceTimersByTimeAsync(count * 60_000);

it("packs the company's skills once for each content, and keeps the last ones to be fetched", async () => {
  const { company, directory, skills } = await home();
  expect(await skills.current()).toEqual([]);
  const files = { "skills/expenses/SKILL.md": "First", "skills/expenses/forms/a.txt": "Form" };
  company.set(rules(files));
  const [first] = await skills.current();
  expect(first).toMatchObject({ pluginId: "company-skills", name: "company_skills" });
  const packed = (path: string, digest = first!.digest) =>
    readFile(join(directory, digest, path), "utf8");
  expect(await packed("skills/expenses/SKILL.md")).toBe("First");
  expect(await packed("skills/expenses/forms/a.txt")).toBe("Form");
  // New rules with the same skills are the same package.
  company.set(rules({ ...files, "AGENTS.md": "Be kind." }));
  expect(await skills.current()).toEqual([first]);

  company.set(rules({ "skills/expenses/SKILL.md": "Second" }));
  const [second] = await skills.current();
  expect(second!.digest).not.toBe(first!.digest);
  // A Run dispatched a moment ago still finds the version it was given.
  expect(skills.recent).toEqual([first, second]);
  expect(await packed("skills/expenses/SKILL.md")).toBe("First");
  expect(skills.directoryOf(first!.digest)).toBe(join(directory, first!.digest));
  expect(skills.directoryOf("another")).toBeUndefined();
});

it("deletes what the company takes back once no Run can wait for it, and keeps what is in force", async () => {
  const { company, errors, onDisk, skills } = await home();
  company.set(rules({ "skills/expenses/SKILL.md": "First" }));
  const [first] = await skills.current();
  company.set(rules({ "skills/expenses/SKILL.md": "Second" }));
  const [second] = await skills.current();
  // New rules about something else store the same package again, and it stays.
  company.set(rules({ "skills/expenses/SKILL.md": "Second", "AGENTS.md": "Be kind." }));
  await minutes(1);
  expect((await onDisk()).toSorted()).toEqual([first!.digest, second!.digest].toSorted());
  await minutes(2);
  await vi.waitFor(async () => expect(await onDisk()).toEqual([second!.digest]));
  expect(skills.recent).toEqual([second]);
  expect(skills.directoryOf(first!.digest)).toBeUndefined();

  // The access ends: at once nothing of the company's is left here.
  company.set(null);
  expect(await skills.current()).toEqual([]);
  await vi.waitFor(async () => expect(await onDisk()).toEqual([]));
  expect(skills.recent).toEqual([]);
  // The same skills come back: they are packed again.
  company.set(rules({ "skills/expenses/SKILL.md": "Second" }));
  expect(await skills.current()).toEqual([second]);
  expect(await onDisk()).toEqual([second!.digest]);
  expect(errors).toEqual([]);
});

it("packs whatever the rules may name, so that no name stops every Run", async () => {
  const { company, skills } = await home();
  const outcomes: Record<string, string> = {};
  for (const names of [
    ["Über uns – 1.md"],
    ["how?.md"],
    ["a|b.md"],
    ["aux.md"],
    ["LPT1"],
    ["end."],
    ["end /x.md"],
    ["Notes.md", "notes.md"],
    ["Docs/x.md", "docs/y.md"],
    ["docs", "Docs/y.md"],
    ["x".repeat(256)],
  ]) {
    const files = ["SKILL.md", ...names].map((name) => [`skills/claims/${name}`, "Text"]);
    const parsed = parseCompanyRules({ revision: "r1", files: Object.fromEntries(files) });
    if (parsed.ok) company.set(companyInForce({ rules: parsed.rules }));
    outcomes[names[0]!.slice(0, 20)] = parsed.ok
      ? await skills.current().then(
          ([packed]) => (packed ? "packed" : "nothing"),
          () => "stops every Run",
        )
      : "refused";
  }
  const refused = Object.keys(outcomes).slice(1);
  expect(outcomes).toEqual({
    "Über uns – 1.md": "packed",
    ...Object.fromEntries(refused.map((name) => [name, "refused"])),
  });
});

it("starts without what an earlier Home left there", async () => {
  const { company, directory, onDisk, skills, start } = await home();
  company.set(rules({ "skills/expenses/SKILL.md": "First" }));
  await skills.current();
  company.set(rules({ "skills/expenses/SKILL.md": "Second" }));
  const [second] = await skills.current();
  // It stopped halfway through another one.
  await mkdir(join(directory, "half"));
  await writeFile(join(directory, "half", "SKILL.md"), "Third");

  const again = start(company);
  await again.start();
  expect(await onDisk()).toEqual([second!.digest]);
  expect(await again.current()).toEqual([second]);
  await start(withoutCompany()).start();
  expect(await onDisk()).toEqual([]);
  await rm(directory, { recursive: true });
  await start(withoutCompany()).start();
});

it("puts the company's instructions into every Run's startup context, whoever it works for", () => {
  const plan = (company: ReturnType<typeof rules> | null, personalContext = true) =>
    agentToolsPlanForRun({
      accessMode: "auto",
      capabilities: { apps: false, computerUse: false, pages: false, tabs: false },
      company,
      personalContext,
      purpose: "task",
    });
  const acme = rules({ "AGENTS.md": "Be kind to every customer." });
  for (const personalContext of [true, false]) {
    const { instructions, toolsRevision } = plan(acme, personalContext);
    const plain = plan(null, personalContext);
    expect(instructions).toBe(
      `${plain.instructions}\n\nInstructions from Acme, for all work here:\nBe kind to every customer.`,
    );
    // An engine kept from an earlier Run is not reused with other instructions.
    expect(toolsRevision).not.toBe(plain.toolsRevision);
  }
  expect(plan(rules({}))).toEqual(plan(null));
});
