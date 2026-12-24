import type { HostClient } from "@opensteer/client/host";
import type { TabId } from "@opensteer/core";
import { expect, it } from "vitest";
import { openerOf, rememberOpener } from "./popup-openers.js";

const [a, b, c] = ["surface_a", "surface_b", "surface_c"] as TabId[] as [TabId, TabId, TabId];
const home = (...open: TabId[]) =>
  ({
    getSnapshot: () => ({ tabs: new Map(open.map((tabId) => [tabId, { tabId }])) }),
  }) as unknown as HostClient;

it("finds the open page a tab came from, past the closed ones between", () => {
  const client = home(a, c);
  rememberOpener(client, b, a);
  rememberOpener(client, c, b);
  expect(openerOf(client, c)).toBe(a);
});

it("ends where closed tabs were each opened from the other", () => {
  const client = home(c);
  rememberOpener(client, a, b);
  rememberOpener(client, b, a);
  rememberOpener(client, c, a);
  expect(openerOf(client, c)).toBeNull();
});
