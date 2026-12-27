// @vitest-environment happy-dom
import {
  cloudSuggestionStorageKey,
  hostsDeployment,
  type HomeKind,
} from "@opensteer/client/computers";
import { MockHostClient, withToolStep } from "@opensteer/client/mock";
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// The offer ships switched off until the Cloud Computer launches; these tests read it on.
const offer = vi.hoisted(() => ({ on: true }));
vi.mock("./cloud-computer-offer.js", () => ({
  get phoneOffersCloudComputer() {
    return offer.on;
  },
}));

const store = vi.hoisted(() => ({ items: new Map<string, string>(), navigated: [] as string[] }));
vi.mock("expo-secure-store", () => ({
  getItemAsync: async (key: string) => store.items.get(key) ?? null,
  setItemAsync: async (key: string, value: string) => void store.items.set(key, value),
}));
vi.mock("react-native", () => ({
  StyleSheet: { create: <T,>(styles: T) => styles },
  View: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
  Pressable: ({ children, onPress }: { children?: ReactNode; onPress?: () => void }) => (
    <button onClick={onPress} type="button">
      {children}
    </button>
  ),
}));
vi.mock("../theme.js", () => ({ space: new Proxy({}, { get: () => 0 }) }));
vi.mock("../thread/trace-styles.js", () => ({ traceIndent: 28 }));
vi.mock("../thread/computer-use-line.js", async () => ({
  TranscriptComputersContext: (await import("react")).createContext(null),
}));
vi.mock("../ui/mobile-client-context.js", () => ({ useMobileClient: () => ({}) }));
vi.mock("../ui/primitives.js", () => ({
  AppText: ({ children }: { children?: ReactNode }) => <span>{children}</span>,
}));
vi.mock("@react-navigation/native", () => ({
  useNavigation: () => ({ navigate: (route: string) => store.navigated.push(route) }),
}));
const { AsleepMoment, resetCloudSuggestionForTests } = await import("./cloud-suggestion.js");
const { GateAsleepLine } = await import("../screens/gate-asleep-line.js");
const { AsleepActivityLine } = await import("../thread/asleep-activity-line.js");
const { TranscriptComputersContext } = await import("../thread/computer-use-line.js");
Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

const day = 86_400_000;
const start = Date.parse("2026-11-20T12:00:00.000Z");
let root: Root;
let container: HTMLDivElement;

beforeEach(() => {
  store.items.clear();
  store.navigated.length = 0;
  resetCloudSuggestionForTests();
  container = document.createElement("div");
  root = createRoot(container);
});
afterEach(() => act(() => root.unmount()));

async function show(node: ReactNode) {
  await act(async () => root.render(node));
  await act(async () => undefined);
}
const text = () => container.textContent ?? "";
const button = (label: string) =>
  [...container.querySelectorAll("button")].find((element) => element.textContent === label);

function moment(props: {
  readonly homeKind: HomeKind | null;
  readonly moment: string;
  readonly now?: number;
}) {
  return (
    <AsleepMoment
      homeKind={props.homeKind}
      moment={props.moment}
      now={() => props.now ?? start}
      onOpenCloudComputer={() => store.navigated.push("CloudComputer")}
    />
  );
}

describe("the asleep moment on the phone", () => {
  it("shows on the gate for a Mac Home, with the link and Not now, and remembers it showed", async () => {
    await show(<GateAsleepLine deploymentId="dep_1" macHome />);
    // The gate itself says it is asleep; under it, only the offer.
    expect(text()).not.toContain("asleep");
    await act(async () => button("Keep agents working while your computer sleeps")?.click());
    expect(store.navigated).toEqual(["CloudComputer"]);
    expect(JSON.parse(store.items.get(cloudSuggestionStorageKey)!)).toMatchObject({
      moment: "gate:dep_1",
      dismissed: false,
    });
  });

  it("never shows on the gate of a server or a Cloud Computer", async () => {
    await show(<GateAsleepLine deploymentId="dep_1" macHome={false} />);
    expect(text()).toBe("");
    for (const homeKind of ["server", "cloud"] as const) {
      await show(moment({ homeKind, moment: `gate:${homeKind}` }));
      expect(text()).toBe("");
    }
    expect(store.items.size).toBe(0);
  });

  it("goes with Not now, and a new moment waits 14 days", async () => {
    await show(moment({ homeKind: "mac", moment: "gate:dep_1" }));
    await act(async () => button("Not now")?.click());
    expect(text()).toBe("");
    expect(JSON.parse(store.items.get(cloudSuggestionStorageKey)!)).toMatchObject({
      dismissed: true,
    });
    await show(moment({ homeKind: "mac", moment: "gate:dep_2", now: start + 13 * day }));
    expect(text()).toBe("");
    await show(moment({ homeKind: "mac", moment: "gate:dep_2", now: start + 14 * day }));
    expect(text()).toContain("Keep agents working while your computer sleeps");
  });

  it("shows at most once in 14 days even without Not now", async () => {
    await show(moment({ homeKind: "mac", moment: "gate:dep_1" }));
    expect(text()).toContain("Not now");
    await show(moment({ homeKind: "mac", moment: "gate:dep_2", now: start + day }));
    expect(text()).toBe("");
    await show(moment({ homeKind: "mac", moment: "gate:dep_1", now: start + day }));
    expect(text()).toContain("Not now");
  });

  it("names the sleeping Device and saves the offer for the unreachable Mac Home", async () => {
    const hostClient = new MockHostClient({ latencyMs: 0 });
    try {
      const { machines } = hostClient.getSnapshot();
      const other = machines.find((machine) => !hostsDeployment(machine) && !machine.phoneDisplay)!;
      const tool = withToolStep({
        arguments: { computerId: other.id },
        callId: "call_1",
        createdAt: new Date(start).toISOString(),
        id: "tool_1",
        integration: null,
        isError: true,
        kind: "tool",
        output: { text: JSON.stringify({ error: { code: "computer_asleep" } }) },
        runId: null,
        state: "failed",
        streamText: "",
        tool: null,
      });
      await show(
        <TranscriptComputersContext value={{ hostClient, kept: null, machines }}>
          <AsleepActivityLine tool={tool} />
        </TranscriptComputersContext>,
      );
      expect(text()).toBe(`Couldn’t reach ${other.name}: asleep`);
      expect(store.items.has(cloudSuggestionStorageKey)).toBe(false);
      await show(<GateAsleepLine deploymentId="dep_1" macHome />);
      expect(text()).toContain("Keep agents working while your computer sleeps");
    } finally {
      hostClient.dispose();
    }
  });

  it("never suggests a Cloud Computer while the phone doesn't offer one", async () => {
    offer.on = false;
    try {
      await show(<GateAsleepLine deploymentId="dep_1" macHome />);
      expect(text()).toBe("");
      expect(store.items.size).toBe(0);
    } finally {
      offer.on = true;
    }
  });
});
