import { afterEach, describe, expect, it, vi } from "vitest";
import type {
  DictationAvailability,
  DictationEvent,
  DictationPort,
} from "@opensteer/protocol/dictation";
import { DictationController, type DictationTarget } from "./controller.js";

const needsDownload: DictationAvailability = {
  available: true,
  locale: "en-US",
  languageName: "English",
  model: "download",
  microphone: "granted",
};

describe("dictation language download during draft edits", () => {
  const controllers: DictationController[] = [];

  afterEach(() => {
    for (const controller of controllers.splice(0)) controller.dispose();
  });

  it("keeps downloading the language model when the composer releases on a typed edit", async () => {
    let listener: (event: DictationEvent) => void = () => {};
    let seq = 0;
    const session = "00000000-0000-4000-8000-000000000001";
    const port: DictationPort = {
      availability: vi.fn(async () => needsDownload),
      start: vi.fn(async () => {}),
      stop: vi.fn(async () => {}),
      cancel: vi.fn(async () => {}),
      download: vi.fn(async () => {}),
      openMicrophoneSettings: vi.fn(async () => {}),
      subscribe: vi.fn((receive) => {
        listener = receive;
        return vi.fn();
      }),
    };
    const controller = new DictationController({ port, createId: () => session });
    controllers.push(controller);
    const target: DictationTarget = {
      owner: "home-composer",
      read: () => ({ text: "", selection: { start: 0, end: 0 } }),
      commit: vi.fn(),
    };

    await controller.refresh();
    controller.start(target);
    expect(controller.getSnapshot().phase).toBe("downloading");

    listener({ session, seq: ++seq, type: "downloading", progress: 0.42 });
    expect(controller.getSnapshot().progress).toBe(0.42);

    // Mobile composers call release() on every keystroke or starter pick.
    controller.release("home-composer");

    expect(controller.getSnapshot().phase).toBe("downloading");
    expect(port.cancel).not.toHaveBeenCalled();

    listener({ session, seq: ++seq, type: "ended", reason: "completed", error: null });
    expect(controller.getSnapshot().notice?.kind).toBe("downloaded");
  });
});
