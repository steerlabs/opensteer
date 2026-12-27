// @vitest-environment happy-dom
import { act, memo, Profiler, useContext } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { TaskHistoryContext, useTaskHistory } from "@opensteer/client/react";
import type { HostClient, MessageEntry } from "@opensteer/client/host";

it("keeps mounted history menus still while revisions stream and edits at the latest revision", async () => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  const dispatch = vi.fn().mockResolvedValue({ type: "thread.rewind", content: [] });
  const snapshot = {};
  const client = {
    getSnapshot: () => snapshot,
    subscribe: () => () => {},
    connection: { getSnapshot: () => ({ scope: null }), subscribe: () => () => {} },
    dispatch,
  } as unknown as HostClient;
  const render = vi.fn();
  const Menu = memo(function Menu() {
    const actions = useContext(TaskHistoryContext);
    return (
      <Profiler id="menu" onRender={render}>
        <button onClick={() => actions?.edit({ id: "message" } as MessageEntry)}>Edit</button>
      </Profiler>
    );
  });
  function Thread({ revision }: { revision: string }) {
    const history = useTaskHistory(
      client,
      "thread",
      { purpose: "task", revision },
      () => {},
      () => {},
      (accept) => accept(),
      async () => true,
    );
    return (
      <TaskHistoryContext value={history}>
        {Array.from({ length: 10 }, (_, index) => (
          <Menu key={index} />
        ))}
      </TaskHistoryContext>
    );
  }
  const node = document.createElement("div");
  const root = createRoot(node);
  try {
    act(() => root.render(<Thread revision="1" />));
    expect(render).toHaveBeenCalledTimes(10);
    render.mockClear();
    act(() => root.render(<Thread revision="2" />));
    await act(async () => node.querySelector("button")!.click());
    expect(dispatch).toHaveBeenCalledWith(expect.objectContaining({ expectedRevision: "2" }));
    expect(render).toHaveBeenCalledTimes(0);
  } finally {
    act(() => root.unmount());
  }
});
