import { expect, it } from "vitest";
import shared from "../packages/core/src/fixtures/company-home-contract.json" with { type: "json" };
import { copiedCompanyServer } from "../apps/host/src/company/company-server.test-support.js";
import {
  companyKeyHash,
  CompanyWire,
  makeCompanyKey,
  type CompanyCheckIn,
} from "../apps/host/src/company/company-wire.js";

/**
 * The shared cases of a computer's keys: what the server answers to one and another through moves,
 * lost answers, copies and restores. The server runs them against itself. Here they hold the small
 * copy every test of a Home talks to, through the wire a Home really uses.
 */
type Key = "first" | "second" | "third";
type Step =
  | { readonly key: Key | null; readonly newKey?: Key; readonly answer: 200 | "ended" | "unknown" }
  | { readonly leave: Key }
  | { readonly end: true }
  | { readonly restore: true };
const stories = shared.keys as unknown as readonly {
  readonly name: string;
  readonly steps: readonly Step[];
}[];
const ann = "ann@acme.example";
const said: CompanyCheckIn = {
  instance: "hst_1",
  rules: null,
  secrets: null,
  problems: [],
  computer: { name: "Ann's Mac", platform: "macos", version: "1.0.0" },
};

it.each(stories.map((story) => [story.name, story] as const))("%s", async (_name, { steps }) => {
  const company = await copiedCompanyServer();
  const wire = new CompanyWire();
  const keys = { first: makeCompanyKey(), second: makeCompanyKey(), third: makeCompanyKey() };
  try {
    await company.rules({ name: "Acme" });
    company.joined(ann, companyKeyHash(keys.first));
    for (const [index, step] of steps.entries()) {
      const at = `step ${index + 1}: ${JSON.stringify(step)}`;
      if ("leave" in step)
        expect(await wire.giveBack(company.url, keys[step.leave]), at).toBe(true);
      else if ("end" in step) await company.end(ann);
      else if ("restore" in step) await (await company.backup())();
      else if (step.key === null) expect(await wire.greets(company.url), at).toBe("yes");
      else {
        const { newKey } = step;
        const answer = await wire.checkIn(company.url, keys[step.key], {
          ...said,
          ...(newKey ? { newKey: companyKeyHash(keys[newKey]) } : {}),
        });
        expect(answer, at).toMatchObject(
          step.answer === 200
            ? { kind: "news", news: { person: { name: "Ann Arbor", email: ann } } }
            : { kind: step.answer },
        );
      }
    }
  } finally {
    wire.close();
    await company.close();
  }
});
