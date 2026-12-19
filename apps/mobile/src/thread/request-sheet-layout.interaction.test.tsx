// @vitest-environment happy-dom
import type { SurfaceModel } from "@opensteer/client/host";
import {
  mockBrowserSignInRequest,
  mockCardUseRequest,
  mockPasswordSignInRequest,
} from "@opensteer/client/mock";
import { controlledClientSession } from "@opensteer/client/test-support";
import type { Request } from "@opensteer/core";
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  layoutPhones,
  layoutTextSizes,
  type LayoutPhone,
} from "../../test-support/layout-phones.js";
import {
  inside,
  layout,
  layoutWindow,
  overlaps,
  reachable,
  textElement,
  readingColumn,
  textFaults,
} from "../../test-support/yoga-frames.js";
import { createThreadMutationGate } from "./thread-mutation-gate.js";

/*
 * The saved login and saved card sheets, laid out by React Native's own layout engine on the
 * smallest phone and on iPhone Duo, at the default and the largest text size. On the Duo the
 * walk saw the clock and Wi-Fi of the vertical bar over the credential copy and the card's
 * heading, which also stood twice, once in the bar and once under it. Here the heading is said
 * once, nothing a person reads is under the vertical bar or cut, and the answers are reachable.
 */

const geometry = vi.hoisted(() => ({ insets: { bottom: 0, left: 0, right: 0, top: 0 } }));
/** What the last response came to, when a case says it failed: the sheet's own outcome line. */
const responded = vi.hoisted(() => ({ failure: null as null | { key: string; text: string } }));
vi.mock("./use-request-response.js", async (actual) => {
  const real = await actual<typeof import("./use-request-response.js")>();
  return {
    ...real,
    useRequestResponse: (input: Parameters<typeof real.useRequestResponse>[0]) => {
      const responder = real.useRequestResponse(input);
      if (responded.failure === null) return responder;
      const failure = { ...responded.failure, tone: "danger" as const };
      return { ...responder, session: { ...responder.session, failure } };
    },
  };
});

vi.mock("react-native", async () => ({
  ...(await import("../../test-support/yoga-frames.js")).layoutReactNative,
  BackHandler: { addEventListener: () => ({ remove: () => undefined }) },
}));
vi.mock("react-native-svg", () => ({
  default: () => null,
  Path: () => null,
}));
vi.mock(
  "react-native-reanimated",
  async () => (await import("../../test-support/yoga-frames.js")).layoutReanimated,
);
vi.mock("react-native-safe-area-context", () => ({
  useSafeAreaInsets: () => geometry.insets,
  useSafeAreaFrame: () => ({ height: 0, width: 0, x: 0, y: 0 }),
}));
vi.mock("expo-clipboard", () => ({ setStringAsync: async () => true }));
vi.mock(
  "../platform/attachment-draft-files.js",
  () => import("../../test-support/answer-file-platform.js"),
);
vi.mock("../ui/composer-editor.js", () => import("../ui/composer-editor.fake.js"));
vi.mock("expo-haptics", () => ({
  ImpactFeedbackStyle: { Light: "light", Medium: "medium" },
  NotificationFeedbackType: { Error: "error", Success: "success" },
  impactAsync: async () => undefined,
  notificationAsync: async () => undefined,
  selectionAsync: async () => undefined,
}));
vi.mock("./agent-mark.js", () => ({
  AgentEngine: ({ children }: { readonly children: unknown }) => children,
  AskerMark: () => null,
  threadEngine: () => null,
}));
vi.mock("./password-approval-auth.js", () => ({ authenticatePasswordApproval: async () => true }));
vi.mock("../client/mobile-client.js", () => ({
  operationDetail: (_reason: unknown, fallback: string) => fallback,
}));
vi.mock("../ui/symbol.js", async () => {
  const { View } = (await import("../../test-support/yoga-frames.js")).layoutReactNative;
  return {
    Symbol: (props: { size?: number }) => (
      <View style={{ height: props.size ?? 17, width: props.size ?? 17 }} />
    ),
  };
});
vi.mock("../ui/glass.js", () => ({ GlassSurface: () => null, useLiquidGlass: () => false }));
vi.mock("../markdown/markdown.js", () => ({ Markdown: () => null }));
vi.mock("./waiting-questions.js", () => ({ QuestionCard: () => null }));
vi.mock("../computers/here-device.js", () => ({ useHereDeviceId: () => null }));
vi.mock("../screens/deployment-gate.js", async () =>
  (await import("../../test-support/gate-mocks.js")).deploymentGate(() => null),
);
vi.mock(
  "../ui/route-gate.js",
  async () => (await import("../../test-support/gate-mocks.js")).routeGate,
);
vi.mock("../ui/mobile-client-context.js", () => ({
  useMobileClient: () => ({}),
  useMobileState: () => ({}),
}));
vi.mock("@react-navigation/native", () => ({
  useIsFocused: () => true,
  useNavigation: () => ({ dispatch: () => undefined, goBack: () => undefined }),
}));
vi.mock("./integration-connect-sheet.js", () => ({ IntegrationConnectCard: () => null }));
vi.mock("./composer-menu.js", async () => {
  const { View } = (await import("../../test-support/yoga-frames.js")).layoutReactNative;
  return {
    NativeMenu: (props: { children?: ReactNode; style?: unknown }) => (
      <View style={[{ minHeight: 44, minWidth: 44 }, props.style]}>{props.children}</View>
    ),
  };
});
vi.mock("../ui/ai-sharing.js", () => import("../../test-support/ai-sharing.js"));
vi.mock("../computers/app-mark.js", async () => {
  const { View } = (await import("../../test-support/yoga-frames.js")).layoutReactNative;
  return {
    MacAppIcon: (props: { size: number }) => (
      <View style={{ height: props.size, width: props.size }} />
    ),
  };
});

