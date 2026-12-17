import type { MachineSummary } from "@opensteer/protocol";
import { describe, expect, it } from "vitest";
import { listedPhone, phoneKept } from "./phone-kept.js";

const listed = (roles: readonly string[] | undefined) =>
  ({
    drivers: roles?.map((role) => ({ role, runnerId: "rnr_x", attached: false })),
  }) as unknown as Pick<MachineSummary, "drivers">;

describe("whether a Home keeps this phone when its app signs out", () => {
  it("keeps it with screen control set up there, attached right now or not", () => {
    expect(phoneKept({ unified: true, listed: listed(["self", "screen"]) })).toEqual({
      keepsPhone: true,
      screen: true,
    });
  });

  it("removes it without screen control, or from a Home that doesn't keep phones for it", () => {
    expect(phoneKept({ unified: true, listed: listed(["self"]) })).toEqual({
      keepsPhone: false,
      screen: false,
    });
    expect(phoneKept({ unified: false, listed: listed(["self", "screen"]) })).toEqual({
      keepsPhone: false,
      screen: false,
    });
  });

  it("never removes one it doesn't list yet, and says nothing about it", () => {
    expect(phoneKept({ unified: true, listed: undefined })).toEqual({ keepsPhone: true });
  });

  it("decides nothing for a Home not read: neither kept nor removed, and not said", () => {
    expect(phoneKept(null)).toEqual({});
  });

  it("keeps one listed without its drivers, claiming nothing about its screen control", () => {
    expect(phoneKept({ unified: true, listed: listed(undefined) })).toEqual({ keepsPhone: true });
    // A Home that doesn't keep phones for their screen control removes it all the same.
    expect(phoneKept({ unified: false, listed: listed(undefined) })).toEqual({
      keepsPhone: false,
      screen: false,
    });
  });

  it("finds this phone by the runner it enrolled as", () => {
    const machines = [
      { id: "rnr_other", selfRunnerId: null },
      { id: "dev_phone", selfRunnerId: "rnr_phone" },
    ] as unknown as readonly MachineSummary[];
    expect(listedPhone(machines, "rnr_phone")).toBe(machines[1]);
    expect(listedPhone(machines, "rnr_other")).toBe(machines[0]);
    expect(listedPhone(machines, null)).toBeUndefined();
  });
});
