// @vitest-environment happy-dom

import { MockHostClient } from "@opensteer/client/mock";
import type { PlaceEntry } from "@opensteer/client/host";
import { BrowserSessionIdSchema, TabIdSchema } from "@opensteer/core";
import { lastTabIcon } from "@opensteer/protocol";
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
vi.mock("./place-tile.js", () => ({ PlaceTile: () => null }));
vi.mock("./shelf/place-mark.js", () => ({
  PlaceMark: (props: { readonly icon: { readonly kind: string; readonly ref?: string | null } }) => (
    <i data-icon={props.icon.kind} data-ref={props.icon.ref} />
  ),
}));

function flatten(style: unknown): Record<string, unknown> {
  if (Array.isArray(style)) return Object.assign({}, ...style.map(flatten));
  return typeof style === "object" && style !== null ? (style as Record<string, unknown>) : {};
}

const { MessagePages, TracePlace, TranscriptSurfacesContext } = await import("./surface-chips.js");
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
      <TranscriptSurfacesContext
        value={{ hostClient: client, list: vi.fn(), open: vi.fn(), threadId: "thr_1" }}
      >
        {element}
      </TranscriptSurfacesContext>,
    ),
  );
  return container;
}

/** A page a person included, whose tab has since closed. */
const includedPage = (title: string, host: string) => ({
  type: "browser-page" as const,
  sessionId: BrowserSessionIdSchema.parse(`bsn_${"0".repeat(8)}-0000-4000-8000-${"0".repeat(12)}`),
  tabId: TabIdSchema.parse("tab_closed"),
  documentId: "document",
  title,
  url: `https://${host}/`,
});

it("keeps a chip's host strictly single-line beside its title inside a bounded capsule", () => {
  const container = render(
    <MessagePages
      pages={[includedPage("Opensteer - Calendar - Week of Dec 1, 2026", "calendar.google.com")]}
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

it("draws a closed page with the icon its tab last showed, and keeps a trace's page row to one line", () => {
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
      <MessagePages pages={[includedPage("(4) Feed | LinkedIn", "www.linkedin.com")]} />
      <TracePlace entry={stop} />
    </>,
  );
  const [chip] = [...container.querySelectorAll("button")];
  expect(chip!.disabled).toBe(true);
  expect(chip!.getAttribute("aria-label")).toBe("(4) Feed | LinkedIn, linkedin.com, closed");
  expect([...container.querySelectorAll("[data-icon]")].map((mark) => mark.outerHTML)).toEqual(
    Array(2).fill(`<i data-icon="site" data-ref="${lastTabIcon}"></i>`),
  );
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
