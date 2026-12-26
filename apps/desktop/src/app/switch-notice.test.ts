import { mockMainComputerStatus } from "@opensteer/client/mock";
import { describe, expect, it, vi } from "vitest";
import { SwitchNotice } from "./switch-notice.js";

const home = "dep_00000000-0000-4000-8000-000000000001";

function notice(is: { looking?: boolean; off?: boolean } = {}) {
  const show = vi.fn<(title: string) => void>();
  return {
    show,
    says: new SwitchNotice({
      enabled: () => !is.off,
      looking: () => is.looking === true,
      show,
    }),
  };
}
const stayed = {
  ...mockMainComputerStatus("ok"),
  stayed: { reason: "disk-full" as const, at: "2026-12-26T01:00:00.000Z" },
};

describe("the one notification about a switch", () => {
  it("says where the agents run now", () => {
    const { says, show } = notice();
    says.done(home, "Mac mini");
    says.done(home, "this computer");
    says.done(home, null);
    expect(show.mock.calls.flat()).toEqual([
      "Your agents run on Mac mini now.",
      "Your agents run on this computer now.",
      "Your agents run on another computer now.",
    ]);
  });

  it("says once that it stayed, and nothing of one that was stopped or is long over", () => {
    const { says, show } = notice();
    // It ended before this app was opened.
    says.observe(home, stayed, "MacBook Pro");
    says.observe(home, mockMainComputerStatus("moving-copying"), "MacBook Pro");
    says.observe(home, mockMainComputerStatus("ok"), "MacBook Pro");
    expect(show).not.toHaveBeenCalled();
    says.observe(home, mockMainComputerStatus("moving-copying"), "MacBook Pro");
    // Not read this time: nothing is known, so nothing is over.
    says.observe(home, null, "MacBook Pro");
    says.observe(home, stayed, "MacBook Pro");
    says.observe(home, stayed, "MacBook Pro");
    expect(show.mock.calls).toEqual([["Couldn’t switch. Free up space on MacBook Pro."]]);
  });

  it("says nothing to someone who is looking at Opensteer or turned notifications off", () => {
    for (const is of [{ looking: true }, { off: true }]) {
      const { says, show } = notice(is);
      says.done(home, "Mac mini");
      says.observe(home, mockMainComputerStatus("moving"), "MacBook Pro");
      says.observe(home, stayed, "MacBook Pro");
      expect(show).not.toHaveBeenCalled();
    }
  });
});
