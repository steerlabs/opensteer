import type { MachineSummary } from "@opensteer/protocol";
import { describe, expect, it } from "vitest";
import { listedPhone, phoneKeepsScreen } from "./phone-kept.js";

const machines = (roles?: readonly string[], screenAttached = true) =>
  [
    { id: "rnr_other", selfRunnerId: null },
    {
      id: "dev_phone",
      selfRunnerId: "rnr_phone",
      drivers: roles?.map((role) => ({
        role,
        runnerId: role === "self" ? "rnr_phone" : "rnr_mac",
        attached: role === "self" || screenAttached,
      })),
    },
  ] as unknown as readonly MachineSummary[];

describe("whether a Home keeps this phone when its app signs out", () => {
  it("keeps it only with an attached screen driver", () => {
    expect(phoneKeepsScreen(machines(["self", "screen"]), "rnr_phone")).toBe(true);
    expect(phoneKeepsScreen(machines(["self", "screen"], false), "rnr_phone")).toBe(false);
    expect(phoneKeepsScreen(machines(["self"]), "rnr_phone")).toBe(false);
  });

  it("says nothing of a phone the Home's list doesn't say, or a Home not read", () => {
    expect(phoneKeepsScreen(machines(), "rnr_phone")).toBeUndefined();
    expect(phoneKeepsScreen(machines(["screen"]), "rnr_unknown")).toBeUndefined();
    expect(phoneKeepsScreen(machines(["screen"]), null)).toBeUndefined();
    expect(phoneKeepsScreen(undefined, "rnr_phone")).toBeUndefined();
  });

  it("finds this phone by the runner it enrolled as", () => {
    const listed = machines(["self"]);
    expect(listedPhone(listed, "rnr_phone")).toBe(listed[1]);
    expect(listedPhone(listed, "rnr_other")).toBe(listed[0]);
    expect(listedPhone(listed, null)).toBeUndefined();
  });
});
