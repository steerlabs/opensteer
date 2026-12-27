import { execFile } from "node:child_process";
import type { BigIntStats } from "node:fs";
import { win32 } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { systemFolderProblem, SystemFolderStop, windowsPlace } from "./systemFolderTrust.js";

vi.mock("node:child_process", async (importOriginal) => ({
  ...(await importOriginal<typeof import("node:child_process")>()),
  execFile: vi.fn(),
}));

const supervisor = String.raw`C:\app\opensteer-process-supervisor.exe`;
const programData = String.raw`E:\Data`;
const administrators = "O:BAD:PAI(A;OICI;FA;;;SY)(A;OICI;FA;;;BA)(A;OICI;0x1200a9;;;BU)";
const strangers = "O:S-1-5-21-1-2-3-1001D:PAI(A;OICI;FA;;;SY)";
const open = "O:BAD:PAI(A;OICI;FA;;;SY)(A;OICI;FA;;;BU)";

type Answer = Error | string | readonly { readonly sddl?: string; readonly error?: number }[];
/** What the supervisor says next, and the last answer from then on. */
let answers: Answer[] = [];
beforeEach(() => {
  vi.mocked(execFile).mockReset();
  vi.mocked(execFile).mockImplementation(((
    _file: string,
    _args: string[],
    _options: object,
    done: (error: Error | null, stdout: string) => void,
  ) => {
    const answer = answers.length > 1 ? answers.shift()! : answers[0]!;
    if (answer instanceof Error) return done(answer, "");
    done(
      null,
      typeof answer === "string" ? answer : JSON.stringify({ programData, folders: answer }),
    );
  }) as never);
});
afterEach(() => vi.unstubAllEnvs());

const entry = (path: string, ctimeNs = 1n) => ({ path, info: { ino: 7n, ctimeNs } as BigIntStats });
const parent = entry("parent");
const folder = entry("folder");
const asked = () => vi.mocked(execFile).mock.calls.map(([, args]) => args);

it("asks our own program where ProgramData is once, and with no environment", async () => {
  answers = [[]];
  const place = windowsPlace(supervisor);
  const found = win32.join(programData, "Opensteer", "system");
  expect([await place.directory(), await place.directory()]).toEqual([found, found]);
  expect(vi.mocked(execFile).mock.calls).toEqual([
    [
      supervisor,
      ["folder-access"],
      { windowsHide: true, timeout: 5_000, env: {} },
      expect.any(Function),
    ],
  ]);
});

it("takes the usual place until Windows says, and holds up nobody without a company", async () => {
  vi.stubEnv("SystemRoot", String.raw`D:\Windows`);
  answers = [new Error("It timed out"), "no answer", []];
  const place = windowsPlace(supervisor);
  const usual = String.raw`D:\ProgramData\Opensteer\system`;
  expect([await place.directory(), await place.directory()]).toEqual([usual, usual]);
  expect(await place.directory()).toBe(String.raw`E:\Data\Opensteer\system`);
  vi.stubEnv("OPENSTEER_PROCESS_SUPERVISOR_EXECUTABLE", undefined);
  expect(await windowsPlace().directory()).toBe(usual);
  expect(asked()).toHaveLength(3);
});

it("has a Host take the answer from the app that starts it, and ask only when that has none", async () => {
  answers = [new Error("It timed out"), []];
  const app = windowsPlace(supervisor);
  await app.directory();
  // Empty, and never left out: what the person's own environment says there is no answer.
  expect(app.environment!()).toEqual({ OPENSTEER_PROGRAM_DATA: "" });
  await app.directory();
  expect(app.environment!()).toEqual({ OPENSTEER_PROGRAM_DATA: programData });
  expect(asked()).toHaveLength(2);

  const found = win32.join(programData, "Opensteer", "system");
  vi.stubEnv("OPENSTEER_PROCESS_SUPERVISOR_EXECUTABLE", supervisor);
  vi.stubEnv("OPENSTEER_PROGRAM_DATA", programData);
  expect(await windowsPlace().directory()).toBe(found);
  expect(asked()).toHaveLength(2);
  for (const nothing of ["", "Data"]) {
    vi.stubEnv("OPENSTEER_PROGRAM_DATA", nothing);
    expect(await windowsPlace().directory()).toBe(found);
  }
  expect(asked()).toHaveLength(4);
  // The app itself asks Windows, whatever it was started with.
  vi.stubEnv("OPENSTEER_PROGRAM_DATA", String.raw`C:\Nowhere`);
  expect(await windowsPlace(supervisor).directory()).toBe(found);
});

