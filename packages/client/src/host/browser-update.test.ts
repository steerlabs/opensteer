import { expect, it, vi } from "vitest";
import { controlledClientSession } from "../test-support/client-connection.js";
import { updateAfterCopyRefusal } from "./browser-update.js";
import type { HostClient } from "./client.js";

const offer = "c".repeat(32);
const target = { id: "to", name: "New" };
function fixture(steps: string[]) {
  const session = controlledClientSession();
  const profiles = [target, { id: "from", name: "First" }];
  const places = profiles.map(({ id }) => ({ profileId: id, browserId: "browser-" + id }));
  const rpc = vi.fn(async ({ browserId, update }: { browserId: string; update: string }) => {
    const result = steps.shift();
    if (result === "lost") throw Error("never show this");
    return { ok: true, data: { waiting: "update", update: result, browserId, request: update } };
  });
  const client = {
    ...session,
    rpc: { "browser.hosted.open": rpc },
    dispatch: vi.fn(),
    getSnapshot: () => ({
      browserProfiles: profiles,
      browserPlacements: [{ hosted: places[0], hostedOthers: places.slice(1) }],
    }),
  } as unknown as HostClient;
  const ask = (reason = "cloud-browser-outdated-source") =>
    updateAfterCopyRefusal(client, "from", target, reason, new AbortController().signal);
  return { ask, places, session, rpc, client };
}
it("offers only the refused profile and follows its one confirmation without repeating Copy", async () => {
  const { ask, rpc, client } = fixture([offer, "pending", "opened"]);
  const result = await ask();
  expect(result?.name).toBe("First");
  expect(rpc).toHaveBeenCalledTimes(1);
  const one = result!.reopen(),
    two = result!.reopen();
  expect(await one).toBe("opened");
  expect(await two).toBe("opened");
  expect(rpc.mock.calls.map(([input]) => [input.browserId, input.update])).toEqual([
    ["browser-from", "check"],
    ["browser-from", offer],
    ["browser-from", "follow"],
  ]);
  expect(client.dispatch).not.toHaveBeenCalled();
});
it("names a newly created destination and refuses a busy host", async () => {
  const { ask, rpc } = fixture([offer, "busy"]);
  const result = await ask("cloud-browser-outdated-target");
  expect(result?.name).toBe("New");
  expect(await result?.reopen()).toBe("busy");
  expect(rpc).toHaveBeenCalledTimes(2);
});
it("does not guess between two profiles or act on another refusal", async () => {
  const { ask, rpc } = fixture([offer]);
  for (const reason of [
    "cloud-browser-outdated",
    "runtime-outdated",
    "outcome-unknown",
    "conflict",
  ])
    expect(await ask(reason)).toBeUndefined();
  expect(rpc).not.toHaveBeenCalled();
});
it("does not offer an update without a current approval", async () => {
  for (const answer of ["none", "lost", "busy", "opened", "pending", "bad"])
    expect(await fixture([answer]).ask()).toBeUndefined();
});
it("a changed login or a replaced profile cancels the confirmation", async () => {
  for (const replace of [true, false]) {
    const { ask, rpc, places, session } = fixture([offer]);
    const result = await ask();
    if (replace) places[1]!.browserId = "changed";
    else session.change({ scope: null });
    expect(await result!.reopen()).toBe("none");
    expect(rpc).toHaveBeenCalledTimes(1);
  }
});
it("a lost answer never sends confirmation twice", async () => {
  const { ask, rpc } = fixture([offer, "lost"]);
  const result = await ask();
  expect(await result!.reopen()).toBe("unknown");
  expect(await result!.reopen()).toBe("unknown");
  expect(rpc).toHaveBeenCalledTimes(2);
});
