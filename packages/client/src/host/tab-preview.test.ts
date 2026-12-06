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
  it("stores local previews immediately, notifies subscribers, and yields when Host ref advances", () => {
    const client = fakeClient();
    const tabId = "tab_00000000-0000-4000-8000-000000000001";
    const listener = vi.fn();
    const stop = subscribeLocalTabPreview(client, tabId, listener);

    rememberLocalTabPreview(client, tabId, {
      uri: "data:image/jpeg;base64,AAAA",
      width: 512,
      height: 384,
    });
    expect(listener).toHaveBeenCalledTimes(1);
    const hit = getLocalTabPreview(client, tabId, null);
    expect(hit).toMatchObject({
      uri: "data:image/jpeg;base64,AAAA",
      width: 512,
      height: 384,
    });

    // Binding the uploaded ref keeps serving the local capture without re-downloading.
    bindLocalTabPreviewRef(client, tabId, { ref: "ref-v1", width: 512, height: 384 });
    expect(getLocalTabPreview(client, tabId, "ref-v1")).toEqual(hit);

    // When another device uploads a newer ref, local cache yields to the newer Host preview.
    expect(getLocalTabPreview(client, tabId, "ref-v2")).toBeNull();

    forgetLocalTabPreview(client, tabId);
    expect(listener).toHaveBeenCalledTimes(2);
    expect(getLocalTabPreview(client, tabId, null)).toBeNull();
    stop();
  });
});
