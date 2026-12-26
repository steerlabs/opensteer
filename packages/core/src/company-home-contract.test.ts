import { describe, expect, it } from "vitest";
import {
  companySecretNames,
  parseCompanyFolder,
  parseCompanyRules,
  type CompanyFolderParse,
  type CompanyParse,
  type CompanyRules,
} from "./company-rules.js";
import shared from "./fixtures/company-home-contract.json" with { type: "json" };

/*
 * The cases a company server and a Home both run: the server's composer must never send what a Home
 * refuses. They are changed here first. A company server holds a copy, byte for byte, and its own
 * checks compare the two. `tests/company-folder-contract.test.ts` runs the folder's cases from a disk.
 */
type Text =
  | string
  /** In what repeats, # is 1 the first time, 2 the second and so on. */
  | {
      readonly start?: string;
      readonly repeat: string;
      readonly times: number;
      readonly end?: string;
    }
  /** A file for each number up to `times`, which stands where the path has its #. */
  | { readonly each: string; readonly times: number };
interface Case {
  readonly name: string;
  readonly home: "accept" | "refuse" | "either";
  readonly source?: "folder";
  readonly files: Readonly<Record<string, Text>>;
  readonly means?: Readonly<Record<string, unknown>>;
}
const cases = shared.cases as unknown as readonly Case[];

/** What the shared cases say of a set of rules, so that what they name can be compared. */
function meaning(rules: CompanyRules, given?: ReadonlyMap<string, string>) {
  return {
    instructions: rules.instructions !== null,
    skills: [...rules.skills.keys()],
    accounts: Object.fromEntries(
      [...rules.accounts].map(([key, { models, default: first }]) => [
        key,
        { models: models && Object.keys(models).sort(), default: first },
      ]),
    ),
    plugins: Object.fromEntries(
      [...rules.plugins].map(([key, { from, required }]) => [key, { kind: from.kind, required }]),
    ),
    access: rules.limits.access,
    companyOnly: rules.limits.companyOnly,
    later: rules.later,
    offlineHours: rules.offlineHours,
    secrets: [...companySecretNames(rules)].sort(),
    given: given && Object.fromEntries(given),
  };
}

describe("the cases shared with the company server", () => {
  it.each(cases.map((entry) => [entry.name, entry] as const))("%s", (_name, entry) => {
    const all = Object.entries(entry.files).flatMap(([path, value]): [string, string][] => {
      if (typeof value === "string") return [[path, value]];
      const numbers = Array.from({ length: value.times }, (_, index) => String(index + 1));
      if ("repeat" in value) {
        const middle = value.repeat.includes("#")
          ? numbers.map((number) => value.repeat.replaceAll("#", number)).join("")
          : value.repeat.repeat(value.times);
        return [[path, (value.start ?? "") + middle + (value.end ?? "")]];
      }
      return numbers.map((number) => [path.replace("#", number), value.each]);
    });
    const isSecret = ([path]: readonly [string, string]) => path.startsWith("secrets/");
    const bundle = {
      revision: "r1",
      files: Object.fromEntries(
        entry.source === "folder" ? all.filter((file) => !isSecret(file)) : all,
      ),
    };
    const parsed: CompanyFolderParse | CompanyParse =
      entry.source === "folder"
        ? parseCompanyFolder({
            ...bundle,
            secrets: Object.fromEntries(
              all.filter(isSecret).map(([path, value]) => [path.slice("secrets/".length), value]),
            ),
          })
        : parseCompanyRules(bundle);
    if (entry.home === "refuse")
      expect(parsed).toEqual({ ok: false, problem: expect.stringMatching(/^\S.*\.$/su) });
    if (entry.home === "accept") expect(parsed).toMatchObject({ ok: true });
    if (!parsed.ok || !entry.means) return;
    if ("lock" in parsed) expect(parsed).toMatchObject(entry.means);
    else
      expect(
        meaning(
          parsed.rules,
          "secrets" in parsed ? (parsed.secrets as ReadonlyMap<string, string>) : undefined,
        ),
      ).toMatchObject(entry.means);
  });
});
