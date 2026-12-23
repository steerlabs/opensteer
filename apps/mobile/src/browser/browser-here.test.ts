import { MockHostClient, mockIphoneRunnerId } from "@opensteer/client/mock";
import { afterEach, expect, it, vi } from "vitest";
import { pageTargetFrom, tabLinkTarget } from "./browser-here.js";

const clients: MockHostClient[] = [];
afterEach(() => {
  for (const client of clients.splice(0)) client.dispose();
});
const url = "https://example.com/";
/** The phone with its own browser running. */
const browsing = { runnerId: mockIphoneRunnerId, local: true };

async function host() {
  const client = new MockHostClient({ latencyMs: 0 });
  clients.push(client);
  await client.load();
  const shown = client.getSnapshot();
  const profile = (name: string) => shown.browserProfiles.find((each) => each.name === name)!;
  return { client, profile, shown };
}

it("names this phone's own Guest by its Runner, so it opens before a Home has listed the phone", () => {
  const guest = {
    identity: { kind: "guest" as const },
    placement: { kind: "runner" as const, runnerId: mockIphoneRunnerId },
  };
  expect(pageTargetFrom(guest, url, browsing, [])).toEqual({
    computerId: mockIphoneRunnerId,
    guest: true,
    kind: "page",
    url,
  });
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
