import { describe, expect, it } from "vitest";
import { cantOpenText, leavingText } from "./cant-open-copy.js";
import type { CantOpenReason, Opensteer } from "./destination.js";

const reasons = [
  "asleep",
  "paused",
  "unreachable",
  "not-responding",
  "cloud-stopped",
] as const satisfies readonly CantOpenReason[];
const kinds = ["cloud", "computer", "server"] as const satisfies readonly Opensteer["kind"][];
const name = { start: "Studio", within: "Studio" };
const every = reasons.flatMap((reason) =>
  kinds.map((kind) => ({ kind, reason, text: cantOpenText(reason, kind, { name }) })),
);

describe("the words for why the account's Opensteer can't open", () => {
  it("never calls a Cloud Computer or a server asleep", () => {
    for (const { kind, reason, text } of every.filter(({ kind }) => kind !== "computer"))
      expect(JSON.stringify(text), `${reason} on ${kind}`).not.toMatch(/asleep|wake/iu);
  });

  it("says each reason in its own words, by what it runs on", () => {
    const title = (reason: CantOpenReason, kind: Opensteer["kind"]) =>
      cantOpenText(reason, kind, { name }).title;
    expect(title("asleep", "computer")).toBe("Studio is asleep");
    expect(title("paused", "computer")).toBe("Opensteer is paused on Studio");
    expect(title("unreachable", "computer")).toBe("Studio can’t be reached");
    expect(title("unreachable", "server")).toBe("Can’t reach Studio");
    expect(title("not-responding", "cloud")).toBe("Your Cloud Computer isn’t responding");
    expect(title("cloud-stopped", "cloud")).toBe("Your Cloud Computer is stopped");
    // What it runs on wins over a reason that doesn't fit it.
    expect(title("asleep", "cloud")).toBe("Your Cloud Computer isn’t responding");
    expect(title("asleep", "server")).toBe("Can’t reach Studio");
  });

  it("names the computer as the app gives it, at a sentence's start and inside one", () => {
    const named = { start: "Your computer", within: "your computer" };
    expect(cantOpenText("asleep", "computer", { name: named })).toMatchObject({
      title: "Your computer is asleep",
      waiting: "Sends when your computer wakes",
    });
  });

  it("says a stopped Cloud Computer's own reason when it has one", () => {
    const stopped = (cloudReason?: string | null) =>
      cantOpenText("cloud-stopped", "cloud", { cloudReason, name }).detail;
    expect(stopped("The last payment didn’t go through.")).toBe(
      "The last payment didn’t go through.",
    );
    for (const missing of [undefined, null, ""])
      expect(stopped(missing)).toBe(
        "Its page in your account says why, and how to start it again.",
      );
  });

  it("says what remains unchecked when a Cloud Computer isn't responding", () => {
    for (const reason of ["asleep", "unreachable", "not-responding"] as const)
      expect(cantOpenText(reason, "cloud", { name }).help.tips).toEqual([
        "We haven’t checked your latest files yet.",
        "If this keeps happening, contact support from opensteer.com/help.",
      ]);
  });

  it("offers only support during a stop, update or switch", () => {
    const stopped = cantOpenText("cloud-stopped", "cloud", { name });
    for (const text of [stopped, leavingText.updating, leavingText.switching])
      expect(text.help.tips).toEqual([
        "If this keeps happening, contact support from opensteer.com/help.",
      ]);
  });

  it("joins no address into a sentence, and says none of the words kept off screens", () => {
    for (const { kind, reason, text } of every) {
      const words = JSON.stringify(text);
      expect(words, `${reason} on ${kind}`).not.toMatch(/@/u);
      expect(words, `${reason} on ${kind}`).not.toMatch(
        /\bhosts?\b|\bhomes?\b|main computer|deployment/iu,
      );
    }
  });
});