const { RequestSheetContent } = await import("./request-sheet.js");
const { View } = (await import("../../test-support/yoga-frames.js")).layoutReactNative;

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
const roots: Root[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) act(() => root.unmount());
  document.body.replaceChildren();
  layoutWindow.fontScale = 1;
  responded.failure = null;
});

const card = mockCardUseRequest({ index: 4, site: "https://shop.example.com" });
const login = mockPasswordSignInRequest({ index: 3 });
const named = mockBrowserSignInRequest("https://github.com", 7);
const signIn = { ...named, payload: { ...named.payload, tabId: "mock-tab-2-0" } } as Request;
const tabRows = new Map([["mock-tab-2-0", { tabId: "mock-tab-2-0", kind: "page", usedBy: [] }]]);
const tabs = {
  get: (id: string) => tabRows.get(id),
  rows: tabRows,
  subscribe: () => () => undefined,
};
const reads = {
  card: {
    stage: "card-approval",
    permissionVersion: 7,
    cards: [
      {
        id: "00000000-0000-4000-8000-000000000042",
        revision: 1,
        brand: "Visa",
        lastFour: "4242",
        label: "Preview card",
        expiryMonth: 12,
        expiryYear: 2030,
      },
    ],
  },
  login: {
    stage: "approval",
    permissionVersion: 6,
    accounts: [
      {
        id: "00000000-0000-4000-8000-000000000043",
        revision: 1,
        username: "octocat",
        host: "github.com",
        onPage: false,
        updatedAt: "2026-10-11T09:00:00.000Z",
        label: null,
      },
    ],
  },
} as const;

async function draw(phone: LayoutPhone, fontScale: number, request: Request, read: object) {
  // A sheet reaches the window's sides: the vertical bar is in its own safe area.
  geometry.insets = { ...phone.insets, top: 0 };
  Object.assign(layoutWindow, phone.window, { fontScale });
  const session = controlledClientSession();
  const surface: SurfaceModel = {
    denied: null,
    queued: 0,
    queuedTitle: null,
    request: { ...request, reviewedRevision: "1" },
    textRole: "message",
  };
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  roots.push(root);
  await act(async () =>
    root.render(
      <View style={phone.window}>
        <RequestSheetContent
          canRespond
          canStartResponse={() => true}
          disabledReason={null}
          gate={createThreadMutationGate(null, () => undefined)}
          hostClient={
            {
              connection: session.connection,
              dispatch: async () => undefined,
              getSnapshot: () => ({ machines: [], threads: [], harnesses: [], tabs }),
              getThreadTranscript: () => undefined,
              load: async () => undefined,
              refresh: async () => undefined,
              rpc: {
                "browser.password-sign-in.get": async () => ({ ok: true, data: read }),
                "browser.sources.inspect": async () => ({
                  ok: true,
                  data: { candidates: [], site: "https://github.com" },
                }),
              },
              subscribe: () => () => undefined,
            } as never
          }
          machines={[]}
          onClose={() => undefined}
          onOpenPage={() => undefined}
          reason={false}
          surface={surface}
        />
      </View>,
    ),
  );
  await vi.waitFor(() =>
    expect(container.textContent).toMatch(
      /Expires in|Expired|no longer running|Allow signs|Chrome/u,
    ),
  );
  const frames = await layout(container, phone.window);
  // A layout that never comes to rest is a measure loop: the phone's main thread stays busy.
  expect(frames.settled, "the layout never comes to rest").toBe(true);
  expect(
    textFaults(frames, { column: readingColumn(phone) }),
    "a text a person reads is broken or cut",
  ).toEqual([]);
  return { container, frames };
}

