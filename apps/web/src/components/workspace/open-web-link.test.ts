// @vitest-environment happy-dom
import { MockHostClient } from "@opensteer/client/mock";
import { machineSelfRunnerId } from "@opensteer/client/host";
import { afterEach, expect, it, vi } from "vitest";
import type { WorkspaceNavigation } from "./navigation.js";
import { openWorkspaceWebLink } from "./start-page.js";

const clients: MockHostClient[] = [];
afterEach(() => {
  for (const client of clients.splice(0)) client.dispose();
  vi.unstubAllGlobals();
});
const preview = "http://localhost:5173/tiger";

/** Studio Mac, with its own browser and Design on it, reading a conversation on the Mac mini. */
async function secondMac() {
  vi.stubGlobal("opensteerDesktop", { browserPresentation: { onEvent: () => () => undefined } });
  const client = new MockHostClient({ latencyMs: 0 });
  clients.push(client);
  await client.load();
  const snapshot = client.getSnapshot();
  const runner = (name: string) =>
    machineSelfRunnerId(snapshot.machines.find((machine) => machine.name === name)!)!;
  const main = runner("Mac mini");
  const environmentIds = new Set(
    snapshot.environments.filter(({ runnerId }) => runnerId === main).map(({ id }) => id),
  );
  const thread = snapshot.threads.find(({ environmentId }) => environmentIds.has(environmentId!))!;
  const show = Object.assign(vi.fn(), { launcher: vi.fn(), standing: () => true });
  const showLauncher = vi.fn();
  const nav = {
    beginPlaceOperation: () => show,
    showLauncher,
  } as unknown as WorkspaceNavigation;
  const open = vi.spyOn(client, "openTab");
  return {
    client,
    main,
    nav,
    open,
    show,
    showLauncher,
    snapshot,
    studio: runner("Studio Mac"),
    thread,
  };
}

it("opens a private address on the conversation's computer, though this Mac has a profile", async () => {
  const { client, main, nav, open, snapshot, studio, thread } = await secondMac();
  const design = snapshot.browserProfiles.find(({ name }) => name === "Design")!;
  expect(design.homeRunnerId).toBe(studio);
  client.browserPreferences.pickBrowser({ kind: "profile", profileId: design.id });
  openWorkspaceWebLink(client, nav, preview, studio, thread.id);
  expect(open).toHaveBeenCalledOnce();
  const target = open.mock.calls[0]![0];
  expect(target).toMatchObject({ kind: "page", url: preview });
  const profileId = "profileId" in target ? target.profileId : null;
  expect(snapshot.browserProfiles.find(({ id }) => id === profileId)?.homeRunnerId).toBe(main);
  // Where the link went is not a choice the person made.
  expect(client.browserPreferences.browserChoice).toEqual({
    kind: "profile",
    profileId: design.id,
  });
});

it("never tries a private address here when the conversation's computer is away or refuses", async () => {
  const { client, main, nav, open, show, showLauncher, snapshot, studio, thread } =
    await secondMac();
  open.mockRejectedValueOnce(Object.assign(new Error("No"), { code: "conflict", status: 409 }));
  openWorkspaceWebLink(client, nav, preview, studio, thread.id);
  await vi.waitFor(() => expect(show.launcher).toHaveBeenCalled());
  expect(show.launcher).toHaveBeenCalledExactlyOnceWith({ address: preview, open: false });

  vi.spyOn(client, "getSnapshot").mockReturnValue({
    ...snapshot,
    browserPlacements: snapshot.browserPlacements.map((placement) =>
      placement.runnerId === main ? { ...placement, available: false } : placement,
    ),
    machines: snapshot.machines.map((machine) =>
      machineSelfRunnerId(machine) === main ? { ...machine, status: "offline" as const } : machine,
    ),
  });
  openWorkspaceWebLink(client, nav, preview, studio, thread.id);
  expect(open).toHaveBeenCalledOnce();
  expect(showLauncher).toHaveBeenCalledExactlyOnceWith({ address: preview, open: false });
});

it("opens a task's development link privately without navigating a browser or changing its profile", async () => {
  const { client, nav, studio, thread, open } = await secondMac();
  const showPreview = vi.fn();
  // A Home that doesn't offer it opens the address on the conversation's computer, as ever.
  openWorkspaceWebLink(client, nav, preview, studio, thread.id, showPreview);
  expect(showPreview).not.toHaveBeenCalled();
  expect(open).toHaveBeenCalledOnce();
  open.mockClear();
  const snapshot = client.getSnapshot();
  vi.spyOn(client, "getSnapshot").mockReturnValue({ ...snapshot, taskPreviewAvailable: true });
  openWorkspaceWebLink(client, nav, preview, studio, thread.id, showPreview);
  expect(showPreview).toHaveBeenCalledWith({
    threadId: thread.id,
    port: 5173,
    path: "/tiger",
    hash: "",
  });
  expect(open).not.toHaveBeenCalled();
  openWorkspaceWebLink(client, nav, preview, studio, null, showPreview);
  expect(showPreview).toHaveBeenCalledTimes(1);
});
