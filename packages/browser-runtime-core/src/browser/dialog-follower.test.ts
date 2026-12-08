import {
  BrowserSurfaceIdSchema,
  type BrowserDialog,
  type BrowserSurfaceId,
} from "@opensteer/protocol/browser";
import { describe, expect, it } from "vitest";
import { DialogFollower } from "./dialog-follower.js";
import type { SurfaceLedger, SurfaceLedgerEvent } from "./surface-ledger.js";

const first = BrowserSurfaceIdSchema.parse("surface_first");
const second = BrowserSurfaceIdSchema.parse("surface_second");

function fakeLedger() {
  const listeners = new Set<(event: SurfaceLedgerEvent) => void>();
  const dialogs = new Map<BrowserSurfaceId, BrowserDialog>();
  let active: BrowserSurfaceId = first;
  const ledger = {
    subscribe: (listener: (event: SurfaceLedgerEvent) => void) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    active: () => ({ surface: { id: active } }),
    dialogOf: (id: BrowserSurfaceId) => dialogs.get(id) ?? null,
  } as unknown as SurfaceLedger;
  const emit = (event: SurfaceLedgerEvent) => {
    for (const listener of listeners) listener(event);
  };
  return {
    ledger,
    listeners,
    open(surfaceId: BrowserSurfaceId, id: string) {
      dialogs.set(surfaceId, { id, message: id, surfaceId, type: "alert" } as BrowserDialog);
      emit({ surfaceId, type: "dialog" });
    },
    close(surfaceId: BrowserSurfaceId) {
      dialogs.delete(surfaceId);
      emit({ surfaceId, type: "dialog" });
    },
    activate(surfaceId: BrowserSurfaceId) {
      active = surfaceId;
      emit({ surfaces: [], type: "snapshot" });
    },
    emit,
  };
}

describe("DialogFollower", () => {
  it("tells a page's viewer its dialog at once and on each change, never another page's", () => {
    const fake = fakeLedger();
    fake.open(second, "already-open");
    const published: (string | null)[] = [];
    const follower = new DialogFollower(fake.ledger, second, (dialog) =>
      published.push(dialog?.id ?? null),
    );
    follower.start();
    expect(published).toEqual(["already-open"]);
    fake.open(first, "elsewhere");
    fake.close(second);
    fake.open(second, "next");
    // A size change or a commit says nothing about dialogs.
    fake.emit({
      surfaceId: second,
      type: "geometry",
      geometry: { agent: null, person: { width: 1, height: 1 } },
      geometryRevision: 2,
      sizeHolder: null,
    });
    expect(published).toEqual(["already-open", null, "next"]);
    expect(follower.current()?.id).toBe("next");
    follower.close();
    fake.close(second);
    expect(published).toEqual(["already-open", null, "next"]);
  });

  it("follows whichever page is active when none is named", () => {
    const fake = fakeLedger();
    const published: (string | null)[] = [];
    const follower = new DialogFollower(fake.ledger, undefined, (dialog) =>
      published.push(dialog?.id ?? null),
    );
    follower.start();
    // The session's snapshot carries the dialog already open; nothing more is said at start.
    expect(published).toEqual([]);
    fake.open(second, "background");
    expect(published).toEqual([]);
    fake.activate(second);
    expect(published).toEqual(["background"]);
    fake.activate(first);
    expect(published).toEqual(["background", null]);
    fake.emit({ type: "closed" });
    expect(fake.listeners.size).toBe(0);
  });
});
