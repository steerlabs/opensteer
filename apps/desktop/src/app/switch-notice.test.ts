import { mockMainComputerStatus } from "@opensteer/client/mock";
import { describe, expect, it, vi } from "vitest";
import type { DeploymentAccessSnapshot } from "@opensteer/protocol/desktop";
import type { HomeRead } from "./desktop-activity.js";
import { followSwitchAway, SwitchNotice } from "./switch-notice.js";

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

  it("announces the same handoff once however many paths saw the old Host leave", () => {
    const { says, show } = notice();
    says.done(home, "Mac mini", "hin_first");
    says.done(home, null, "hin_first");
    says.done(home, "this computer");
    says.done(home, "Mac mini", "hin_next");
    expect(show.mock.calls.flat()).toEqual([
      "Your agents run on Mac mini now.",
      "Your agents run on this computer now.",
      "Your agents run on Mac mini now.",
    ]);
  });

  it("remembers a new failure even if the whole switch fit between two reads", () => {
    const { says, show } = notice();
    says.observe(home, mockMainComputerStatus("ok"), "Mac");
    says.observe(home, stayed, "Mac");
    says.observe(home, stayed, "Mac");
    const later = { ...stayed, stayed: { ...stayed.stayed, at: "2026-12-26T01:01:00.000Z" } };
    says.observe(home, later, "Mac");
    expect(show).toHaveBeenCalledTimes(2);
  });

  it("says once how to switch again after the other computer signs out", () => {
    const { says, show } = notice();
    const gone = {
      ...stayed,
      stayed: { reason: "write-failed", at: stayed.stayed.at, targetGone: true },
    } as const;
    says.observe(home, mockMainComputerStatus("moving"), "MacBook Pro");
    says.observe(home, gone, "MacBook Pro");
    says.observe(home, gone, "MacBook Pro");
    expect(show).toHaveBeenCalledExactlyOnceWith(
      "Couldn’t switch. The other computer was signed out or removed. Everything is still on MacBook Pro. Sign in there and switch again.",
    );
  });

  it("forgets the previous reading when the Home disappears or changes", () => {
    const { says, show } = notice();
    says.observe(home, mockMainComputerStatus("moving"), "Mac");
    says.observe(null, null, "Mac");
    says.observe(home, stayed, "Mac");
    says.observe(home, mockMainComputerStatus("moving"), "Mac");
    says.observe("another-home", stayed, "Mac");
    expect(show).not.toHaveBeenCalled();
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

it("drops the outgoing switch on sign-out or a different Home, even if an old read arrives", () => {
  const owner = {
    account: { status: "signed-in" },
    mainComputer: { here: "main" },
    deployments: [{ id: home, onThisComputer: true }],
  } as DeploymentAccessSnapshot;
  const read = { deploymentId: home, mainComputer: mockMainComputerStatus("moving") } as HomeRead;
  const report = vi.fn();
  const observe = followSwitchAway(report);
  for (const next of [
    { ...owner, account: { status: "signed-out" } },
    { ...owner, mainComputer: { here: "other-account" } },
    { ...owner, deployments: [{ id: "another", onThisComputer: true }] },
  ]) {
    observe(owner, read);
    observe(owner);
    expect(report).toHaveBeenLastCalledWith(read);
    observe(next as DeploymentAccessSnapshot);
    expect(report).toHaveBeenLastCalledWith(null);
    observe(next as DeploymentAccessSnapshot, read);
    expect(report).toHaveBeenLastCalledWith(null);
  }
});
