import { MockHostClient } from "@opensteer/client/mock";
import { afterEach, expect, it, vi } from "vitest";
import { tabLinkTarget } from "./tab-link-target.js";

const clients: MockHostClient[] = [];
afterEach(() => {
  for (const client of clients.splice(0)) client.dispose();
});
const here = { runnerId: null, local: false };
const url = "https://example.com/";

async function host() {
  const client = new MockHostClient({ latencyMs: 0 });
  clients.push(client);
  await client.load();
  const profile = (name: string) =>
    client.getSnapshot().browserProfiles.find((each) => each.name === name)!;
  return { client, profile };
}

it("keeps a link in its tab's own profile or Guest, whatever the person browses with", async () => {
  const { client, profile } = await host();
  client.browserPreferences.pickBrowser({ kind: "profile", profileId: profile("Work").id });
  const design = profile("Design");
  const computerId = client.getSnapshot().machines[0]!.id;
  expect(tabLinkTarget(client, here, { profileId: design.id, computerId }, url)).toEqual({
    kind: "page",
    profileId: design.id,
    url,
  });
  expect(tabLinkTarget(client, here, { profileId: undefined, computerId }, url)).toEqual({
    computerId,
    guest: true,
    kind: "page",
    url,
  });
});

it("opens a link in an AI engine's sign-in tab as a new tab would open", async () => {
  const { client, profile } = await host();
  const design = profile("Design");
  const work = profile("Work");
  client.browserPreferences.pickBrowser({ kind: "profile", profileId: work.id });
  const snapshot = client.getSnapshot();
  vi.spyOn(client, "getSnapshot").mockReturnValue({
    ...snapshot,
    browserProfiles: snapshot.browserProfiles.filter(({ id }) => id !== design.id),
    engineSignInProfiles: [design],
  });
  const tab = { profileId: design.id, computerId: snapshot.machines[0]!.id };
  expect(tabLinkTarget(client, here, tab, url)).toEqual({
    kind: "page",
    profileId: work.id,
    url,
  });
});
