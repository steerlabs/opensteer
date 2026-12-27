// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { HostClientRequestError, type HostClient } from "../host/client.js";
import { controlledClientSession } from "../test-support/client-connection.js";
import { useBrowserSignInCopy } from "./use-browser-sign-in-copy.js";
import { useBrowserUpdateConfirmation } from "./use-browser-update-confirmation.js";

it("confirms a real copy refusal once, clears the error after reopening and never retries the copy", async () => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  const root = createRoot(document.createElement("div"));
  const target = { id: "destination", name: "Work" };
  const offer = "a".repeat(32);
  const dispatch = vi.fn(async () => {
    throw new HostClientRequestError({
      code: "conflict",
      status: 409,
      message: "private",
      reason: "cloud-browser-outdated-target",
    });
  });
  const opened = Promise.withResolvers<string>();
  const rpc = vi.fn(async ({ update }: { update: string }) => ({
    ok: true,
    data: {
      waiting: "update",
      update: update === "check" ? offer : update === offer ? "pending" : await opened.promise,
    },
  }));
  const client = {
    ...controlledClientSession(),
    dispatch,
    rpc: { "browser.hosted.open": rpc },
    getSnapshot: () => ({
      browserProfiles: [target],
      browserPlacements: [{ hosted: { browserId: "target", profileId: target.id } }],
    }),
  } as unknown as HostClient;
  let hook!: ReturnType<typeof useBrowserSignInCopy>;
  let confirmation!: ReturnType<typeof useBrowserUpdateConfirmation>;
  function Form() {
    hook = useBrowserSignInCopy(client);
    confirmation = useBrowserUpdateConfirmation(hook.result ?? { to: target.id });
    return null;
  }
  try {
    act(() => root.render(createElement(Form)));
    await act(async () => hook.copy("from", target));
    expect(confirmation?.label).toBe("Update…");
    act(() => confirmation?.press());
    expect(confirmation?.message).toContain("unsaved form entries");
    expect(rpc).toHaveBeenCalledTimes(1);
    const confirm = confirmation!.press;
    await act(async () => {
      confirm();
      confirm();
    });
    expect(confirmation?.pending).toBe(true);
    await act(async () => opened.resolve("opened"));
    expect(hook.result?.outcome?.summary).toBe("Work reopened with the update.");
    expect(hook.result?.error).toBeUndefined();
    expect(hook.result?.update).toBeUndefined();
    expect(hook.pending).toBe(false);
    expect(dispatch).toHaveBeenCalledTimes(1);
    expect(rpc.mock.calls.map(([r]) => r.update)).toEqual(["check", offer, "follow"]);
  } finally {
    act(() => root.unmount());
  }
});
