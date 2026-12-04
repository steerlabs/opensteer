import type { RunnerId } from "@opensteer/core";
import { afterEach, describe, expect, it, vi } from "vitest";
import { MediaHub } from "../media/media-hub.js";
import { linkPooledMediaPipe } from "./managed-pool-home.js";

type Callbacks = { onRecord(record: Uint8Array): void; onClose?(): void };
type Pipe = { send(record: Uint8Array): void; close(): void };

/** A pool guest's runtime whose `/v1/media` pipe opens at once. */
function fakeGuest() {
  const opens: Callbacks[] = [];
  const closed: Pipe[] = [];
  return {
    opens,
    closed,
    bridge: {
      openMediaPipe: async (callbacks: Callbacks): Promise<Pipe> => {
        opens.push(callbacks);
        const pipe: Pipe = { send: () => undefined, close: () => closed.push(pipe) };
        return pipe;
      },
    },
  };
}

function hub(): MediaHub {
  return new MediaHub({
    authorizeViewer: async () => ({ allowed: false, code: 4003, reason: "none" }),
    startProducer: async () => undefined,
    stopProducer: async () => undefined,
  });
}

const runnerId = "runner_pool" as RunnerId;

describe("linkPooledMediaPipe", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("opens a fresh pipe when the hub ends one for a record it could not read", async () => {
    vi.useFakeTimers();
    const guest = fakeGuest();
    const mediaHub = hub();
    const link = linkPooledMediaPipe({ bridge: guest.bridge, mediaHub, runnerId });
    await vi.advanceTimersByTimeAsync(0);
    expect(guest.opens).toHaveLength(1);

    // One malformed record: the hub ends that connection, never the guest's pictures for good.
    guest.opens[0]!.onRecord(new Uint8Array([0xff]));
    expect(guest.closed).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(guest.opens).toHaveLength(2);
    expect(guest.closed).toHaveLength(1);

    link.close();
    mediaHub.close();
  });

  it("ends for good when a newer producer replaces it, or the Home stops", async () => {
    vi.useFakeTimers();
    const replaced = fakeGuest();
    const mediaHub = hub();
    linkPooledMediaPipe({ bridge: replaced.bridge, mediaHub, runnerId });
    await vi.advanceTimersByTimeAsync(0);
    const newer = fakeGuest();
    linkPooledMediaPipe({ bridge: newer.bridge, mediaHub, runnerId });
    await vi.advanceTimersByTimeAsync(0);
    expect(replaced.closed).toHaveLength(1);

    mediaHub.close();
    expect(newer.closed).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(replaced.opens).toHaveLength(1);
    expect(newer.opens).toHaveLength(1);
  });
});