const sheets = [
  {
    kind: "card",
    request: card,
    read: reads.card,
    heading: "Use a saved card on shop.example.com?",
    copy: "It isn't handed to the agent",
  },
  {
    kind: "login",
    request: login,
    read: reads.login,
    heading: "Sign in to github.com",
    copy: "It isn't handed to the agent",
  },
] as const;

/*
 * The named sign-in the walk opened its page from: at the largest text size, "Open the page"
 * hung the phone. Its sheet comes to rest, says its title once, and its link is reachable.
 */
describe("a sign-in that names its tab", () => {
  for (const phone of layoutPhones)
    for (const fontScale of layoutTextSizes)
      it(`comes to rest with its link in reach on ${phone.name} at text size ${fontScale}`, async () => {
        const { container, frames } = await draw(phone, fontScale, signIn, reads.login);
        expect(container.textContent!.split("Sign in to github.com").length - 1).toBe(1);
        const link = container.querySelector('[aria-label="Open the page"]');
        if (!link) throw new Error(`No Open the page: ${container.textContent}`);
        expect(reachable(frames, link, phone.window), "Open the page can't be reached").toBe(true);
        expect(frames.frame(link).height).toBeGreaterThanOrEqual(43.5);
        expect(frames.cut(textElement(container, "Open the page"))).toBe(false);
      });
});

describe("the saved login and card sheets", () => {
  for (const sheet of sheets)
    for (const phone of layoutPhones)
      for (const fontScale of layoutTextSizes)
        it(`read whole on ${phone.name} at text size ${fontScale}: ${sheet.kind}`, async () => {
          const { container, frames } = await draw(phone, fontScale, sheet.request, sheet.read);
          const bar = {
            height: phone.window.height,
            width: phone.insets.right,
            x: phone.window.width - phone.insets.right,
            y: 0,
          };
          // Its heading, once.
          expect(container.textContent!.split(sheet.heading).length - 1).toBe(1);
          for (const words of [sheet.heading, sheet.copy, "Expires in"]) {
            const text = textElement(container, words);
            expect(frames.cut(text), `"${words}" is cut`).toBe(false);
            if (phone.insets.right > 0)
              expect(overlaps(frames.frame(text), bar), `the vertical bar covers "${words}"`).toBe(
                false,
              );
            expect(reachable(frames, text, phone.window), `"${words}" can't be reached`).toBe(true);
          }
          const decline = [...container.querySelectorAll("[data-pressable]")].find((control) =>
            /Don.t Allow|Not now/u.test(control.textContent ?? ""),
          );
          if (!decline) throw new Error(`No Not now: ${container.textContent}`);
          expect(frames.frame(decline).height).toBeGreaterThanOrEqual(43.5);
          expect(reachable(frames, decline, phone.window), "Not now can't be reached").toBe(true);
          // The sheets' one bar: its name whole, one Close at full size, clear of the vertical
          // bar and of the heading under it.
          const closes = container.querySelectorAll('[aria-label="Close"]');
          expect(closes).toHaveLength(1);
          const close = frames.frame(closes[0]!);
          expect(Math.min(close.width, close.height)).toBeGreaterThanOrEqual(44);
          if (phone.insets.right > 0)
            expect(overlaps(close, bar), "the vertical bar covers Close").toBe(false);
          expect(frames.cut(textElement(container, "Request"))).toBe(false);
          expect(
            overlaps(close, frames.frame(textElement(container, sheet.heading))),
            "Close covers the heading",
          ).toBe(false);
        });
});

describe("a response that didn't go through, on the sheet", () => {
  const sentence = "Couldn't use the saved card. Check that this phone is online, then try again.";
  for (const phone of layoutPhones)
    for (const fontScale of layoutTextSizes)
      it(`says so whole on ${phone.name} at text size ${fontScale}`, async () => {
        responded.failure = { key: "use-failed", text: sentence };
        const { container, frames } = await draw(phone, fontScale, card, reads.card);
        const text = textElement(container, sentence);
        expect(frames.cut(text), "the failure is cut").toBe(false);
        expect(frames.shown(text), "the failure is cut").toBe(sentence);
        if (phone.insets.right > 0)
          expect(
            overlaps(frames.frame(text), {
              height: phone.window.height,
              width: phone.insets.right,
              x: phone.window.width - phone.insets.right,
              y: 0,
            }),
            "the vertical bar covers the failure",
          ).toBe(false);
        expect(reachable(frames, text, phone.window), "the failure can't be reached").toBe(true);
      });
});

/*
 * Allowing a Mac app reviews what it may do first, as a step of the Request sheet rather than a
 * sheet over it. Its bar holds Back to the Request and the sheet's one Close, and its answers
 * stay where the list can bring them, at both of the sheet's heights.
 */
