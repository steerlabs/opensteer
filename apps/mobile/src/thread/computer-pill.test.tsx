// @vitest-environment happy-dom
import type { ExecutionComputer } from "@opensteer/client/host";
import { act, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { describe, expect, it, vi } from "vitest";

const captured = vi.hoisted(() => ({
  accessibilityLabel: "" as string | undefined,
  options: [] as readonly {
    readonly disabled?: boolean;
    readonly id: string;
    readonly label: string;
  }[],
}));

vi.mock(
  "react-native",
  async () => (await import("../../test-support/yoga-frames.js")).layoutReactNative,
);
vi.mock("../ui/symbol.js", () => ({ Symbol: () => null }));
vi.mock("./composer-menu.js", () => ({
  NativeMenu: (props: {
    readonly accessibilityLabel?: string;
    readonly children: ReactNode;
    readonly options: readonly {
      readonly disabled?: boolean;
      readonly id: string;
      readonly label: string;
    }[];
  }) => {
    captured.accessibilityLabel = props.accessibilityLabel;
    captured.options = props.options;
    return props.children;
  },
}));

const { ComputerPill } = await import("./computer-pill.js");
Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

describe("ComputerPill", () => {
  it("always surfaces computer detail and disables agentsStopped or offline computers", async () => {
    const computers: ExecutionComputer[] = [
      {
        agentsStopped: false,
        canExecuteTasks: true,
        detail: "Home · Online",
        environmentId: "env-home",
        glyph: "compact",
        home: true,
        name: "Mac mini",
        online: true,
        runnerId: "rnr_home",
        temporary: false,
      },
      {
        agentsStopped: false,
        canExecuteTasks: true,
        detail: "Temporary · Online",
        environmentId: "env-temp-on",
        glyph: "server",
        home: false,
        name: "Cloud GPU",
        online: true,
        runnerId: "rnr_temp_on",
        temporary: true,
      },
      {
        agentsStopped: false,
        canExecuteTasks: false,
        detail: "Temporary · Offline",
        environmentId: "env-temp-off",
        glyph: "server",
        home: false,
        name: "Build box",
        online: false,
        runnerId: "rnr_temp_off",
        temporary: true,
      },
      {
        agentsStopped: true,
        canExecuteTasks: true,
        detail: "Stopped on Studio Mac · since 9:45 AM",
        environmentId: "env-stopped",
        glyph: "desktop",
        home: false,
        name: "Studio Mac",
        online: true,
        runnerId: "rnr_stopped",
        temporary: false,
      },
    ];
    const container = document.createElement("div");
    const root = createRoot(container);
    try {
      await act(async () =>
        root.render(
          <ComputerPill
            computers={computers}
            onSelect={() => undefined}
            selectedEnvironmentId="env-home"
          />,
        ),
      );
      expect(captured.options.map(({ disabled, label }) => ({ disabled, label }))).toEqual([
        { disabled: false, label: "Mac mini · Home · Online" },
        { disabled: false, label: "Cloud GPU · Temporary · Online" },
        { disabled: true, label: "Build box · Temporary · Offline" },
        { disabled: true, label: "Studio Mac · Stopped on Studio Mac · since 9:45 AM" },
      ]);

      await act(async () =>
        root.render(
          <ComputerPill
            computers={computers}
            onSelect={() => undefined}
            selectedEnvironmentId="env-stopped"
          />,
        ),
      );
      expect(captured.accessibilityLabel).toBe(
        "Computer: Studio Mac (Stopped on Studio Mac · since 9:45 AM)",
      );
    } finally {
      act(() => root.unmount());
    }
  });
});
