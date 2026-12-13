import type { HostClient } from "@opensteer/client/host";
import { MockHostClient } from "@opensteer/client/mock";
import { BrowserProfileIdSchema } from "@opensteer/core";
import { expect, it, vi } from "vitest";

vi.mock("@react-navigation/native", () => ({
  StackActions: {
    pop: () => ({ type: "POP" }),
    push: (name: string, params?: Record<string, unknown>) => ({
      type: "PUSH",
      payload: { name, params },
    }),
    replace: (name: string, params?: Record<string, unknown>) => ({
      type: "REPLACE",
      payload: { name, params },
    }),
  },
}));

const { StackActions } = await import("@react-navigation/native");
const { openMobileTab } = await import("./open-tab.js");

it("replaces OpeningTab with WorkspaceBrowser without prematurely retaining the browser viewer", async () => {
  const host = new MockHostClient({ latencyMs: 0 });
  await host.load();
  try {
    const work = host.getSnapshot().browserProfiles.find((profile) => profile.name === "Work")!;
    vi.spyOn(host, "tabViewer").mockReturnValue({
      kind: "page",
      sessionId: "sess_1",
      surfaceId: "surf_1",
    } as never);
    const retainBrowserViewer = vi.spyOn(host, "retainBrowserViewer");
    const routes: { key: string; name: string; params?: Record<string, unknown> | undefined }[] = [
      { key: "home", name: "Home" },
    ];
    const dispatch = vi.fn(
      (action: {
        type: string;
        payload?: { name?: string; params?: Record<string, unknown> };
        source?: string;
      }) => {
        if (action.type === "PUSH" && action.payload?.name) {
          routes.push({
            key: `route-${routes.length}`,
            name: action.payload.name,
            params: action.payload.params,
          });
        } else if (action.type === "REPLACE" && action.payload?.name) {
          const index = routes.findIndex((route) => route.key === action.source);
          if (index >= 0) {
            routes[index] = {
              key: `replaced-${index}`,
              name: action.payload.name,
              params: action.payload.params,
            };
          }
        }
      },
    );
    const navigation = {
      dispatch,
      getState: () => ({ key: "stack", index: routes.length - 1, routes }),
    };
    const failed = vi.fn();

    await openMobileTab({
      address: "https://example.com/",
      deploymentId: "dep_1",
      failed,
      hostClient: host as unknown as HostClient,
      navigation: navigation as never,
      target: {
        kind: "page",
        profileId: BrowserProfileIdSchema.parse(work.id),
        url: "https://example.com/",
      },
    });

    expect(failed).not.toHaveBeenCalled();
    expect(retainBrowserViewer).not.toHaveBeenCalled();
    expect(routes.at(-1)?.name).toBe("WorkspaceBrowser");
    const tabId = routes.at(-1)?.params?.["tabId"] as string;
    expect(host.tabViewer(tabId)?.kind).toBe("page");
    expect(dispatch).toHaveBeenCalledWith(
      expect.objectContaining({
        ...StackActions.replace("WorkspaceBrowser", {
          deploymentId: "dep_1",
          tabId,
        }),
        source: "route-1",
        target: "stack",
      }),
    );
  } finally {
    host.dispose();
  }
});
