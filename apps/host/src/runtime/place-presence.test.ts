import { createId, TabIdSchema } from "@opensteer/core";
import { describe, expect, it } from "vitest";
import { PlacePresence } from "./place-presence.js";

const owner = createId("user");
const otherOwner = createId("user");
const threadId = createId("thread");
const runId = createId("run");
const tabId = TabIdSchema.parse("tab_window_notes");
const otherTabId = TabIdSchema.parse("tab_window_other");
function told(fields: { tabId?: typeof tabId; runId?: typeof runId; seq: number; order: number }) {
  return {
    type: "host.place-activity" as const,
    activity: {
      tabId,
      threadId,
      runId,
      generation: 1,
      at: 1_000,
      expiresAt: 16_000,
      pointer: null,
      geometryRevision: 0,
      ...fields,
    },
  };
}

/*
 * Ways re-telling presence can fail: a socket that attaches hears nothing (its client cleared
 * presence on disconnect), hears it with a new sequence or expiry, hears another owner's, or
 * hears presence that ended (cleared, expired, its tab closed, the Run moved on).
 */
describe("presence told again as a socket attaches", () => {
  it("re-tells unexpired presence unchanged, to its owner only", () => {
    let now = 2_000;
    const presence = new PlacePresence(() => now);
    const first = told({ seq: 1, order: 1 });
    presence.note(owner, first);
    expect(presence.current(owner)).toEqual([first]);
    expect(presence.current(otherOwner)).toEqual([]);
    // A replay or an older notice never replaces a newer one.
    const newer = told({ seq: 3, order: 3 });
    presence.note(owner, newer);
    presence.note(owner, told({ seq: 2, order: 2 }));
    expect(presence.current(owner)).toEqual([newer]);
    now = 16_000;
    expect(presence.current(owner)).toEqual([]);
  });

  it("forgets presence that was cleared, moved, or whose tab closed", () => {
    const presence = new PlacePresence(() => 2_000);
    presence.note(owner, told({ seq: 1, order: 1 }));
    // A clear older than the record leaves it; a newer clear ends it.
    presence.note(owner, {
      type: "host.place-activity-cleared",
      tabId,
      runId,
      generation: 1,
      seq: 0,
    });
    expect(presence.current(owner)).toHaveLength(1);
    presence.note(owner, {
      type: "host.place-activity-cleared",
      tabId,
      runId,
      generation: 1,
      seq: 2,
    });
    expect(presence.current(owner)).toEqual([]);
    // The Run acting in another tab leaves the first; an older record from the first stays out.
    presence.note(owner, told({ seq: 3, order: 3 }));
    const moved = told({ tabId: otherTabId, seq: 4, order: 4 });
    presence.note(owner, moved);
    presence.note(owner, told({ seq: 5, order: 2 }));
    expect(presence.current(owner)).toEqual([moved]);
    // Another Run in the same tab stays until that tab closes.
    const other = told({ tabId: otherTabId, runId: createId("run"), seq: 6, order: 6 });
    presence.note(owner, other);
    expect(presence.current(owner)).toEqual([moved, other]);
    presence.forgetTab(owner, otherTabId);
    expect(presence.current(owner)).toEqual([]);
  });
});
