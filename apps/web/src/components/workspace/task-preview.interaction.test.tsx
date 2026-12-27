// @vitest-environment happy-dom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { MockHostClient } from "@opensteer/client/mock";
import { taskPreviewLink } from "@opensteer/client/host";
import { createId } from "@opensteer/core";
import { TaskPreview } from "./task-preview.js";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
it("keeps the address, reload and close together above the agent's waiting instructions", async () => {
  const client = new MockHostClient({ latencyMs: 0 });
  const preview = vi.fn().mockResolvedValue({ ok: true, data: { waiting: true } });
  Object.assign(client.rpc, { "task.preview": preview });
  const target = taskPreviewLink(createId("thread"), "localhost:5173")!;
  const root = createRoot(document.createElement("div"));
  try {
    await act(async () =>
      root.render(
        <TaskPreview client={client} target={target} onClose={vi.fn()} onNavigate={vi.fn()} />,
      ),
    );
    const dialog = document.querySelector('[role="dialog"]')!;
    const status = dialog.querySelector('[role="status"]')!;
    expect(status.querySelector("h3")?.textContent).toBe("Nothing is running here yet");
    expect(status.querySelector("p")?.textContent).toBe(
      "Ask your agent to start the dev server. The page opens here by itself.",
    );
    expect(dialog.querySelector("iframe")).toBeNull();
    const header = dialog.querySelector("header")!;
    expect(header.querySelector("input")?.value).toBe("localhost:5173/");
    expect(header.querySelector('button[aria-label="Close"]')).not.toBeNull();
    const reload = header.querySelector("form button") as HTMLButtonElement;
    expect(reload.textContent).toBe("Reload");
    await act(async () => reload.click());
    expect(preview).toHaveBeenCalledTimes(2);
  } finally {
    act(() => root.unmount());
  }
});
