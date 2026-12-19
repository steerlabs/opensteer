// @vitest-environment happy-dom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { createId } from "@opensteer/core";
import {
  HostedBrowser,
  rememberLocalTabPreview,
  type HostedFrameHost,
} from "@opensteer/client/host";
import { MockHostClient } from "@opensteer/client/mock";
import { tabFixture } from "@opensteer/client/test-support";
import { HostedWatch } from "./hosted-browser.js";

const host = vi.hoisted(() => ({
  load: vi.fn<HostedFrameHost["load"]>(),
  post: vi.fn(),
  clear: vi.fn(),
  keys: [],
}));
vi.mock("./hosted-frame-host.js", () => ({ webFrameHost: () => host }));

it.each([true, false])(
  "waits in place with a stale marking or a sleeping placeholder (preview available %s)",
  async (preview) => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    const node = document.createElement("div");
    const root = createRoot(node);
    const client = new MockHostClient({ latencyMs: 0 });
    const profileId = createId("browserProfile");
    const open = vi.fn(async () => ({ url: "https://frame.example/run/?door=once" }));
    const person = new HostedBrowser(
      client,
      { browserId: "cloud", computerId: createId("runner"), profileId },
      { open, hint: vi.fn() },
    );
    const tabId = person.id("one");
    const tab = tabFixture({
      tabId,
      profile: { profileId, name: "Cloud" },
      url: "https://example.org/",
    });
    client.upsertLocalTab(tab);
    if (preview)
      rememberLocalTabPreview(client, tabId, {
        uri: "data:image/jpeg;base64,AAAA",
        width: 160,
        height: 100,
        origin: "https://example.org",
      });
    const painted = vi.fn();
    host.load.mockClear();
    try {
      await act(async () =>
        root.render(
          <HostedWatch
            hostClient={client}
            person={person}
            tabId={tabId}
            threadId="thread"
            shown
            onPainted={painted}
          />,
        ),
      );
      const receive = host.load.mock.calls[0]![1];
      act(() => receive({ os: "browser", t: "asleep" }));
      expect(node.querySelector("img") !== null).toBe(preview);
      expect(node.querySelector(".place-picture__words")?.textContent).toBe(
        preview ? "Earlier picture" : "This tab is asleep.",
      );
      expect(node.querySelector(".hosted-watch__badge")).not.toBeNull();
      expect(painted).toHaveBeenLastCalledWith(preview);
      act(() => {
        receive({ os: "browser", t: "ready", speaks: [1] });
        receive({ t: "connected", v: 1, caps: { watch: true } });
        receive({
          t: "tabs",
          active: "one",
          tabs: [
            {
              id: "one",
              title: "page",
              url: "https://example.org/",
              openerId: null,
              popup: false,
              icon: "",
              crashed: false,
              unresponsive: false,
              canGoBack: false,
              canGoForward: false,
            },
          ],
        });
        receive({ t: "status", state: "live", tabId: "one" });
      });
      expect(node.querySelector(".place-picture__words,img,.hosted-watch__badge")).toBeNull();
      act(() => receive({ t: "status", state: "sleeping", tabId: "one" }));
      expect(node.querySelector(".place-picture__words")?.textContent).toBe("Earlier picture");
      expect(node.querySelector("img")).toBeNull();
      expect(host.load).toHaveBeenCalledOnce();
      expect(open).toHaveBeenCalledOnce();
      act(() => person.signOut());
      expect(node.querySelector(".place-picture__words,img,.hosted-watch__badge")).toBeNull();
    } finally {
      act(() => root.unmount());
      client.dispose();
      vi.unstubAllGlobals();
    }
  },
);