it("asks for both directories at once, and again only when one of them changed", async () => {
  answers = [[{ sddl: administrators }, { sddl: administrators }]];
  const place = windowsPlace(supervisor);
  const controlled = { controlled: true, strangers: false };
  expect(await place.access(parent, folder)).toEqual(controlled);
  expect(await place.access(parent, folder)).toEqual(controlled);
  expect(asked()).toEqual([["folder-access", "parent", "folder"]]);
  // The verdict stands while Windows can't be asked, for as long as nothing changed.
  answers = [new Error("It timed out")];
  expect(await place.access(parent, folder)).toEqual(controlled);
  await expect(place.access(parent, entry("folder", 2n))).rejects.toMatchObject({ passing: true });
  answers = [[{ sddl: administrators }, { sddl: open }]];
  expect(await place.access(parent, entry("folder", 2n))).toEqual({
    controlled: false,
    strangers: false,
  });
  answers = [[{ sddl: open }, { sddl: administrators }]];
  expect(await place.access(entry("parent", 2n), folder)).toEqual({
    controlled: false,
    strangers: false,
  });
  answers = [[{ sddl: administrators }, { sddl: strangers }]];
  expect(await place.access(parent, folder)).toEqual({ controlled: false, strangers: true });
});

it("judges everything in the folder by its own access list, and asks again only after a change", async () => {
  answers = [[{ sddl: administrators }, { sddl: administrators }]];
  const place = windowsPlace(supervisor);
  const [file, other] = [entry("settings.json"), entry("AGENTS.md")];
  expect(await place.controlled!([file, other])).toBe(true);
  expect(await place.controlled!([file, other])).toBe(true);
  expect(asked()).toEqual([["folder-access", "settings.json", "AGENTS.md"]]);
  // Moved here, it kept the list of the folder it was in, or its owner.
  for (const sddl of [open, strangers]) {
    answers = [[{ sddl: administrators }, { sddl }]];
    const moved = entry("AGENTS.md", BigInt(sddl.length));
    expect(await place.controlled!([file, moved])).toBe(false);
  }
  // What Windows doesn't tell is no yes.
  answers = [[{ sddl: administrators }, { error: 31 }]];
  await expect(place.controlled!([file, entry("AGENTS.md", 9n)])).rejects.toMatchObject({
    message: systemFolderProblem.unchecked,
  });
});

it("asks in as many starts as the longest command line of Windows needs", async () => {
  vi.mocked(execFile).mockImplementation(((
    _file: string,
    [, ...paths]: string[],
    _options: object,
    done: (error: Error | null, stdout: string) => void,
  ) =>
    done(
      null,
      JSON.stringify({ programData, folders: paths.map(() => ({ sddl: administrators })) }),
    )) as never);
  const entries = Array.from({ length: 2_000 }, (_, index) =>
    entry(win32.join(programData, "Opensteer", "system", "plugins", "p".repeat(60), `${index}`)),
  );
  expect(await windowsPlace(supervisor).controlled!(entries)).toBe(true);
  const starts = asked().map((args) => args ?? []);
  expect(starts.flatMap(([, ...paths]) => paths)).toEqual(entries.map(({ path }) => path));
  for (const args of starts)
    expect([supervisor, ...args].map((arg) => `"${arg}" `).join("").length).toBeLessThan(32_767);
});

it.each([
  ["it can't be asked", new Error("It timed out"), "unchecked"],
  ["it says something else", "{}", "unchecked"],
  ["Windows tells it nothing", [{ sddl: administrators }, { error: 31 }], "unchecked"],
  ["it answers for one alone", [{ sddl: administrators }], "unchecked"],
  ["the folder is gone by then", [{ sddl: administrators }, { error: 2 }], "changing"],
  ["this user may not read who", [{ sddl: administrators }, { error: 5 }], "unreadable"],
] as const)("says nothing of who controls the folder when %s", async (_, answer, problem) => {
  answers = [answer];
  const said = await windowsPlace(supervisor)
    .access(parent, folder)
    .catch((error: unknown) => error);
  expect(said).toBeInstanceOf(SystemFolderStop);
  expect(said).toMatchObject({
    message: systemFolderProblem[problem],
    // Only what somebody has to put right is worth a word to the administrator at once.
    passing: problem !== "unreadable",
  });
});
