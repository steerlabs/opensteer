import type { ExecutionComputer } from "@opensteer/client/host";
import { describe, expect, it, vi } from "vitest";
import { computerOptions } from "./computer-options.js";

const computer = (
  environmentId: string,
  name: string,
  detail: string,
  state: Partial<
    Pick<ExecutionComputer, "agentsStopped" | "canExecuteTasks" | "online" | "temporary">
  > = {},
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
  computer(
    "env-temp-off",
    "Build box",
    "Temporary · Reconnect if offline. After 10 minutes offline, Opensteer can remove it and mark unfinished work failed.",
    {
      temporary: true,
      canExecuteTasks: false,
      online: false,
    },
  ),
  computer("env-stopped", "Studio Mac", "Stopped on Studio Mac · since 9:45 AM", {
    agentsStopped: true,
  }),
];

describe("computerOptions", () => {
  it("names each computer on one line, Offline only when it is, and dims those that cannot take a task", () => {
    const options = computerOptions({
      computers: { options: computers, selected: computers[0]! },
      disabledReason: null,
      onSelect: () => undefined,
    });
    expect(options.map(({ disabled, label, selected }) => ({ disabled, label, selected }))).toEqual(
      [
        { disabled: false, label: "Mac mini", selected: true },
        { disabled: false, label: "Cloud GPU", selected: false },
        {
          disabled: true,
          label:
            "Build box · Temporary · Reconnect if offline. After 10 minutes offline, Opensteer can remove it and mark unfinished work failed.",
          selected: false,
        },
        { disabled: true, label: "Studio Mac", selected: false },
      ],
    );
  });

  it("keeps the chosen computer enabled even when it cannot take a task, and chooses only others", () => {
    const onSelect = vi.fn();
    const options = computerOptions({
      computers: { options: computers, selected: computers[3]! },
      disabledReason: null,
      onSelect,
    });
    const stopped = options.find(({ id }) => id === "env-stopped")!;
    expect(stopped).toMatchObject({ disabled: false, selected: true });
    stopped.onPress();
    options.find(({ id }) => id === "env-temp-off")!.onPress();
    expect(onSelect).not.toHaveBeenCalled();
    options.find(({ id }) => id === "env-temp-on")!.onPress();
    expect(onSelect).toHaveBeenCalledWith("env-temp-on");
  });

  it("holds every other computer while another start holds the choice", () => {
    const options = computerOptions({
      computers: { options: computers, selected: computers[0]! },
      disabledReason: "Wait for the current change to finish.",
      onSelect: () => undefined,
    });
    expect(options.map(({ disabled }) => disabled)).toEqual([false, true, true, true]);
  });
});
