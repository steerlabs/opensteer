// @vitest-environment happy-dom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { appOriginKey } from "@opensteer/shared/appFrame";
import { expect, it, vi } from "vitest";
import { AppFrame } from "./app-frame.js";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

it("posts theme updates only after the current frame is ready on its page origin", async () => {
  const id = "app_11111111-1111-4111-8111-111111111111";
  const origin = `http://${appOriginKey(id)}.localhost:4310`;
  const url = `${origin}/v1/plugin-pages/${id}/dark/ticket/`;
  const node = document.createElement("div");
  document.body.append(node);
  const root = createRoot(node);
  const render = (theme: "light" | "dark") =>
    act(async () =>
      root.render(<AppFrame retry={() => {}} theme={theme} title="Plugin page" url={url} />),
    );
  const target = window;
  const contentWindow = vi
    .spyOn(HTMLIFrameElement.prototype, "contentWindow", "get")
    .mockReturnValue(target);
  const post = vi.spyOn(target, "postMessage").mockImplementation(() => undefined);
  try {
    await render("dark");
    const frame = node.querySelector("iframe")!;
    const ready = (from: string) =>
      window.dispatchEvent(
        new MessageEvent("message", {
          data: { type: "opensteer-app:ready" },
          origin: from,
          source: target,
        }),
      );
    await act(async () => {
      frame.dispatchEvent(new Event("load"));
      ready("http://localhost:4310");
    });
    await render("light");
    expect(post).not.toHaveBeenCalled();
    await act(async () => ready(origin));
    expect(post).toHaveBeenLastCalledWith({ type: "opensteer-app:theme", theme: "light" }, origin);
    await render("dark");
    expect(post).toHaveBeenLastCalledWith({ type: "opensteer-app:theme", theme: "dark" }, origin);
  } finally {
    await act(async () => root.unmount());
    contentWindow.mockRestore();
    post.mockRestore();
    node.remove();
  }
});
