import { MockHostClient, mockIphoneRunnerId } from "@opensteer/client/mock";
import { afterEach, expect, it, vi } from "vitest";
import { newTabChoice, opensHere, pageTargetFrom, tabLinkTarget } from "./browser-here.js";

const clients: MockHostClient[] = [];
afterEach(() => {
  for (const client of clients.splice(0)) client.dispose();
});
const url = "https://example.com/";
/** The phone with its own browser running, and the same phone only looking on. */
const browsing = { runnerId: mockIphoneRunnerId, local: true };
const watching = { runnerId: null, local: false };

async function host(change: { readonly ownProfile?: boolean } = {}) {
  const client = new MockHostClient({ latencyMs: 0 });
  clients.push(client);
  await client.load();
  const snapshot = client.getSnapshot();
  const shown = {
    ...snapshot,
    browserProfiles: snapshot.browserProfiles.filter(
      ({ homeRunnerId }) => change.ownProfile !== false || homeRunnerId !== mockIphoneRunnerId,
    ),
  };
  vi.spyOn(client, "getSnapshot").mockImplementation(() => shown);
  const profile = (name: string) => snapshot.browserProfiles.find((each) => each.name === name)!;
  return { client, profile, shown };
}

it("gives a new tab this phone's own profile, then its Guest, and the main computer's without a browser here", async () => {
  const own = await host();
  const mine = newTabChoice(own.client, browsing)!;
  expect(mine.identity).toEqual({ kind: "profile", profileId: own.profile("Shopping").id });
  // Unprovisioned on-device -> selected online, but opens via Host rather than synchronously here.
  expect(opensHere(mine, browsing, own.shown.browserProfiles)).toBe(false);
  // Once provisioned in the phone's local runtime -> opens synchronously here.
  expect(
    opensHere(
      mine,
      { ...browsing, localProfileIds: new Set([own.profile("Shopping").id]) },
      own.shown.browserProfiles,
    ),
  ).toBe(true);

  const bare = await host({ ownProfile: false });
  const guest = newTabChoice(bare.client, browsing)!;
  expect(guest.identity).toEqual({ kind: "guest" });
  expect(opensHere(guest, browsing, bare.shown.browserProfiles)).toBe(true);
  // Named by its Runner, so it opens before the Host has ever listed this phone.
  expect(pageTargetFrom(guest, url, browsing, [])).toEqual({
    computerId: mockIphoneRunnerId,
    guest: true,
    kind: "page",
    url,
  });

  const away = newTabChoice(bare.client, watching)!;
  expect(opensHere(away, watching, bare.shown.browserProfiles)).toBe(false);
  expect(away.identity.kind).toBe("profile");
});

it("never opens here what the person browses with on another computer", async () => {
  const { client, profile, shown } = await host();
  client.browserPreferences.pickBrowser({ kind: "profile", profileId: profile("Work").id });
  const choice = newTabChoice(client, browsing)!;
  expect(choice.identity).toEqual({ kind: "profile", profileId: profile("Work").id });
  expect(opensHere(choice, browsing, shown.browserProfiles)).toBe(false);
});

it("keeps a link in its tab's browser, except from a tab an AI engine signed in with", async () => {
  const { client, profile, shown } = await host();
  const work = profile("Work");
  const computerId = shown.machines[0]!.id;
  const tab = { computerId, profileId: work.id };
  expect(tabLinkTarget(client, browsing, tab, url)).toEqual({
    kind: "page",
    profileId: work.id,
    url,
  });
  expect(tabLinkTarget(client, browsing, { computerId, profileId: undefined }, url)).toEqual({
    computerId,
    guest: true,
    kind: "page",
    url,
  });
  vi.spyOn(client, "getSnapshot").mockReturnValue({
    ...shown,
    browserProfiles: shown.browserProfiles.filter(({ id }) => id !== work.id),
    engineSignInProfiles: [work],
  });
  expect(tabLinkTarget(client, browsing, tab, url)).toEqual({
    kind: "page",
    profileId: profile("Shopping").id,
    url,
  });
});
