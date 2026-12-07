import type { ExecutionComputer } from "@opensteer/client/host";
import { describe, expect, it, vi } from "vitest";
import { computerOptions } from "./computer-options.js";

const computer = (
  environmentId: string,
  name: string,
  detail: string,
  state: Partial<Pick<ExecutionComputer, "agentsStopped" | "canExecuteTasks" | "online">> = {},
): ExecutionComputer => ({
  agentsStopped: false,
  canExecuteTasks: true,
  detail,
  environmentId,
  glyph: "laptop",
  home: environmentId === "env-home",
  name,
  online: true,
  runnerId: `rnr_${environmentId}`,
  temporary: false,
  ...state,
});

const computers = [
  computer("env-home", "Mac mini", "Home · Online"),
  computer("env-temp-on", "Cloud GPU", "Temporary · Online"),
  computer("env-temp-off", "Build box", "Temporary · Offline", {
    canExecuteTasks: false,
    online: false,
  }),
  computer("env-stopped", "Studio Mac", "Stopped on Studio Mac · since 9:45 AM", {
    agentsStopped: true,
  }),
];

describe("computerOptions", () => {
  it("names each computer with its detail and dims those that cannot take a task", () => {
    const options = computerOptions({
      computers,
      disabledReason: null,
      onSelect: () => undefined,
      selectedEnvironmentId: "env-home",
    });
    expect(options.map(({ disabled, label, selected }) => ({ disabled, label, selected }))).toEqual(
      [
        { disabled: false, label: "Mac mini · Home · Online", selected: true },
        { disabled: false, label: "Cloud GPU · Temporary · Online", selected: false },
        { disabled: true, label: "Build box · Temporary · Offline", selected: false },
        {
          disabled: true,
          label: "Studio Mac · Stopped on Studio Mac · since 9:45 AM",
          selected: false,
        },
      ],
    );
  });

  it("keeps the chosen computer enabled even when it cannot take a task, and chooses only others", () => {
    const onSelect = vi.fn();
    const options = computerOptions({
      computers,
      disabledReason: null,
      onSelect,
      selectedEnvironmentId: "env-stopped",
    });
    const stopped = options.find(({ id }) => id === "env-stopped")!;
    expect(stopped).toMatchObject({ disabled: false, selected: true });
    stopped.onPress();
    expect(onSelect).not.toHaveBeenCalled();
    options.find(({ id }) => id === "env-temp-on")!.onPress();
    expect(onSelect).toHaveBeenCalledWith("env-temp-on");
  });
});
