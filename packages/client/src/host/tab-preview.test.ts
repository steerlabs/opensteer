import { describe, expect, it, vi } from "vitest";
import type { HostClient } from "./client.js";
import {
  bindLocalTabPreviewRef,
  forgetLocalTabPreview,
  getLocalTabPreview,
  rememberLocalTabPreview,
  subscribeLocalTabPreview,
} from "./tab-preview.js";

function fakeClient(deploymentId = "dep_0192f4a1-1111-4000-8000-000000000001"): HostClient {
  return {
    getSnapshot: () => ({ deploymentId }),
  } as unknown as HostClient;
}

describe("tab-preview local write-through cache", () => {
  it("stores local previews immediately, notifies subscribers, and invalidates on Host clear, cross-origin, or newer Host ref", () => {
    const client = fakeClient();
    const tabId = "tab_00000000-0000-4000-8000-000000000001";
    const listener = vi.fn();
    const stop = subscribeLocalTabPreview(client, tabId, listener);

    rememberLocalTabPreview(client, tabId, {
      uri: "data:image/jpeg;base64,AAAA",
      width: 512,
      height: 384,
      origin: "https://a.example",
    });
    expect(listener).toHaveBeenCalledTimes(1);
    const hit = getLocalTabPreview(client, tabId, null, "https://a.example");
    expect(hit).toMatchObject({
      uri: "data:image/jpeg;base64,AAAA",
      width: 512,
      height: 384,
    });

    // Binding the uploaded ref keeps serving the local capture without re-downloading.
    bindLocalTabPreviewRef(client, tabId, { ref: "ref-v1", width: 512, height: 384 });
    expect(getLocalTabPreview(client, tabId, "ref-v1", "https://a.example")).toEqual(hit);

    // Once confirmed on Host, a Host clear (e.g. protection or cross-origin clear) invalidates local cache.
    expect(getLocalTabPreview(client, tabId, null, "https://a.example")).toBeNull();

    // Cross-origin navigation invalidates even an unconfirmed local capture.
    rememberLocalTabPreview(client, tabId, {
      uri: "data:image/jpeg;base64,BBBB",
      width: 512,
      height: 384,
      origin: "https://a.example",
    });
    expect(getLocalTabPreview(client, tabId, null, "https://b.example")).toBeNull();

    // Newer Host ref yields to the newer Host preview.
    rememberLocalTabPreview(client, tabId, {
      uri: "data:image/jpeg;base64,CCCC",
      width: 512,
      height: 384,
    });
    bindLocalTabPreviewRef(client, tabId, { ref: "ref-v1", width: 512, height: 384 });
    expect(getLocalTabPreview(client, tabId, "ref-v2")).toBeNull();

    // Explicit forget clears and notifies subscribers.
    rememberLocalTabPreview(client, tabId, {
      uri: "data:image/jpeg;base64,DDDD",
      width: 512,
      height: 384,
    });
    const beforeForget = listener.mock.calls.length;
    forgetLocalTabPreview(client, tabId);
    expect(listener).toHaveBeenCalledTimes(beforeForget + 1);
    expect(getLocalTabPreview(client, tabId, null)).toBeNull();
    stop();
  });
});
