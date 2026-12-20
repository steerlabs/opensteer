import { BrowserEditingStore, type BrowserCommand } from "@opensteer/client/host";
import { BrowserSurfaceIdSchema } from "@opensteer/protocol";
import { describe, expect, it, vi } from "vitest";
import { authenticateAsync } from "expo-local-authentication";
import { createPageAutofill } from "./page-autofill.js";

vi.mock("expo-local-authentication", () => ({ authenticateAsync: vi.fn() }));

const surfaceId = BrowserSurfaceIdSchema.parse("page-1");
const consumerToken = "00000000-0000-4000-8000-000000000001";
const offerId = "00000000-0000-4000-8000-0000000000a1";
const confirmed = "00000000-0000-4000-8000-0000000000b1";
const unconfirmed = "00000000-0000-4000-8000-0000000000b2";

function setup() {
  const sent: BrowserCommand[] = [];
  const store = new BrowserEditingStore((_session, _surface, command) => sent.push(command));
  const editing = store.target("session-1", surfaceId);
  const events = {
    chosen: vi.fn(),
    filled: vi.fn(),
    unfilled: vi.fn(),
  };
  const autofill = createPageAutofill({
    editing,
    onChosen: events.chosen,
    onFilled: events.filled,
    onUnfilled: events.unfilled,
  });
  const offer = () =>
    store.receive("session-1", {
      type: "browser.autofill.offer",
      surfaceId,
      consumerToken,
      offerId,
      role: "password",
      geometryRevision: 1,
      anchor: { x: 0.1, y: 0.4, width: 0.8, height: 0.05 },
      accounts: [
        { id: confirmed, revision: 3, username: "alex@acme.co", label: null, ready: true },
        { id: unconfirmed, revision: 1, username: "ops@acme.co", label: null, ready: false },
      ],
    });
  const fills = () =>
    sent.filter(
      (command): command is Extract<BrowserCommand, { type: "autofill.fill" }> =>
        command.type === "autofill.fill",
    );
  return { autofill, events, fills, offer, store };
}

describe("page autofill", () => {
  it.each([
    [confirmed, 3],
    [unconfirmed, 1],
  ] as const)("fills %s on tap regardless of the Mac’s ready flag", (loginId, revision) => {
    const { autofill, events, fills, offer, store } = setup();
    offer();
    expect(fills()).toEqual([]);
    autofill.choose(loginId);
    expect(authenticateAsync).not.toHaveBeenCalled();
    expect(fills()).toEqual([{ type: "autofill.fill", surfaceId, offerId, loginId, revision }]);
    store.receive("session-1", {
      type: "browser.autofill.result",
      surfaceId,
      consumerToken,
      offerId,
      status: "filled",
    });
    store.receive("session-1", {
      type: "browser.autofill.withdrawn",
      surfaceId,
      consumerToken,
      offerId,
    });
    expect(events.filled).toHaveBeenCalledTimes(1);
    expect(events.unfilled).not.toHaveBeenCalled();
  });

  it("ignores unknown logins, repeated taps while filling and withdrawn offers", () => {
    const { autofill, events, fills, offer, store } = setup();
    offer();
    autofill.choose("unknown");
    autofill.choose(unconfirmed);
    autofill.choose(confirmed);
    store.receive("session-1", {
      type: "browser.autofill.withdrawn",
      surfaceId,
      consumerToken,
      offerId,
    });
    autofill.choose(confirmed);
    expect(fills().map(({ loginId }) => loginId)).toEqual([unconfirmed]);
    expect(events.chosen).toHaveBeenCalledTimes(1);
    expect(events.filled).not.toHaveBeenCalled();
    expect(events.unfilled).not.toHaveBeenCalled();
  });

  it("says why a fill did not happen, except when the person cancelled", () => {
    const { autofill, events, offer, store } = setup();
    offer();
    for (const status of ["cancelled", "changed"] as const) {
      autofill.choose(confirmed);
      store.receive("session-1", {
        type: "browser.autofill.result",
        surfaceId,
        consumerToken,
        offerId,
        status,
      });
    }
    expect(events.unfilled).toHaveBeenCalledTimes(1);
    expect(events.unfilled).toHaveBeenLastCalledWith(
      "This login changed on your Mac. Tap the field to see it again.",
    );
  });
});