describe("a Mac app's review, a step of the sheet", () => {
  const studio = "dev_00000000-0000-4000-8000-000000000001";
  const request = {
    ...login,
    kind: "computer.app.access",
    payload: {
      access: "read-write",
      app: { bundleId: "com.apple.Notes", displayName: "Notes", teamId: null },
      definitionId: "macos-app",
      deviceId: studio,
      kind: "computer.app.access",
      reason: "Move the plan into Notes",
      setupRequestId: "00000000-0000-4000-8000-000000000003",
    },
    presentation: {
      detail: "Move the plan into Notes",
      kind: "external",
      subject: { id: studio, kind: "machine" },
      title: "Wants to use Notes on Studio",
    },
  } as unknown as Request;

  for (const phone of layoutPhones)
    for (const fontScale of layoutTextSizes)
      for (const detent of [0.6, 0.95])
        it(`keeps its answers in reach on ${phone.name} at text size ${fontScale}, ${detent * 100}% tall`, async () => {
          geometry.insets = { ...phone.insets, top: 0 };
          Object.assign(layoutWindow, phone.window, { fontScale });
          const window = {
            height: Math.round(phone.window.height * detent),
            width: phone.window.width,
          };
          const session = controlledClientSession();
          const container = document.createElement("div");
          document.body.append(container);
          const root = createRoot(container);
          roots.push(root);
          await act(async () =>
            root.render(
              <View style={window}>
                <RequestSheetContent
                  canRespond
                  canStartResponse={() => true}
                  disabledReason={null}
                  gate={createThreadMutationGate(null, () => undefined)}
                  hostClient={
                    {
                      connection: session.connection,
                      dispatch: async () => undefined,
                      getSnapshot: () => ({
                        machines: [],
                        threads: [],
                        harnesses: [],
                        tabs,
                        user: { id: "owner" },
                      }),
                      getThreadTranscript: () => undefined,
                      load: async () => undefined,
                      refresh: async () => undefined,
                      rpc: {
                        "integration.computer.setup.review": async () => ({
                          ok: true,
                          data: {
                            request: {
                              id: "00000000-0000-4000-8000-000000000003",
                              definitionId: "macos-app",
                              kind: "app",
                              access: "read-write",
                              app: {
                                bundleId: "com.apple.Notes",
                                displayName: "Notes",
                                teamId: null,
                              },
                            },
                            app: null,
                          },
                        }),
                      },
                      subscribe: () => () => undefined,
                    } as never
                  }
                  machines={[]}
                  onClose={() => undefined}
                  reason={false}
                  surface={{
                    denied: null,
                    queued: 0,
                    queuedTitle: null,
                    request: { ...request, reviewedRevision: "1" },
                    textRole: "message",
                  }}
                />
              </View>,
            ),
          );
          const allow = () =>
            [...container.querySelectorAll<HTMLElement>("[data-pressable]")].find(
              (control) => control.textContent === "Always allow",
            );
          await vi.waitFor(() => expect(allow()).toBeDefined());
          await act(async () => allow()!.click());
          await vi.waitFor(() => expect(container.textContent).toContain("Not now"));
          const frames = await layout(container, window);
          expect(frames.settled, "the layout never comes to rest").toBe(true);
          expect(
            textFaults(frames, { column: readingColumn(phone) }),
            "a text a person reads is broken or cut",
          ).toEqual([]);
          const side = {
            height: window.height,
            width: phone.window.width - phone.insets.left - phone.insets.right,
            x: phone.insets.left,
            y: 0,
          };
          const closes = container.querySelectorAll('[aria-label="Close"]');
          const backs = container.querySelectorAll('[aria-label="Back"]');
          expect(closes).toHaveLength(1);
          expect(backs).toHaveLength(1);
          for (const control of [closes[0]!, backs[0]!]) {
            const frame = frames.frame(control);
            expect(Math.min(frame.width, frame.height)).toBeGreaterThanOrEqual(44);
            expect(inside(frame, side), "a bar control is past the sheet's side").toBe(true);
          }
          for (const label of ["Not now", "Always allow"]) {
            const answer = [...container.querySelectorAll("[data-pressable]")].find(
              (control) => control.textContent === label,
            )!;
            expect(frames.frame(answer).height).toBeGreaterThanOrEqual(43.5);
            expect(reachable(frames, answer, window), `${label} can't be reached`).toBe(true);
            const frame = frames.frame(answer);
            expect(
              frame.x >= side.x - 0.5 && frame.x + frame.width <= side.x + side.width + 0.5,
              `${label} is past the sheet's side`,
            ).toBe(true);
          }
        });
});
