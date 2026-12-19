import { createId } from "@opensteer/core";
import { TabStore } from "@opensteer/database";
import {
  createStoreFixture,
  personalBrowserRepository,
} from "@opensteer/database/test-support/store";
import sharp from "sharp";
import { expect, it } from "vitest";
import { BrowserService } from "../browser/browser-service.js";
import { fakeNativeMedia, fixtureApp, windowId } from "./native-media-provider.test-support.js";

it("admits only the exact open window tab and serves its current still through the existing RPC handler", async () => {
  const fixture = await createStoreFixture();
  try {
    const personal = await fixture.createRunFixture("native-media");
    const tabs = new TabStore(fixture.database);
    const computerId = await fixture.store.requireSelfDeviceId(personal.runnerId);
    const f = fakeNativeMedia({ ownerId: personal.userId, computerId, tabs });
    const browser = new BrowserService({
      deploymentId: personal.deploymentId,
      hostOrigin: new URL("http://127.0.0.1"),
      repository: personalBrowserRepository(fixture.store),
      signer: {} as never,
      tabs,
      tabPlaces: { write: async () => false, notice: () => {} },
      onSessionsChanged: () => {},
      readWindowStill: (ownerId, tabId, have) => f.provider.readStill(ownerId, tabId, have),
    });
    try {
      const open = async () => {
        const tabId = createId("tab");
        const window = windowId();
        await tabs.open(
          {
            id: tabId,
            windowId: window,
            ownerId: personal.userId,
            computerId,
            windowApp: fixtureApp,
            kind: "window",
            title: "Window",
            openedBy: "person",
          },
          `open-${tabId}`,
          { kind: "window", computerId, windowId: window },
        );
        return { kind: "tab", tabId, window } as const;
      };
      const a = await open();
      const b = await open();
      f.current(a.window);
      const tab = (input: typeof a) => ({ kind: input.kind, tabId: input.tabId });
      const sleeping = await f.authorize(tab(b));
      expect(sleeping).toMatchObject({ allowed: true, state: "asleep", producerId: null });
      const auth = await f.authorize(tab(a));
      if (!auth.allowed) throw new Error("The owner did not get their own window");
      expect(f.resolveDisplay).toHaveBeenLastCalledWith(
        computerId,
        f.task,
        expect.any(Number),
        a.window,
      );
      const missing = await f.authorize({ kind: "tab", tabId: createId("tab") });
      const stranger = createId("user");
      expect(await f.authorize(tab(a), stranger)).toEqual(missing);

      await f.attach(auth, 1);
      const stream = {
        stream: 1,
        targetKey: auth.targetKey,
        target: { kind: "display", source: tab(a) },
      } as const;
      const payload = await sharp({
        create: { width: 8, height: 6, channels: 3, background: "black" },
      })
        .jpeg()
        .toBuffer();
      f.provider.onProducerState(stream, { state: "live", epoch: 1 });
      f.provider.onPoster({ ...stream, payload, width: 8, height: 6, documentId: null });
      expect(await browser.readTabStill(personal.userId, { tabId: a.tabId })).toMatchObject({
        still: { width: 8, height: 6, image: expect.stringMatching(/^data:image\/jpeg;base64,/) },
      });
      expect(await browser.readTabStill(stranger, { tabId: a.tabId })).toEqual({ still: null });
      expect(await browser.readTabStill(personal.userId, { tabId: b.tabId })).toEqual({
        still: null,
      });
      await tabs.close(personal.userId, [a.tabId], "close-window");
      expect(await f.authorize(tab(a))).toEqual(missing);
      expect(await browser.readTabStill(personal.userId, { tabId: a.tabId })).toEqual({
        still: null,
      });
    } finally {
      f.provider.close();
      await browser.close();
    }
  } finally {
    await fixture.close();
  }
});
