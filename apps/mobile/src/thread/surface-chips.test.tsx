// @vitest-environment happy-dom

import { MockHostClient } from "@opensteer/client/mock";
import type { PlaceEntry } from "@opensteer/client/host";
import { TabIdSchema } from "@opensteer/core";
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";

vi.mock("react-native", () => ({
  Image: () => null,
  Platform: {
    OS: "ios",
    Version: 26,
    select: (options: Record<string, unknown>) => options["ios"],
  },
  Pressable: (props: {
    readonly accessibilityLabel?: string;
    readonly children?: ReactNode;
    readonly disabled?: boolean;
    readonly onPress?: () => void;
    readonly style?: unknown;
  }) => {
    const resolved =
      typeof props.style === "function" ? props.style({ pressed: false }) : props.style;
    return (
      <button
        aria-label={props.accessibilityLabel}
        data-style={JSON.stringify(flatten(resolved))}
        disabled={props.disabled}
        onClick={props.onPress}
        type="button"
      >
        {props.children}
      </button>
    );
  },
  StyleSheet: {
    create: <T,>(styles: T) => styles,
    hairlineWidth: 0.5,
  },
  View: (props: { readonly children?: ReactNode; readonly style?: unknown }) => (
    <div data-style={JSON.stringify(flatten(props.style))}>{props.children}</div>
  ),
}));
vi.mock("../ui/primitives.js", () => ({
  AppText: (props: {
    readonly children?: ReactNode;
    readonly maxFontSizeMultiplier?: number;
    readonly numberOfLines?: number;
    readonly style?: unknown;
    readonly tone?: string;
  }) => (
    <span
      data-max-font-scale={props.maxFontSizeMultiplier}
      data-number-of-lines={props.numberOfLines}
      data-style={JSON.stringify(flatten(props.style))}
      data-tone={props.tone}
    >
      {props.children}
    </span>
  ),
  monoFontFamily: "monospace",
}));
vi.mock("../ui/address-text.js", () => ({
  HostLine: (props: {
    readonly before?: string;
    readonly host: string;
    readonly maxFontSizeMultiplier?: number;
    readonly oneLine?: boolean;
    readonly style?: unknown;
    readonly tone?: string;
  }) => (
    <span
      data-before={props.before ?? ""}
      data-host={props.host}
      data-host-line="true"
      data-max-font-scale={props.maxFontSizeMultiplier}
      data-one-line={String(props.oneLine === true)}
      data-style={JSON.stringify(flatten(props.style))}
      data-tone={props.tone}
    >
      {`${props.before ?? ""}${props.host}`}
    </span>
  ),
}));
vi.mock("../ui/symbol.js", () => ({ Symbol: () => null }));
vi.mock("../ui/shimmer.js", () => ({
  Shimmer: (props: { readonly children?: ReactNode }) => props.children,
}));
vi.mock("../browser/acting-dot.js", () => ({
  ActingDot: () => null,
  agentWorkingLabel: "Agent working",
}));

function flatten(style: unknown): Record<string, unknown> {
  if (Array.isArray(style)) return Object.assign({}, ...style.map(flatten));
  return typeof style === "object" && style !== null ? (style as Record<string, unknown>) : {};
}

const { SurfaceChip, TracePlace, TranscriptSurfacesContext } = await import("./surface-chips.js");
const { controlFontScaleLimit, pillHeight } = await import("../theme.js");

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
const roots: Root[] = [];
const clients: MockHostClient[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) act(() => root.unmount());
  for (const client of clients.splice(0)) client.dispose();
  document.body.replaceChildren();
});

function render(element: ReactNode): HTMLDivElement {
  const client = new MockHostClient();
  clients.push(client);
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  roots.push(root);
  act(() =>
    root.render(
      <TranscriptSurfacesContext value={{ hostClient: client, open: vi.fn(), threadId: "thr_1" }}>
        {element}
      </TranscriptSurfacesContext>,
    ),
  );
  return container;
}

it("keeps a chip's host strictly single-line beside its title inside a bounded capsule", () => {
  const container = render(
    <SurfaceChip
      ended
      favicon={null}
      glyph="globe"
      onPress={vi.fn()}
      secondary="calendar.google.com"
      title="Opensteer - Calendar - Week of Dec 1, 2026"
    />,
  );
  const chip = container.querySelector("button")!;
  expect(JSON.parse(chip.dataset["style"] ?? "{}")).toMatchObject({
    flexDirection: "row",
    flexShrink: 1,
    maxWidth: "100%",
    minHeight: pillHeight,
    overflow: "hidden",
  });

  const spans = [...chip.querySelectorAll("span")];
  expect(spans).toHaveLength(3);
  const [title, dot, host] = spans as [HTMLSpanElement, HTMLSpanElement, HTMLSpanElement];
  expect(title.textContent).toBe("Opensteer - Calendar - Week of Dec 1, 2026");
  expect(title.dataset["numberOfLines"]).toBe("1");
  expect(JSON.parse(title.dataset["style"] ?? "{}")).toEqual({ flexShrink: 1, minWidth: 0 });
  expect(dot.textContent).toBe("·");
  expect(host.dataset["hostLine"]).toBe("true");
  expect(host.dataset["oneLine"]).toBe("true");
  expect(host.dataset["before"]).toBe("");
  expect(host.dataset["host"]).toBe("calendar.google.com");
  expect(host.dataset["maxFontScale"]).toBe(String(controlFontScaleLimit));
  expect(JSON.parse(host.dataset["style"] ?? "{}")).toEqual({ flexShrink: 1, minWidth: 0 });
});

it("applies an explicit maxWidth cap and keeps a trace's page row to one line", () => {
  const stop: PlaceEntry = {
    kind: "place",
    id: "place_1",
    createdAt: "2026-12-01T18:00:00.000Z",
    runId: "run_1",
    title: "Opensteer - Calendar - Week of Dec 1, 2026",
    site: "https://calendar.google.com/calendar/u/0/r/week",
    tabId: TabIdSchema.parse("tab_calendar"),
  };
  const container = render(
    <>
      <SurfaceChip
        ended={false}
        favicon={null}
        glyph="globe"
        maxWidth={280}
        onPress={vi.fn()}
        secondary="www.linkedin.com"
        title="(4) Feed | LinkedIn"
      />
      <TracePlace entry={stop} />
    </>,
  );
  const [chip] = [...container.querySelectorAll("button")];
  expect(JSON.parse(chip!.dataset["style"] ?? "{}").maxWidth).toBe(280);
  expect(chip!.querySelector('[data-host-line="true"]')?.getAttribute("data-host")).toBe(
    "linkedin.com",
  );
  // The page is a trace row: its title the label on one line that gives up its end first, and
  // its site beside it drawn as a host, never as raw words.
  const words = [...container.querySelectorAll<HTMLSpanElement>('[data-number-of-lines="1"]')].find(
    (line) => line.textContent === "Opensteer - Calendar - Week of Dec 1, 2026",
  );
  expect(words).toBeDefined();
  const hosts = [...container.querySelectorAll('[data-host-line="true"]')];
  expect(hosts.at(-1)?.getAttribute("data-host")).toBe("calendar.google.com");
});
