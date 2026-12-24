import { requestDecision, threadPlacementOptions } from "@opensteer/client/host";
// @vitest-environment happy-dom
import { controlledClientSession } from "@opensteer/client/test-support";
import { DeviceIdSchema } from "@opensteer/core";
import { authenticateAsync } from "expo-local-authentication";
import { authorizeAiSharing } from "../ui/ai-sharing.js";

import type { SurfaceModel } from "@opensteer/client/host";
import {
  createId,
  UserIdSchema,
  WaitingRequestSchema,
  RequestSchema,
  type DeviceNeed,
  type Request,
} from "@opensteer/core";
import type { MachineSummary } from "@opensteer/protocol";
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  MockHostClient,
  mockAgentOperationRequestId,
  mockCardUseRequest,
  mockConnectedAgents,
} from "@opensteer/client/mock";
import { createThreadMutationGate, type ThreadMutationGate } from "./thread-mutation-gate.js";
import { addressValue, addressWords } from "../ui/address-words.js";
import { aiSharingTestPermission } from "../../test-support/ai-sharing.js";

vi.mock("./agent-mark.js", () => ({
  AgentEngine: ({ children }: { readonly children: unknown }) => children,
  AskerMark: () => null,
  threadEngine: () => null,
}));
vi.mock("expo-local-authentication", () => ({ authenticateAsync: vi.fn() }));
vi.mock(
  "../ui/action-line.js",
  async () => (await import("../../test-support/action-line-mocks.js")).actionLine,
);
vi.mock(
  "../ui/placeholder.js",
  async () => (await import("../../test-support/action-line-mocks.js")).placeholder,
);
vi.mock(
  "../platform/attachment-draft-files.js",
  () => import("../../test-support/answer-file-platform.js"),
);
vi.mock("../ui/composer-editor.js", () => import("../ui/composer-editor.fake.js"));
vi.mock("expo-haptics", () => ({
  ImpactFeedbackStyle: { Medium: "medium" },
  NotificationFeedbackType: { Error: "error", Success: "success" },
  impactAsync: vi.fn(async () => undefined),
  notificationAsync: vi.fn(async () => undefined),
  selectionAsync: vi.fn(async () => undefined),
}));
/** Android's back, as the sheet registers it: the last one added answers first. */
const hardwareBack = vi.hoisted(() => ({
  handlers: new Set<() => boolean>(),
  press(): boolean {
    return [...this.handlers].reverse().some((handler) => handler());
  },
}));
vi.mock("react-native", () => ({
  Modal: ({ children, visible }: { children?: ReactNode; visible?: boolean }) =>
    visible ? <div data-modal="">{children}</div> : null,
  ScrollView: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
  Alert: { alert: vi.fn() },
  Platform: { OS: "ios", Version: "26" },
  AccessibilityInfo: { announceForAccessibility: vi.fn(async () => undefined) },
  ActivityIndicator: () => <span>Sending…</span>,
  AppState: { addEventListener: () => ({ remove: () => undefined }), currentState: "active" },
  BackHandler: {
    addEventListener: (_event: string, handler: () => boolean) => {
      hardwareBack.handlers.add(handler);
      return { remove: () => hardwareBack.handlers.delete(handler) };
    },
  },
  Keyboard: { dismiss: vi.fn() },
  // An answered question's view sizes itself to the window.
  useWindowDimensions: () => ({ fontScale: 1, height: 844, scale: 3, width: 390 }),
  Pressable: ({
    accessibilityLabel,
    children,
    disabled,
    onPress,
  }: {
    accessibilityLabel?: string;
    children?: ReactNode | ((state: { pressed: boolean }) => ReactNode);
    disabled?: boolean;
    onPress?: () => void;
  }) => (
    <button aria-label={accessibilityLabel} disabled={disabled} onClick={onPress}>
      {typeof children === "function" ? children({ pressed: false }) : children}
    </button>
  ),
  StyleSheet: { create: (styles: object) => styles, hairlineWidth: 1 },
  Text: ({
    children,
    style,
  }: {
    children?: ReactNode;
    style?: { fontWeight?: "700"; fontStyle?: "italic"; fontFamily?: string };
  }) => <span style={style}>{children}</span>,
  TextInput: ({
    onChangeText,
    ...props
  }: {
    onChangeText?: (value: string) => void;
    [key: string]: unknown;
  }) => <input {...props} onChange={(event) => onChangeText?.(event.target.value)} />,
  View: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
}));
vi.mock("../client/mobile-client.js", () => ({
  operationDetail: (_reason: unknown, fallback: string) => fallback,
}));
vi.mock("../ui/primitives.js", () => ({
  AppText: ({ children }: { children?: ReactNode }) => <span>{children}</span>,
  Chip: ({
    accessibilityLabel,
    disabled,
    label,
    onPress,
  }: {
    accessibilityLabel: string;
    disabled?: boolean;
    label: string;
    onPress: () => void;
  }) => (
    <button aria-label={accessibilityLabel} disabled={disabled} onClick={onPress}>
      {label}
    </button>
  ),
  Notice: ({
    action,
    detail,
    title,
  }: {
    action?: { label: string; onPress: () => void };
    detail: string;
    title: string;
  }) => (
    <div>
      <strong>{title}</strong>
      <p>{detail}</p>
      {action === undefined ? null : <button onClick={action.onPress}>{action.label}</button>}
    </div>
  ),
  PrimaryButton: ({
    busy,
    disabled,
    label,
    onPress,
  }: {
    busy?: boolean;
    disabled?: boolean;
    label: string;
    onPress: () => void;
  }) => (
    <button disabled={disabled || busy} onClick={onPress}>
      {busy ? "Sending…" : label}
    </button>
  ),
  RowGroup: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
  SectionLabel: ({ children }: { children: string }) => <h3>{children}</h3>,
  SecondaryButton: ({
    accessibilityLabel,
    busy,
    disabled,
    label,
    onPress,
  }: {
    accessibilityLabel?: string;
    busy?: boolean;
    disabled?: boolean;
    label: string;
    onPress: () => void;
  }) => (
    <button aria-label={accessibilityLabel} disabled={disabled || busy} onClick={onPress}>
      {busy ? "Sending…" : label}
    </button>
  ),
  StatusDot: () => null,
  monoFontFamily: "monospace",
}));
vi.mock("../ui/sheet.js", () => ({
  Sheet: ({
    children,
    onClose,
    open,
  }: {
    children?: ReactNode;
    onClose: () => void;
    open: boolean;
  }) =>
    open ? (
      <div data-modal="">
        <button onClick={onClose}>Close sheet</button>
        {children}
      </div>
    ) : null,
}));
vi.mock("../ui/symbol.js", () => ({ Symbol: () => null }));
vi.mock("../markdown/markdown.js", () => ({
  Markdown: ({ text }: { text: string }) => <p>{text}</p>,
}));
// A question opens as its card, which question.interaction.test.tsx covers.
vi.mock("./waiting-questions.js", () => ({
  QuestionCard: ({
    onSignIn,
    surface,
  }: {
    onSignIn: (input: unknown) => void;
    surface: SurfaceModel;
  }) => (
    <button
      onClick={() =>
        onSignIn({
          ...surface.request.command?.command,
          title: "Sign in to Muse",
          whereLabel: "Mac",
        })
      }
    >
      Sign in
    </button>
  ),
}));
vi.mock("../screens/account-sign-in-sheet.js", () => ({
  AccountSignInSheet: () => <div>Nested modal</div>,
  AccountSignInAside: () => null,
  AccountSignInStep: ({
    title,
    onClose,
    onDone,
    onShowTab,
  }: {
    title: string;
    onClose: () => void;
    onDone: (result: { accountLabel: string }) => void;
    onShowTab?: unknown;
  }) => (
    <>
      <button data-browser={!!onShowTab} onClick={onClose}>
        {title}
      </button>
      <button onClick={() => onDone({ accountLabel: "Second account" })}>Finish sign-in</button>
    </>
  ),
}));
vi.mock("../computers/here-device.js", () => ({ useHereDeviceId: () => null }));
vi.mock("../ui/sheet-bar.js", () => import("../../test-support/sheet-bar-mock.js"));
vi.mock("react-native-safe-area-context", () => ({
  useSafeAreaInsets: () => ({ bottom: 0, left: 0, right: 0, top: 0 }),
}));
vi.mock("../screens/deployment-gate.js", async () =>
  (await import("../../test-support/gate-mocks.js")).deploymentGate(() => null),
);
vi.mock(
  "../ui/route-gate.js",
  async () => (await import("../../test-support/gate-mocks.js")).routeGate,
);
vi.mock("../ui/mobile-client-context.js", () => {
  const useMobileState = vi.fn();
  return {
    useMobileClient: vi.fn(),
    useMobileSelector: (select: (state: unknown) => unknown) => select(useMobileState()),
    useMobileState,
  };
});
vi.mock("@react-navigation/native", () => ({
  StackActions: {
    push: (name: string, params: object) => ({ payload: { name, params }, type: "PUSH" }),
  },
  useIsFocused: () => true,
  useNavigation: vi.fn(),
}));
vi.mock("./integration-connect-sheet.js", () => ({
  IntegrationConnectCard: () => <span>Inline Connect card</span>,
}));
vi.mock("./composer-menu.js", () => ({
  NativeMenu: (props: {
    options: readonly { id: string; label: string; onPress: () => void }[];
  }) => (
    <div>
      {props.options.map((option) => (
        <button key={option.id} onClick={option.onPress}>
          {option.label}
        </button>
      ))}
    </div>
  ),
}));

const { RequestSheetContent, RequestSheetScreen } = await import("./request-sheet.js");
const { useMobileClient, useMobileState } = await import("../ui/mobile-client-context.js");
const { useNavigation } = await import("@react-navigation/native");
const { resetRequestSessionsForTests } = await import("./request-session.js");

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
const roots: Root[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) act(() => root.unmount());
  document.body.replaceChildren();
  resetRequestSessionsForTests();
  vi.mocked(authenticateAsync).mockClear();
});

/*
 * How a saved-password sign-in Request could mislead on a phone:
 * - it falls through to "Answer this on a computer" instead of naming the Mac
 *   where the sign-in waits, or calls that Mac "this Mac";
 * - it offers anything but Not now, or the privacy line does not name the site;
 * - Not now sends `request.respond`, which the Host refuses for this kind;
 * - a retried decline mints a second idempotency key;
 * - the agent's reason is shown twice, or unlabelled as if Opensteer said it.
 */
describe("RequestSheetContent computer owner approvals", () => {
  it.each(["macos-app", "android-phone", "iphone-screen"] as const)(
    "reviews %s from the phone and sends the owner command",
    async (definitionId) => {
      const request = computerAppRequest();
      if (request.payload.kind !== "computer.app.access") throw new Error("Expected app request");
      request.payload.definitionId = definitionId;
      if (definitionId !== "macos-app") request.payload.app = null;
      if (definitionId === "iphone-screen")
        request.payload.deviceId = DeviceIdSchema.parse("dev_00000000-0000-4000-8000-000000000004");
      const dispatch = vi.fn(async (command: { type: string }) => ({ type: command.type }));
      const review = computerAppReview(request);
      await render(surface(request), dispatch, {
        review,
        machines: [studio],
      });
      expect(review).not.toHaveBeenCalled();
      await click("Always allow");
      if (definitionId === "macos-app") {
        expect(review).toHaveBeenCalledOnce();
        // Nothing is presented over a sheet: the review is a step of this one, under its bar,
        // with Back to the Request and the sheet's one Close.
        expect(document.querySelectorAll("[data-modal]")).toHaveLength(0);
        expect(document.querySelectorAll('[data-testid="sheet-bar"]')).toHaveLength(1);
        expect(document.querySelector('[data-testid="sheet-bar"] [aria-label="Back"]')).not.toBe(
          null,
        );
        expect(document.querySelectorAll('[aria-label="Close"]')).toHaveLength(1);
        expect(text()).toContain("Not now");
        await click("Always allow");
        expect(dispatch).toHaveBeenCalledWith(
          expect.objectContaining({
            type: "integration.computer.setup.respond",
            decision: "allow",
          }),
        );
        expect(dispatch).not.toHaveBeenCalledWith(
          expect.objectContaining({ type: "integration.computer.setup.set" }),
        );
      } else {
        expect(review).not.toHaveBeenCalled();
        expect(dispatch).toHaveBeenCalledWith(
          expect.objectContaining({
            type: "integration.computer.setup.set",
            input: {
              kind: "app",
              app: null,
              access: request.payload.access,
              definitionId,
              deviceId: request.payload.deviceId,
            },
          }),
        );
      }
      expect(document.querySelector("[data-modal]")).toBeNull();
    },
  );

  it.each(["the bar's Back", "Android's back"] as const)(
    "returns from a Mac app review to the Request with %s, answering nothing",
    async (way) => {
      const request = computerAppRequest();
      const dispatch = vi.fn(async (command: { type: string }) => ({ type: command.type }));
      const review = computerAppReview(request);
      await render(surface(request), dispatch, { review });
      await click("Always allow");
      expect(text()).toContain("Allow macos-app?");
      if (way === "the bar's Back") await click("Back");
      else
        await act(async () => {
          expect(hardwareBack.press()).toBe(true);
          await Promise.resolve();
        });
      // The Request again, under its own bar, and its Allow opens a fresh review.
      expect(text()).not.toContain("Allow macos-app?");
      expect(document.querySelector('[data-testid="sheet-bar"] [aria-label="Back"]')).toBeNull();
      expect(hardwareBack.handlers.size).toBe(0);
      expect(button("Always allow").disabled).toBe(false);
      await click("Always allow");
      expect(review).toHaveBeenCalledTimes(2);
      expect(dispatch).not.toHaveBeenCalled();
      expect(document.querySelector("[data-modal]")).toBeNull();
    },
  );

  it("ends a Mac app review when its sheet closes, so Allow works again", async () => {
    const request = computerAppRequest();
    const dispatch = vi.fn(async (command: { type: string }) => ({ type: command.type }));
    const review = computerAppReview(request);
    await render(surface(request), dispatch, { review });
    await click("Always allow");
    await closeAndReopen();
    expect(document.querySelector("[data-modal]")).toBeNull();
    await click("Always allow");
    expect(review).toHaveBeenCalledTimes(2);
    expect(dispatch).not.toHaveBeenCalled();
  });

  it("lets a review closed mid-answer reopen without sending a second answer", async () => {
    const request = computerAppRequest();
    let fail: ((error: Error) => void) | undefined;
    const dispatch = vi.fn(
      () =>
        new Promise((_, reject) => {
          fail = reject;
        }),
    );
    const review = computerAppReview(request);
    await render(surface(request), dispatch, { review });
    await click("Always allow");
    await click("Always allow");
    await closeAndReopen();
    await click("Always allow");
    expect(review).toHaveBeenCalledTimes(2);
    expect(button("Always allow").disabled).toBe(true);
    await act(async () => fail?.(new Error("offline")));
    await click("Always allow");
    expect(dispatch).toHaveBeenCalledTimes(2);
    // An answer on its way outlives its sheet, so this one has to finish too.
    await act(async () => fail?.(new Error("offline")));
  });

  it("settles a reopened review when the answer sent before closing lands", async () => {
    const request = computerAppRequest();
    let land: ((value: { type: string }) => void) | undefined;
    const dispatch = vi.fn(
      () =>
        new Promise((resolve) => {
          land = resolve;
        }),
    );
    await render(surface(request), dispatch, { review: computerAppReview(request) });
    await click("Always allow");
    await click("Always allow");
    await closeAndReopen();
    await click("Always allow");
    await act(async () => land?.({ type: "integration.computer.setup.respond" }));
    expect(document.querySelector("[data-modal]")).toBeNull();
    expect(dispatch).toHaveBeenCalledOnce();
  });

  it("closes quietly while the review is still loading", async () => {
    const request = computerAppRequest();
    const review = vi.fn(
      (_input: unknown, call?: { signal?: AbortSignal }) =>
        new Promise((_, reject) => {
          call?.signal?.addEventListener("abort", () => reject(new Error("aborted")));
        }),
    );
    await render(surface(request), vi.fn(), { review });
    await click("Always allow");
    await closeAndReopen();
    expect(text()).not.toContain("Couldn't confirm your answer was sent.");
    expect(button("Always allow").disabled).toBe(false);
  });
});

function computerAppReview(request: Request): ReturnType<typeof vi.fn> {
  if (request.payload.kind !== "computer.app.access") throw new Error("Expected app request");
  const { definitionId, setupRequestId } = request.payload;
  return vi.fn(async () => ({
    ok: true,
    data: {
      request: { id: setupRequestId, definitionId, kind: "app", access: "read-write", app: null },
      app: null,
    },
  }));
}

describe("saved card consent", () => {
  it.each(["allow", "cancel", "settled"] as const)(
    "sends only a current, explicit card approval without a device prompt (%s)",
    async (mode) => {
      const request = mockCardUseRequest();
      const sharing = Promise.withResolvers<boolean>();
      if (mode !== "allow") vi.mocked(authorizeAiSharing).mockReturnValueOnce(sharing.promise);
      const dispatch = vi.fn(async () => ({
        type: "browser.password-sign-in.respond",
        status: "fulfilled",
      }));
      const passwordRead = vi.fn(async () => ({
        ok: true,
        data: {
          stage: "card-approval",
          permissionVersion: 7,
          cards: [
            {
              id: "00000000-0000-4000-8000-000000000042",
              revision: 2,
              brand: "Visa",
              lastFour: "4242",
              label: null,
              expiryMonth: 12,
              expiryYear: 2030,
            },
          ],
        },
      }));
      await render(surface(request), dispatch, { passwordRead });
      expect(text()).not.toContain("Sign in to");
      expect(text()).not.toContain("from now on");
      expect(dispatch).not.toHaveBeenCalled();
      await click("Allow");
      if (mode === "settled")
        await render(
          surface(
            RequestSchema.parse({
              ...request,
              status: "declined",
              resolvedAt: new Date().toISOString(),
              resolvedBy: request.requestedBy,
              response: { kind: "external", value: { decision: "declined" } },
            }),
          ),
          dispatch,
          { passwordRead, root: roots.at(-1)! },
        );
      if (mode !== "allow") await act(async () => sharing.resolve(mode !== "cancel"));
      expect(authenticateAsync).not.toHaveBeenCalled();
      if (mode === "allow")
        expect(dispatch).toHaveBeenCalledExactlyOnceWith(
          expect.objectContaining({
            type: "browser.password-sign-in.respond",
            requestId: request.id,
            expectedRevision: reviewedRevision,
            decision: {
              kind: "approve-card",
              cardId: "00000000-0000-4000-8000-000000000042",
              revision: 2,
              permissionVersion: 7,
            },
          }),
        );
      else expect(dispatch).not.toHaveBeenCalled();
    },
  );
});

/*
 * A sign-in or card use the Home says is gone has no time left on it: the sheet never says it
 * is "no longer running" beside "Expires in 14 minutes". While it still runs, it says how long.
 */
describe("a saved login or card that is no longer running", () => {
  const approval = {
    login: { stage: "approval", permissionVersion: 6, accounts: [] },
    card: { stage: "card-approval", permissionVersion: 7, cards: [] },
  } as const;
  const gone = {
    login: "This sign-in is no longer running.",
    card: "This card use is no longer running.",
  } as const;
  const requestOf = (kind: "login" | "card"): Request =>
    kind === "login"
      ? passwordSignInRequest()
      : mockCardUseRequest({ site: "https://shop.example.com" });

  it.each(["login", "card"] as const)("says only that a gone %s has ended", async (kind) => {
    const passwordRead = vi.fn(async () => ({ ok: true, data: { stage: "gone" } }));
    await render(surface(requestOf(kind)), vi.fn(), { passwordRead });
    await vi.waitFor(() => expect(text()).toContain(gone[kind]));
    expect(text()).not.toMatch(/Expires in/u);
    // Nor a deadline it no longer has.
    expect(text()).not.toMatch(/can use it on \S+ until/u);
  });

  it("names a saved card's request once, however long its title", async () => {
    const passwordRead = vi.fn(async () => ({ ok: true, data: approval.card }));
    await render(surface(requestOf("card")), vi.fn(), { passwordRead });
    await vi.waitFor(() => expect(passwordRead).toHaveBeenCalled());
    expect(text().split("Use a saved card on shop.example.com?").length - 1).toBe(1);
  });

  it.each(["login", "card"] as const)("says how long a running %s has left", async (kind) => {
    const passwordRead = vi.fn(async () => ({ ok: true, data: approval[kind] }));
    await render(surface(requestOf(kind)), vi.fn(), { passwordRead });
    await vi.waitFor(() => expect(passwordRead).toHaveBeenCalled());
    expect(text()).toMatch(/Expires in \d+ minutes/u);
    expect(text()).not.toContain(gone[kind]);
  });
});

/*
 * A Request answered in a page, such as signing in to a site, offers that page one tap away:
 * the tab the Request names while the tab list still holds it, and nothing once it is gone.
 */
describe("Open the page, from a Request that names its tab", () => {
  const named = "mock-tab-2-0";
  const tabsWith = (rows: readonly { tabId: string; kind: string }[]) => {
    const byId = new Map(rows.map((row) => [row.tabId, { usedBy: [], ...row }]));
    return { get: (id: string) => byId.get(id), rows: byId, subscribe: () => () => undefined };
  };
  const namingRequest = (): Request =>
    ({
      ...signInRequest(),
      payload: { ...signInRequest().payload, tabId: named },
    }) as Request;

  it("opens the Request's own tab while it is there", async () => {
    const onOpenPage = vi.fn();
    await render(surface(namingRequest()), vi.fn(), {
      inspect: vi.fn(async () => inspection([])),
      onOpenPage,
      snapshot: { tabs: tabsWith([{ tabId: named, kind: "page" }]) },
    });
    await click("Open the page");
    expect(onOpenPage).toHaveBeenCalledExactlyOnceWith(named);
  });

  it("offers nothing once that tab is gone, not another page of the task", async () => {
    await render(surface(namingRequest()), vi.fn(), {
      inspect: vi.fn(async () => inspection([])),
      onOpenPage: vi.fn(),
      snapshot: { tabs: tabsWith([{ tabId: "mock-tab-1-0", kind: "page" }]) },
    });
    expect(text()).toContain("Sign in to github.com");
    expect(text()).not.toContain("Open the page");
  });
});

describe("RequestSheetContent saved-password sign-ins", () => {
  it("names the Mac where it waits and declines with its own command", async () => {
    let answer: ((value: unknown) => void) | undefined;
    const dispatch = vi.fn(
      () =>
        new Promise((resolve) => {
          answer = resolve;
        }),
    );
    // A sign-in still running: one the Home says is gone has no time left to show.
    const passwordRead = vi.fn(async () => ({
      ok: true,
      data: {
        stage: "approval",
        permissionVersion: 6,
        accounts: [
          {
            id: "00000000-0000-4000-8000-000000000001",
            revision: 1,
            username: "person@example.com",
            host: "github.com",
            onPage: false,
            updatedAt: new Date().toISOString(),
            label: null,
          },
        ],
      },
    }));
    await render(surface(passwordSignInRequest()), dispatch, { passwordRead });
    expect(text()).toContain("Sign in to github.com");

    expect(text()).toContain("Sign in to github.com");
    expect(text()).toContain(
      "Opensteer fills your saved login on github.com, and in apps on your devices, like your phone, for Opensteer and connected agents you allow. It isn't handed to the agent, but an agent working in that page can read it, and a tricked agent could reveal it.",
    );
    expect(text()).toContain("Agent’s reason");
    // A phone keeps no passwords: the sign-in names the Mac whose saved login it uses.
    expect(text()).toContain("Saved on Studio");
    expect(text().split("Open the pull request").length - 1).toBe(1);
    expect(text()).toMatch(/Expires in \d+ minutes/u);
    expect(text()).not.toContain("this Mac");
    expect(text()).not.toContain("Answer this on a computer");

    await click("Not now");
    expect(dispatch).toHaveBeenCalledExactlyOnceWith({
      idempotencyKey: expect.any(String),
      expectedRevision: reviewedRevision,
      requestId: passwordSignInRequest().id,
      type: "browser.password-sign-in.respond",
      decision: { kind: "decline" },
    });
    // Its own busy state: the decline control is the one that says Sending….
    expect(button("Sending…").disabled).toBe(true);
    await act(async () =>
      answer?.({ status: "declined", type: "browser.password-sign-in.respond" }),
    );
  });

  it.each([
    [
      "login",
      { stage: "approval", permissionVersion: 6, accounts: [] },
      "Nothing saved for github.com on Studio.",
      "Add a login for github.com in Passwords on Studio, then ask the agent again.",
    ],
    [
      "card",
      { stage: "card-approval", permissionVersion: 7, cards: [] },
      "No saved card on Studio.",
      "Add a card in Passwords on Studio, then ask the agent again.",
    ],
  ] as const)(
    "says plainly when the Mac has no saved %s, and offers only Not now",
    async (kind, data, nothing, add) => {
      const dispatch = vi.fn(async () => ({
        type: "browser.password-sign-in.respond",
        status: "declined",
      }));
      const passwordRead = vi.fn(async () => ({ ok: true, data }));
      const request = passwordSignInRequest();
      await render(
        surface(
          kind === "card"
            ? ({ ...request, payload: { ...request.payload, credential: "card" } } as Request)
            : request,
        ),
        dispatch,
        { passwordRead },
      );
      await vi.waitFor(() => expect(text()).toContain(nothing));
      expect(text()).toContain(add);
      // Nothing here is saved, so nothing promises to fill or names where it is saved.
      expect(text()).not.toContain("Saved on Studio");
      expect(text()).not.toContain("Opensteer fills your saved");
      expect(text()).not.toContain("Allow");
      expect(text()).not.toContain("Only this time");
      await click("Not now");
      expect(dispatch).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({
          type: "browser.password-sign-in.respond",
          decision: { kind: "decline" },
        }),
      );
    },
  );

  it.each([
    ["Only this time", false],
    ["Allow", true],
  ] as const)("sends the pinned login on %s without a device prompt", async (label, remember) => {
    const account = {
      id: "00000000-0000-4000-8000-000000000001",
      revision: 7,
      username: "person@example.com",
      host: "github.com",
      onPage: false,
      updatedAt: new Date().toISOString(),
      label: null,
    };
    const dispatch = vi.fn(async () => ({
      type: "browser.password-sign-in.respond",
      status: "fulfilled",
    }));
    const passwordRead = vi.fn(async () => ({
      ok: true,
      data: { stage: "approval", permissionVersion: 6, accounts: [account] },
    }));
    const request = passwordSignInRequest();
    await render(surface(request), dispatch, { passwordRead });
    expect(text()).toContain("Allow lets your agents sign in as person@example.com from now on.");
    expect(dispatch).not.toHaveBeenCalled();
    await click(label);
    expect(authenticateAsync).not.toHaveBeenCalled();
    expect(dispatch).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        type: "browser.password-sign-in.respond",
        requestId: request.id,
        expectedRevision: reviewedRevision,
        decision: {
          kind: "approve",
          loginId: account.id,
          revision: 7,
          remember,
          permissionVersion: 6,
        },
      }),
    );
    expect(passwordRead).toHaveBeenCalledTimes(1);
  });

  it("offers only Allow when a connected agent asks for a saved login", async () => {
    const dispatch = vi.fn(async () => ({
      type: "browser.password-sign-in.respond",
      status: "fulfilled",
    }));
    const passwordRead = vi.fn(async () => ({
      ok: true,
      data: {
        stage: "approval",
        permissionVersion: 6,
        accounts: [
          {
            id: "00000000-0000-4000-8000-000000000001",
            revision: 7,
            username: "person@example.com",
            host: "github.com",
            onPage: false,
            updatedAt: new Date().toISOString(),
            label: null,
          },
        ],
      },
    }));
    const request = {
      ...passwordSignInRequest(),
      originatingThreadId: null,
      originatingConnectionId: createId("agentConnection"),
    };
    await render(surface(request), dispatch, { passwordRead });
    expect(text()).not.toContain("from now on");
    await click("Allow");
    expect(dispatch).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        decision: expect.objectContaining({ kind: "approve", remember: false }),
      }),
    );
  });

  it.each([false, true])(
    "keeps account host groups and page matches (onPage=%s)",
    async (onPage) => {
      const accounts = ["github.com", "enterprise.github.com", "login.github.com"].map(
        (host, index) => ({
          id: `00000000-0000-4000-8000-00000000000${index + 1}`,
          revision: index + 1,
          username: "same@example.com",
          host,
          onPage: onPage && index === 0,
          updatedAt: new Date().toISOString(),
          label: null,
        }),
      );
      const passwordRead = vi.fn(async () => ({
        ok: true,
        data: { stage: "approval", permissionVersion: 6, accounts },
      }));
      const dispatch = vi.fn(async () => ({
        type: "browser.password-sign-in.respond",
        status: "fulfilled",
      }));
      await render(surface(passwordSignInRequest()), dispatch, { passwordRead });
      if (onPage) {
        expect(addressValue(text())).not.toContain("enterprise.github.com");
        await click("Other accounts on github.com (2)");
      }
      for (const host of ["enterprise.github.com", "login.github.com"]) {
        expect(text()).toContain(addressWords(host));
        expect(button(`Sign in as same@example.com · ${host}`)).toBeDefined();
      }
      await click("Sign in as same@example.com · enterprise.github.com");
      expect(text()).toContain("Allow lets your agents sign in as same@example.com from now on.");
      await click("Allow");
      expect(dispatch).toHaveBeenCalledWith(
        expect.objectContaining({
          decision: {
            kind: "approve",
            loginId: accounts[1]!.id,
            revision: 2,
            remember: true,
            permissionVersion: 6,
          },
        }),
      );
      expect(passwordRead).toHaveBeenCalledOnce();
    },
  );

  it("retries a failed decline with the same idempotency key", async () => {
    const dispatch = vi
      .fn()
      .mockRejectedValueOnce(new Error("network lost"))
      .mockResolvedValueOnce({ status: "declined", type: "browser.password-sign-in.respond" });
    await render(surface(passwordSignInRequest()), dispatch);

    await click("Not now");
    expect(text()).toContain("Couldn't confirm your answer was sent.");
    await click("Not now");
    expect(dispatch).toHaveBeenCalledTimes(2);
    expect(dispatch.mock.calls[0]?.[0].idempotencyKey).toBe(
      dispatch.mock.calls[1]?.[0].idempotencyKey,
    );
  });
});

describe("RequestSheetContent browser profile requests", () => {
  it("names a new profile with one tap and creates it", async () => {
    const request = {
      ...requestBase(),
      kind: "browser.access",
      payload: {
        kind: "browser.access",
        reason: "Sign in to Brex",
        suggestion: { kind: "new", suggestedName: "Brex" },
      },
      presentation: {
        detail: "Sign in to Brex",
        kind: "external",
        subject: { id: "bpr_00000000-0000-4000-8000-000000000001", kind: "browserProfile" },
        title: "Browser profile",
      },
    } as Request;
    const dispatch = vi.fn(async () => ({ type: "request.respond" }));
    await render(surface(request), dispatch, {
      snapshot: {
        browserProfiles: [{ id: "bpr_00000000-0000-4000-8000-000000000001", name: "Personal" }],
      },
    });

    // Personal is taken, so it is never offered as a new name.
    expect(() => button("Name it Personal")).toThrow();
    await click("Name it Finance");
    await click("Create and allow");

    expect(dispatch).toHaveBeenCalledWith({
      idempotencyKey: expect.any(String),
      expectedRevision: reviewedRevision,
      requestId: request.id,
      response: {
        kind: "external",
        value: { createProfile: { name: "Finance", homeRunnerId: null }, decision: "fulfilled" },
      },
      type: "request.respond",
    });
  });
});

it("creates no profile for the agent where there is no room", async () => {
  const request = {
    ...requestBase(),
    kind: "browser.access",
    payload: {
      kind: "browser.access",
      reason: "Sign in",
      suggestion: { kind: "new", suggestedName: "Work" },
    },
    presentation: {
      detail: "Sign in",
      kind: "external",
      subject: { id: "bpr_00000000-0000-4000-8000-000000000001", kind: "browserProfile" },
      title: "Browser profile",
    },
  } as Request;
  const dispatch = vi.fn(async () => ({ type: "request.respond" }));
  const profileId = "bpr_00000000-0000-4000-8000-000000000001";
  await render(surface(request), dispatch, {
    snapshot: {
      browserProfiles: [{ id: profileId, name: "Personal" }],
      browserProfileHomes: ["cloud"],
      browserPlacements: [
        { runnerId: "cloud", hosted: { browserId: "main", computerId: "cloud", profileId } },
      ],
    },
  });
  expect(text()).toContain("This Cloud Computer has room for one browser profile.");
  expect(button("Create and allow").disabled).toBe(true);
});

describe("RequestSheetContent external requests", () => {
  it("sends the person to the Mac for a permission, and opens nothing there", async () => {
    const request = permissionRequest();
    const dispatch = vi.fn(async () => ({ type: "request.respond" }));
    await render(surface(request), dispatch, { machines: [buildMac({})] });

    expect(text()).toContain("Computer Use is off on Build Mac");
    expect(text()).toContain("Finish this on Build Mac.");
    expect(buttons()).toEqual(["Not now"]);
    expect(dispatch).not.toHaveBeenCalled();

    await click("Not now");
    expect(dispatch).toHaveBeenCalledExactlyOnceWith({
      idempotencyKey: expect.any(String),
      expectedRevision: reviewedRevision,
      requestId: request.id,
      response: { kind: "external", value: { decision: "declined" } },
      type: "request.respond",
    });
  });

  it("stops sending the person to the Mac only once it says every permission is on", async () => {
    const said = async (facts: MachineSummary["facts"]) => {
      document.body.replaceChildren();
      await render(surface(permissionRequest()), vi.fn(), { machines: [buildMac({ facts })] });
      return text().includes("Finish this on Build Mac.");
    };
    expect(await said(null)).toBe(true);
    expect(await said({ permissions: { accessibility: "granted" } })).toBe(true);
    expect(
      await said({ permissions: { accessibility: "granted", "screen-recording": "unknown" } }),
    ).toBe(true);
    expect(
      await said({ permissions: { accessibility: "granted", "screen-recording": "granted" } }),
    ).toBe(false);
  });

  it("asks nothing of the person while a Mac sleeps but to wait or say not now", async () => {
    const request = deviceNeedsRequest("Build Mac is asleep", [
      { ...need, kind: "awake" },
      { ...need, kind: "os-permission", permission: "accessibility", state: "denied" },
    ]);
    await render(surface(request), vi.fn(), {
      machines: [buildMac({ asleepSince: "2026-09-18T11:00:00.000Z", status: "offline" })],
    });
    expect(text()).toContain("The task goes on when it wakes.");
    expect(text()).not.toContain("Finish this on");
    expect(buttons()).toEqual(["Not now"]);
  });

  it("turns a device's switch on in the Host change that fulfils it, or leaves it off", async () => {
    const request = deviceAccessRequest();
    const policy = {
      apps: false,
      browser: true,
      commands: false,
      forwarding: false,
      reach: "owner" as const,
      shares: [],
    };
    const laptop = {
      access: { activeSessions: [], ownerReachAvailable: true, policy, revision: 7 },
      id: "rnr_00000000-0000-4000-8000-000000000001",
      name: "MacBook Pro (2)",
    } as unknown as MachineSummary;
    const dispatch = vi.fn(async (command: { type: string }) => ({
      outcome: "updated",
      revision: 8,
      type: command.type,
    }));
    await render(surface(request), dispatch, { machines: [laptop] });
    expect(text()).toContain("Let your agent use Apps on MacBook Pro (2)?");
    await click("Always allow");
    expect(dispatch).toHaveBeenCalledWith({
      expectedRevision: 7,
      idempotencyKey: expect.any(String),
      policy: { reach: policy.reach, commands: false, forwarding: false, shares: [], apps: true },
      deviceId: laptop.id,
      requestReview: { requestId: request.id, revision: reviewedRevision },
      type: "machine.access.update",
    });
    expect(dispatch).not.toHaveBeenCalledWith(expect.objectContaining({ type: "request.respond" }));

    resetRequestSessionsForTests();
    const declining = vi.fn(async () => ({ type: "request.respond" }));
    await render(surface(deviceAccessRequest()), declining, { machines: [laptop] });
    await click("Not now");
    expect(declining).toHaveBeenCalledWith({
      idempotencyKey: expect.any(String),
      expectedRevision: reviewedRevision,
      requestId: request.id,
      response: { kind: "external", value: { decision: "declined" } },
      type: "request.respond",
    });
  });

  it("keeps a stale device Request answerable until a refreshed update succeeds", async () => {
    const request = deviceAccessRequest();
    if (request.payload.kind !== "device.access") throw new Error("Expected device Request");
    const machine = {
      id: request.payload.machineId,
      access: {
        revision: 7,
        policy: { reach: "nobody", commands: false, forwarding: false, shares: [] },
      },
    } as unknown as MachineSummary;
    let succeeds = false;
    const dispatch = vi.fn(async () => ({
      type: "machine.access.update",
      outcome: succeeds ? "updated" : "conflict",
      revision: machine.access!.revision + 1,
    }));
    const refresh = vi.fn(async () => {
      machine.access!.revision += 1;
      machine.access!.policy.shares = [{ path: "/current", mode: "read" }];
    });
    await render(surface(request), dispatch, { machines: [machine], refresh });
    await click("Always allow");
    expect(dispatch).toHaveBeenCalledTimes(2);
    expect(dispatch).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({
        expectedRevision: 8,
        policy: expect.objectContaining({ shares: [{ path: "/current", mode: "read" }] }),
      }),
    );
    expect(refresh).toHaveBeenCalled();
    expect(text()).toContain("Couldn't confirm your answer was sent.");
    expect(button("Always allow").disabled).toBe(false);
    succeeds = true;
    await click("Always allow");
    expect(dispatch).toHaveBeenLastCalledWith(
      expect.objectContaining({ expectedRevision: machine.access!.revision }),
    );
    expect(text()).not.toContain("Not now");
  });

  it("restores Files without enabling commands or forwarding", async () => {
    const request = deviceAccessRequest();
    if (request.payload.kind !== "device.access") throw new Error("Expected device Request");
    const files = { ...request, payload: { ...request.payload, access: "files" as const } };
    const laptop = {
      id: request.payload.machineId,
      access: {
        revision: 7,
        policy: {
          reach: "nobody",
          commands: false,
          forwarding: false,
          shares: [{ path: "/read-only", mode: "read" }],
        },
      },
    } as unknown as MachineSummary;
    const dispatch = vi.fn(async () => ({
      type: "machine.access.update",
      outcome: "updated",
      revision: 8,
    }));
    await render(surface(files), dispatch, { machines: [laptop] });
    await click("Always allow");
    expect(dispatch).toHaveBeenCalledWith(
      expect.objectContaining({
        policy: {
          reach: "owner",
          commands: false,
          forwarding: false,
          shares: [{ path: "/read-only", mode: "read" }],
        },
      }),
    );
  });

  it("keeps requester-only decline unavailable to another viewer", async () => {
    const dispatch = vi.fn(async () => ({ type: "request.respond" }));
    await render(surface(permissionRequest(), "requester"), dispatch);

    expect(text()).toContain("Someone else answers this");
    expect(text()).not.toContain("Not now");
    expect(dispatch).not.toHaveBeenCalled();
  });

  it("answers decline while offline beside it, without sending", async () => {
    const dispatch = vi.fn(async () => ({ type: "request.respond" }));
    await render(surface(permissionRequest()), dispatch, { canRespond: false });

    const decline = button("Not now");
    expect(decline.disabled).toBe(false);
    await click("Not now");
    expect(dispatch).not.toHaveBeenCalled();
    expect(text()).toContain("Not sent. You're offline.");
  });

  it("retries a failed decline with the same idempotency key", async () => {
    const dispatch = vi
      .fn()
      .mockRejectedValueOnce(new Error("network lost"))
      .mockResolvedValueOnce({ type: "request.respond" });
    await render(surface(permissionRequest()), dispatch);

    await click("Not now");
    expect(text()).toContain("Couldn't confirm your answer was sent.");
    await click("Not now");

    expect(dispatch).toHaveBeenCalledTimes(2);
    expect(dispatch.mock.calls[0]?.[0].idempotencyKey).toBe(
      dispatch.mock.calls[1]?.[0].idempotencyKey,
    );
  });

  it("says what allowing an app lets it do and declines it with its own control", async () => {
    let answer: ((value: unknown) => void) | undefined;
    const dispatch = vi.fn(
      () =>
        new Promise((resolve) => {
          answer = resolve;
        }),
    );
    await render(surface(computerAppRequest()), dispatch);

    expect(text()).toContain("Wants to use Notes on Studio");
    expect(text()).toContain("Can see and control.");

    await click("Not now");
    expect(dispatch).toHaveBeenCalledExactlyOnceWith({
      idempotencyKey: expect.any(String),
      expectedRevision: reviewedRevision,
      requestId: computerAppRequest().id,
      response: { kind: "external", value: { decision: "declined" } },
      type: "request.respond",
    });
    // Its own busy state: the Decline control is the one that says Sending….
    expect(button("Sending…").disabled).toBe(true);
    await act(async () => answer?.({ type: "request.respond" }));
  });

  it("warns that an app on a Windows or Linux computer is used with the person's own mouse", async () => {
    const desktop = {
      act: "ready",
      remedyCodes: [],
      sharedDesktopInput: true,
      view: "ready",
    };
    await render(surface(computerAppRequest()), vi.fn(), {
      machines: [{ ...studio, computerUse: { desktop } } as unknown as MachineSummary],
    });
    expect(text()).toContain("It will use your mouse and keyboard.");
    expect(text()).not.toContain("Can see and control");
  });

  it("follows Chrome live: no Chrome, then offline, where Sign in another way unblocks the agent", async () => {
    const inspect = vi
      .fn()
      .mockResolvedValueOnce(inspection([]))
      .mockResolvedValue(inspection([candidate(macChrome, "Chrome on Mac", "offline")]));
    const dispatch = vi.fn(async () => ({
      outcome: null,
      type: "browser.sign-in.respond",
    }));
    vi.useFakeTimers();
    try {
      await render(surface(signInRequest()), dispatch, { inspect });
      await settle();
      expect(inspect).toHaveBeenCalledWith({ url: "https://github.com" });
      expect(text()).toContain("Sign in to github.com");
      expect(text()).toContain("Chrome isn’t connected yet");

      expect(text()).toContain(
        `Your agent wants to use your ${addressWords("github.com")} sign-in from Chrome.`,
      );
      expect(text()).toContain(
        `Your agent will be able to use ${addressWords("github.com")} as you.`,
      );
      expect(text()).toContain("Connect Chrome from Opensteer on your computer.");
      expect(button("Sign in another way").disabled).toBe(false);

      // Chrome connects on the computer as an offline source; the open card sees it without a tap.
      await act(async () => vi.advanceTimersByTime(5_000));
      await settle();
      expect(text()).toContain("Chrome on Mac isn’t connected");
      expect(text()).toContain("Or sign in another way.");
      expect(button("Sign in another way").disabled).toBe(false);

      await click("Sign in another way");
      await settle();
      expect(dispatch).toHaveBeenCalledExactlyOnceWith({
        decision: { decision: "skip" },
        idempotencyKey: expect.any(String),
        expectedRevision: reviewedRevision,
        requestId: signInRequest().id,
        type: "browser.sign-in.respond",
      });
    } finally {
      vi.useRealTimers();
    }
  });

  it("asks which Chrome when several are signed in, names the problem ones, and declines", async () => {
    const inspect = vi.fn(async () =>
      inspection([
        candidate(macChrome, "Chrome on Mac", "available"),
        candidate(workChromeId, "Work Chrome", "available"),
        candidate(oldChrome, "Old laptop", "stopped"),
      ]),
    );
    const dispatch = vi.fn(async () => ({ outcome: null, type: "browser.sign-in.respond" }));
    await render(surface(signInRequest()), dispatch, { inspect });
    await settle();

    expect(text()).toContain(
      `Several Chrome profiles are signed in to ${addressWords("github.com")}`,
    );
    expect(text()).toContain("Sharing github.com is stopped");
    expect(button("Old laptop").disabled).toBe(true);
    expect(button("Allow").disabled).toBe(true);

    await click("Work Chrome");
    expect(text()).toContain("from Work Chrome.");
    expect(button("Allow").disabled).toBe(false);

    await click("Not now");
    expect(dispatch).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        decision: { decision: "decline" },
        type: "browser.sign-in.respond",
      }),
    );
  });

  it("says how to fix a Chrome that stopped sharing the site and offers Sign in another way", async () => {
    const inspect = vi.fn(async () =>
      inspection([candidate(macChrome, "Chrome on Mac", "stopped")]),
    );
    await render(surface(signInRequest()), vi.fn(), { inspect });
    await settle();

    // The site drawn as an address, in the sentence: read without the characters that hold it whole.
    expect(text().replace(/[\u2060\u200B]/gu, "")).toContain(
      "Sharing github.com is stopped in Chrome on Mac",
    );
    expect(text()).toContain("Open the Opensteer extension in Chrome and choose Share again.");
    expect(button("Sign in another way").disabled).toBe(false);
  });

  it("never gates Sign in another way on AI-sharing consent", async () => {
    const inspect = vi.fn(async () =>
      inspection([candidate(macChrome, "Chrome on Mac", "offline")]),
    );
    const dispatch = vi.fn(async () => ({ outcome: null, type: "browser.sign-in.respond" }));
    aiSharingTestPermission.allowed = false;
    try {
      await render(surface(signInRequest()), dispatch, { inspect });
      await settle();

      await click("Sign in another way");
      await settle();
      expect(dispatch).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({
          decision: { decision: "skip" },
          type: "browser.sign-in.respond",
        }),
      );
    } finally {
      aiSharingTestPermission.allowed = true;
    }
  });

  it("preserves legacy offline Allow when connected to an older Host without supportsSkip", async () => {
    const inspect = vi.fn(async () =>
      inspection([candidate(macChrome, "Chrome on Mac", "offline")], { supportsSkip: false }),
    );
    const dispatch = vi.fn(async () => ({
      outcome: {
        problem: "chrome-offline",
        site: "https://github.com",
        sourceName: "Chrome on Mac",
        status: "problem",
      },
      type: "browser.sign-in.respond",
    }));
    await render(surface(signInRequest()), dispatch, { inspect });
    await settle();

    expect(text()).not.toContain("Sign in another way");
    await click("Allow");
    await settle();
    expect(dispatch).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        decision: { decision: "allow", sourceId: macChrome },
        type: "browser.sign-in.respond",
      }),
    );
  });
});

async function settle(): Promise<void> {
  for (let index = 0; index < 4; index += 1) await act(async () => undefined);
}

async function render(
  model: SurfaceModel,
  dispatch: (command: { readonly type: string; readonly [key: string]: unknown }) => unknown,
  options: {
    readonly root?: Root;
    readonly canRespond?: boolean;
    readonly gate?: ThreadMutationGate;
    readonly inspect?: ReturnType<typeof vi.fn>;
    readonly machines?: readonly MachineSummary[];
    readonly onOpenPage?: (tabId: string) => void;
    readonly passwordRead?: ReturnType<typeof vi.fn>;
    readonly reason?: boolean;
    readonly review?: ReturnType<typeof vi.fn>;
    readonly refresh?: () => Promise<void>;
    readonly snapshot?: object;
  } = {},
): Promise<void> {
  const session = controlledClientSession();
  if (options.canRespond === false) session.change({ network: "offline", phase: "recovering" });
  const container = document.createElement("div");
  document.body.append(container);
  const root = options.root ?? createRoot(container);
  if (!options.root) roots.push(root);
  // The sheet is a route: closing it unmounts it, and opening it is a new mount.
  latest = () => render(model, dispatch, { ...options, root });
  const snapshot = {
    machines: options.machines ?? [],
    harnesses: [],
    identityConfig: { deployment: { name: "Alex’s Opensteer" } },
    threads: [],
    ...options.snapshot,
  };
  await act(async () => {
    root.render(
      <RequestSheetContent
        canRespond={options.canRespond ?? true}
        canStartResponse={() => true}
        disabledReason={null}
        gate={options.gate ?? createThreadMutationGate(null, () => undefined)}
        hostClient={
          {
            connection: session.connection,
            dispatch,
            load: async () => undefined,
            refresh: options.refresh ?? (async () => undefined),
            subscribe: () => () => undefined,
            getThreadTranscript: () => undefined,
            getSnapshot: () => snapshot,
            updateMachineAccess: async (input: {
              deviceId: string;
              expectedRevision: number;
              policy: object;
            }) =>
              dispatch({ ...input, type: "machine.access.update", idempotencyKey: "test-access" }),
            rpc: {
              "browser.sources.inspect": options.inspect ?? vi.fn(),
              "browser.password-sign-in.get":
                options.passwordRead ?? vi.fn(async () => ({ ok: true, data: { stage: "gone" } })),
              "integration.computer.setup.review": options.review ?? vi.fn(),
            },
          } as never
        }
        machines={options.machines ?? [studio]}
        onClose={() => {
          root.render(null);
        }}
        {...(options.onOpenPage === undefined ? {} : { onOpenPage: options.onOpenPage })}
        reason={options.reason ?? false}
        surface={model}
      />,
    );
  });
}

let latest: () => Promise<void> = async () => undefined;

async function closeAndReopen(): Promise<void> {
  // The request sheet's own bar, never the review sheet's.
  await act(async () => {
    document.querySelector<HTMLElement>('[data-testid="sheet-bar"] [aria-label="Close"]')!.click();
    await Promise.resolve();
  });
  await latest();
}

async function click(label: string): Promise<void> {
  const target = button(label);
  await act(async () => {
    target.click();
    await Promise.resolve();
  });
}

function button(label: string): HTMLButtonElement {
  const buttons = [...document.querySelectorAll("button")];
  // "Allow" is not "Not now", which now stands first on the line.
  const target =
    buttons.find(
      (candidate) =>
        candidate.getAttribute("aria-label") === label || candidate.textContent === label,
    ) ??
    buttons.find(
      (candidate) =>
        candidate.getAttribute("aria-label")?.includes(label) ||
        candidate.textContent?.includes(label),
    );
  if (!(target instanceof HTMLButtonElement)) {
    throw new Error(`No button matching ${label}: ${text()}`);
  }
  return target;
}

/** Every button by its words; the sheet's own close has only an icon. */
const buttons = () =>
  [...document.querySelectorAll("button")].flatMap((item) => item.textContent || []);

function text(): string {
  return document.body.textContent ?? "";
}

describe("RequestSheetContent answers", () => {
  const question = (secret: boolean): Request =>
    ({
      ...requestBase(),
      kind: "harness.input",
      payload: { kind: "harness.input" },
      presentation: {
        fields: [{ id: "q", multiSelect: false, prompt: "Which token?", secret }],
        kind: "form",
        title: "A question",
      },
    }) as Request;

  async function typeAnswer(value: string): Promise<void> {
    const field = document.querySelector("input")!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(field, value);
      field.dispatchEvent(new Event("input", { bubbles: true }));
    });
  }

  it("keeps an answer through closing the sheet to read the Thread", async () => {
    await render(surface(question(false)), vi.fn());
    await typeAnswer("the staging one");
    await closeAndReopen();
    expect(document.querySelector("input")?.value).toBe("the staging one");
  });

  it("keeps an unsent answer with the person who typed it", async () => {
    await render(surface(question(false)), vi.fn(), { snapshot: { user: { id: "usr_a" } } });
    await typeAnswer("mine");
    await render(surface(question(false)), vi.fn(), { snapshot: { user: { id: "usr_b" } } });
    const inputs = [...document.querySelectorAll("input")];
    expect(inputs.map(({ value }) => value)).toEqual(["mine", ""]);
  });

  it("offers an approval's other answers while it's being reviewed", async () => {
    const dispatch = vi.fn(async () => ({ type: "request.respond" }));
    const approval = {
      ...requestBase(),
      kind: "harness.approval",
      payload: { kind: "harness.approval" },
      presentation: {
        detail: "pnpm test",
        kind: "choice",
        options: [
          { hint: "allow-once", id: "allow", label: "Allow" },
          { hint: "allow-for-run", id: "run", label: "Allow for this Run" },
          { hint: "reject-once", id: "reject", label: "Reject" },
        ],
        title: "Run this command?",
      },
    } as Request;
    await render(surface(approval), dispatch);
    await click("Allow for this Run");
    expect(dispatch).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ response: { kind: "choice", optionId: "run" } }),
    );
  });

  it("keeps a reason through closing the sheet to read the Thread", async () => {
    const approval = {
      ...requestBase(),
      kind: "harness.approval",
      payload: { kind: "harness.approval" },
      presentation: {
        kind: "choice",
        options: [
          { hint: "allow-once", id: "allow", label: "Allow" },
          { hint: "reject-once", id: "reject", label: "Reject" },
        ],
        title: "Run this command?",
      },
    } as Request;
    const dispatch = vi.fn(async () => ({ type: "request.respond" }));
    await render(surface(approval), dispatch, { reason: true });
    await typeAnswer("Run it once");
    await closeAndReopen();
    expect(document.querySelector("input")?.value).toBe("Run it once");
    await click("Send");
    expect(dispatch).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        response: { kind: "choice", optionId: "reject", text: "Run it once" },
      }),
    );
  });

  it("lets a secret go with the sheet it was typed into", async () => {
    await render(surface(question(true)), vi.fn());
    await typeAnswer("hunter2");
    await closeAndReopen();
    expect(document.querySelector("input")?.value).toBe("");
  });
});

const reviewedRevision = "17";

function surface(request: Request, denied: SurfaceModel["denied"] = null): SurfaceModel {
  return {
    denied,
    queued: 0,
    queuedTitle: null,
    request: { ...request, reviewedRevision },
    textRole: "message",
  };
}

const buildMacId = DeviceIdSchema.parse("rnr_00000000-0000-4000-8000-000000000001");
const need = { deviceId: buildMacId, deviceName: "Build Mac", settledOn: "device" } as const;

function buildMac(overrides: Partial<MachineSummary>): MachineSummary {
  return { id: buildMacId, name: "Build Mac", status: "online", ...overrides } as MachineSummary;
}

/** What a task's call that met something off on a device asks, as the Home makes it. */
function deviceNeedsRequest(title: string, needs: readonly DeviceNeed[]): Request {
  return RequestSchema.parse({
    ...requestBase(),
    kind: "person.question",
    payload: { kind: "person.question" },
    presentation: {
      kind: "external",
      subject: { id: buildMacId, kind: "device.needs" },
      title,
    },
    requiredActor: "owner",
    settlement: {
      deviceId: buildMacId,
      deviceName: "Build Mac",
      mode: "device-report",
      needs,
      subjectKind: "device-needs",
    },
  });
}

function permissionRequest(): Request {
  return deviceNeedsRequest(
    "Computer Use is off on Build Mac",
    (["screen-recording", "accessibility"] as const).map((permission) => ({
      ...need,
      kind: "os-permission",
      permission,
      state: "denied",
    })),
  );
}

function deviceAccessRequest(): Request {
  return {
    ...requestBase(),
    kind: "device.access",
    payload: {
      access: "apps",
      kind: "device.access",
      machineId: "rnr_00000000-0000-4000-8000-000000000001",
      machineName: "MacBook Pro (2)",
      reason: "Open Numbers to update the budget",
    },
    presentation: {
      detail: "Open Numbers to update the budget",
      kind: "external",
      subject: { id: "rnr_00000000-0000-4000-8000-000000000001", kind: "device.access" },
      title: "Let your agent use Apps on MacBook Pro (2)?",
    },
  } as Request;
}

const studioId = "rnr_00000000-0000-4000-8000-000000000002";
const studio = { id: studioId, name: "Studio" } as MachineSummary;

function computerAppRequest(): Request {
  return {
    ...requestBase(),
    id: "req_00000000-0000-4000-8000-000000000002",
    kind: "computer.app.access",
    payload: {
      access: "read-write",
      app: { bundleId: "com.apple.Notes", displayName: "Notes", teamId: null },
      definitionId: "macos-app",
      kind: "computer.app.access",
      reason: "Move the plan into Notes",
      deviceId: studioId,
      setupRequestId: "00000000-0000-4000-8000-000000000003",
    },
    presentation: {
      detail: "Move the plan into Notes",
      kind: "external",
      subject: { id: studioId, kind: "machine" },
      title: "Wants to use Notes on Studio",
    },
  } as unknown as Request;
}

const workChromeId = "bsr_00000000-0000-4000-8000-000000000001";

const macChrome = "bsr_00000000-0000-4000-8000-000000000003";
const oldChrome = "bsr_00000000-0000-4000-8000-000000000004";

function signInRequest(): Request {
  return {
    ...requestBase(),
    id: "req_00000000-0000-4000-8000-000000000004",
    kind: "browser.sign-in",
    payload: {
      kind: "browser.sign-in",
      reason: "Open the pull request",
      sessionId: "bss_1",
      site: "https://github.com",
    },
    presentation: {
      detail: "Open the pull request",
      kind: "external",
      subject: { id: "https://github.com", kind: "browser-site" },
      title: "Sign in to github.com",
    },
  } as unknown as Request;
}

function passwordSignInRequest(): Request {
  return {
    ...requestBase(),
    id: "req_00000000-0000-4000-8000-000000000005",
    kind: "browser.password-sign-in",
    payload: {
      computerName: "Studio",
      expiresAt: new Date(Date.now() + 14 * 60_000 + 30_000).toISOString(),
      kind: "browser.password-sign-in",
      operationId: "00000000-0000-4000-8000-000000000006",
      reason: "Open the pull request",
      runnerId: studioId,
      sessionId: "bss_1",
      site: "https://github.com",
    },
    presentation: {
      detail: "Open the pull request",
      kind: "external",
      subject: { id: "https://github.com", kind: "browser-site" },
      title: "Sign in to github.com",
    },
  } as unknown as Request;
}

function candidate(sourceId: string, name: string, status: string) {
  return { name, sourceId, status };
}

function inspection(candidates: readonly object[], options?: { readonly supportsSkip?: boolean }) {
  return {
    data: {
      candidates,
      site: "https://github.com",
      ...(options?.supportsSkip !== false ? { supportsSkip: true } : {}),
    },
    ok: true,
  };
}

function requestBase() {
  return {
    callId: "call-1",
    cancellationReason: null,
    createdAt: "2026-09-18T12:00:00.000Z",
    id: "req_00000000-0000-4000-8000-000000000001",
    mode: "durable",
    originatingOccurrenceId: null,
    originatingRunId: "run_00000000-0000-4000-8000-000000000001",
    originatingThreadId: "thr_00000000-0000-4000-8000-000000000001",
    requestedBy: "usr_00000000-0000-4000-8000-000000000001",
    requiredActor: "requester",
    resolvedAt: null,
    resolvedBy: null,
    response: null,
    status: "pending",
  } as const;
}

it.each([
  ["Keep blocked", { action: "accept", content: { approval_choice: "DENY_ONCE" } }],
  ["Cancel", { action: "cancel" }],
] as const)("sends the exact MCP response from Mobile for %s", async (label, value) => {
  const request = RequestSchema.parse({
    ...requestBase(),
    kind: "plugin.input",
    payload: { kind: "plugin.input", executionId: "exe_calendar", interactionId: "int_calendar" },
    presentation: {
      kind: "external",
      title: "Google Calendar: delete_event",
      detail: [
        "**Opensteer review demo (🔒 Private)**",
        "Thu, Dec 10",
        "",
        "- *Primary calendar*",
        "- `delete_event`",
        "",
        '<img src="https://example.test/raw" onerror="alert(1)">',
        "",
        "![tracking](https://example.test/pixel) [unsafe](javascript:alert%281%29) [data](data:text/html,evil)",
      ].join("\n"),
      subject: { kind: "plugin.input", id: "exe_calendar" },
      plugin: {
        plugin: { id: "calendar", name: "Google Calendar", author: "catalog" },
        decision: {
          kind: "input",
          tool: "delete_event",
          executionId: "exe_calendar",
          arguments: { summary: "Review event" },
          schema: {
            type: "object",
            required: ["approval_choice"],
            properties: {
              approval_choice: {
                type: "string",
                enum: ["ALLOW_ONCE", "ALLOW_TOOL_ALWAYS", "DENY_ONCE"],
                enumNames: ["Yes this time", "Always for this tool", "Keep blocked"],
              },
            },
          },
        },
      },
    },
  });
  const dispatch = vi.fn(async () => undefined);
  await render(surface(request), dispatch);
  expect(document.querySelector('span[style*="font-weight: 700"]')?.textContent).toBe(
    "Opensteer review demo (🔒 Private)",
  );
  expect(document.body.textContent).toContain("Opensteer review demo (🔒 Private)\nThu, Dec 10");
  expect(document.body.textContent).toContain("• Primary calendar\n• delete_event");
  expect(document.querySelector('span[style*="font-style: italic"]')?.textContent).toBe(
    "Primary calendar",
  );
  expect(document.body.textContent).not.toContain("**Opensteer");
  expect(document.body.textContent).not.toContain('onerror="alert(1)"');
  expect(document.querySelector("img, a, [onerror]")).toBeNull();
  expect(document.body.textContent).not.toContain("Written by an agent");
  expect(document.body.textContent).toContain("Review event");
  expect(document.body.textContent).toContain("Always for this tool");
  await click(label);
  expect(dispatch).toHaveBeenCalledWith(
    expect.objectContaining({
      type: "request.respond",
      response: { kind: "external", value },
    }),
  );
});

it.each(["live", "durable"] as const)(
  "answers an unassigned hidden worker’s %s Request projected onto Chat",
  async (mode) => {
    const { waitingQuestion } = await import("./docked-requests.js");
    const request = {
      ...requestBase(),
      kind: "harness.approval" as const,
      payload: { kind: "harness.approval" as const },
      mode,
      presentation: {
        kind: "choice" as const,
        options: [{ id: "allow", hint: "allow-once" as const, label: "Allow" }],
        risk: "medium" as const,
        title: "Read memory source?",
      },
      // The durable choice a hidden worker can still wait on is a plugin's approval.
      ...(mode === "durable"
        ? {
            kind: "plugin.approval" as const,
            payload: {
              kind: "plugin.approval" as const,
              executionId: "exe_memory",
              interactionId: "int_1",
            },
            presentation: {
              kind: "choice" as const,
              options: [{ id: "accept", hint: "allow-once" as const, label: "Allow" }],
              risk: "medium" as const,
              title: "Read memory source?",
              plugin: {
                plugin: { id: "plg_memory", name: "Memory", author: "catalog" as const },
                decision: {
                  kind: "approval" as const,
                  executionId: "exe_memory",
                  tool: "read_source",
                  arguments: {},
                },
              },
            },
          }
        : {}),
    };
    const waiting = {
      assignments: [],
      subagent: null,
      presentation: {
        threadId: "chat",
        workerThread: { id: request.originatingThreadId, title: "Light memory worker" },
      },
      request,
    };
    const chatId = createId("thread");
    const entry = WaitingRequestSchema.parse({
      ...waiting,
      presentation: { ...waiting.presentation, threadId: chatId },
    });
    const question = waitingQuestion(
      [{ ...entry, request: { ...entry.request, reviewedRevision } }],
      chatId,
      { id: UserIdSchema.parse(request.requestedBy) },
    );
    expect(question?.waiting?.presentation?.workerThread.title).toBe("Light memory worker");
    expect(question?.surface.request.originatingThreadId).toBe(request.originatingThreadId);
    const dispatch = vi.fn(async () => undefined);
    await render(question!.surface, dispatch);
    // A plugin's approval reads as the system's Allow on a phone.
    await click(mode === "durable" ? "Allow" : "Allow");
    expect(dispatch).toHaveBeenCalledWith(
      expect.objectContaining({ type: "request.respond", requestId: request.id }),
    );
  },
);

describe("RequestSheetScreen opened from a link", () => {
  const settled = "req_0192f4a1-1111-4000-8000-000000000001";
  const threadId = "thr_00000000-0000-4000-8000-000000000003";

  async function open(
    requestId: string,
    refreshing = false,
    signIn: boolean | "signed-out" = false,
  ) {
    const host = new MockHostClient({ latencyMs: 0 });
    await host.load();
    const snapshot = host.getSnapshot();
    const target = threadPlacementOptions(snapshot.environments, snapshot.harnesses).find(
      (placement) =>
        placement.setupAvailable &&
        placement.harnessAuthenticationAllowed &&
        placement.setupMethods.some((method) => method.kind === "device-code"),
    );
    if (signIn) {
      if (!target) throw new Error("A device-code account is required");
      const source = host.getThreadTranscript(threadId);
      const account = { id: target.harnessInstanceId, environmentId: target.environmentId };
      const type = "harness.authentication.begin";
      const { reviewedRevision, ...request } = (await host.readRequest(threadId, requestId))!;
      const pending =
        signIn === "signed-out"
          ? {
              ...request,
              kind: "person.question",
              mode: "durable",
              payload: { kind: "person.question" },
              presentation: {
                kind: "external",
                title: "Resume task",
                subject: { kind: "home.auth", id: account.id },
              },
              settlement: {
                mode: "account-link",
                subjectKind: "home-auth",
                authReason: signIn,
                harnessInstanceId: account.id,
                externalAction: {
                  kind: "sign-in-engine",
                  label: "Sign in to continue",
                  targetId: account.id,
                },
              },
            }
          : {
              ...request,
              kind: "person.question",
              mode: "durable",
              payload: { kind: "person.question" },
              presentation: {
                kind: "form",
                title: "Sign in",
                fields: [
                  {
                    id: "decision",
                    prompt: "Sign in or decline.",
                    choices: [{ label: "Decline", value: "decline" }],
                    multiSelect: false,
                    custom: false,
                    secret: false,
                  },
                ],
              },
              command: {
                type,
                family: "engines",
                face: "secret",
                summary: "Sign in",
                sentence: "Sign in",
                gives: null,
                command: {
                  type,
                  harnessInstanceId: account.id,
                  environmentId: account.environmentId,
                },
                secretPaths: ["methodId"],
                governs: { kind: "engine", id: account.id },
                askKey: "0".repeat(64),
                argumentsDigest: "1".repeat(64),
                proposer: { kind: "run", name: "Agent", taskTitle: "Task", key: "thread:test" },
                notes: [],
                agentReason: null,
                editor: null,
              },
            };
      const state = {
        ...source.getSnapshot(),
        synchronized: true,
        requests: [{ ...RequestSchema.parse(pending), reviewedRevision }],
        pendingRequestIds: [requestId],
      };
      vi.spyOn(host, "getThreadTranscript").mockReturnValue({
        ...source,
        getSnapshot: () => state,
      });
    } else if (refreshing) {
      expect(
        host.getSnapshot().waitingRequests.some(({ request }) => request.id === requestId),
      ).toBe(true);
      const source = host.getThreadTranscript(threadId);
      const state = {
        ...source.getSnapshot(),
        synchronized: true,
        requests: [],
        pendingRequestIds: [requestId],
      };
      vi.spyOn(host, "getThreadTranscript").mockReturnValue({
        ...source,
        getSnapshot: () => state,
      });
    } else {
      await host.dispatch({
        idempotencyKey: "settle",
        ...requestDecision((await host.readRequest(threadId, settled))!),
        response: { kind: "choice", optionId: "approve" },
        type: "request.respond",
      });
    }
    const deploymentId = host.getSnapshot().deploymentId!;
    const goBack = vi.fn();
    vi.mocked(useMobileState).mockReturnValue({
      selection: { deploymentId, hostClient: host },
    } as unknown as ReturnType<typeof useMobileState>);
    vi.mocked(useMobileClient).mockReturnValue({
      drafts: { readPending: () => null },
    } as unknown as ReturnType<typeof useMobileClient>);
    const dispatch = vi.fn();
    vi.mocked(useNavigation).mockReturnValue({ dispatch, goBack, isFocused: () => true } as never);
    const container = document.createElement("div");
    document.body.append(container);
    const root = createRoot(container);
    roots.push(root);
    await act(async () =>
      root.render(
        <RequestSheetScreen
          route={{ params: { deploymentId, opened: "reference", requestId, threadId } }}
        />,
      ),
    );
    return { container, dispatch, goBack, host, target };
  }

  async function settledSheet() {
    const opened = await open(settled);
    await act(() =>
      vi.waitFor(() => expect(opened.container.textContent).toContain("Send the launch email"), {
        timeout: 2_000,
      }),
    );
    return opened;
  }

  it("starts a paused task's sign-in in the same sheet for the affected account", async () => {
    const { container, dispatch, goBack, target } = await open(settled, false, "signed-out");
    await vi.waitFor(() => expect(container.textContent).toContain("Try again"));
    // One line at most and the ways forward: never the old "run a task with this account".
    expect(container.textContent).not.toContain("run a task with this account");
    expect(container.textContent).toContain("Close");
    await click("Sign in");
    expect(container.textContent).toContain("Sign in to " + target!.engineName);
    expect(container.textContent).not.toContain("Nested modal");
    expect(dispatch).not.toHaveBeenCalled();
    expect(goBack).not.toHaveBeenCalled();
  });

  it("says still signed out only after a check that read the account", async () => {
    const { container, host, target } = await open(settled, false, "signed-out");
    await vi.waitFor(() => expect(container.textContent).toContain("Try again"));
    // The account reads signed out here too.
    const ready = host
      .getSnapshot()
      .environments.find(({ id }) => id === target!.environmentId)!
      .harnessCatalogs.find(
        ({ harnessInstanceId }) => harnessInstanceId === target!.harnessInstanceId,
      )!;
    await act(async () =>
      host.setHarnessCatalog(target!.environmentId, {
        connections: [],
        detail: "Sign in required",
        driverKind: ready.driverKind,
        harnessInstanceId: ready.harnessInstanceId,
        models: [],
        setupMethods: ready.setupMethods,
        status: "authentication-required",
      } as unknown as typeof ready),
    );
    await vi.waitFor(() => expect(container.textContent).not.toContain("is signed in here"));
    const rpc = host.rpc;
    const refresh = vi
      .fn(rpc["harness.catalog.refresh"])
      .mockRejectedValueOnce(new Error("The computer is offline"));
    // The rpc client is a proxy, so the one call is swapped in front of it.
    Object.defineProperty(host, "rpc", {
      value: new Proxy(rpc, {
        get: (target, name, receiver) =>
          name === "harness.catalog.refresh" ? refresh : Reflect.get(target, name, receiver),
      }),
    });
    await click("Try again");
    await vi.waitFor(() => expect(refresh).toHaveBeenCalledTimes(1));
    await vi.waitFor(() => expect(button("Try again").disabled).toBe(false));
    expect(container.textContent).not.toContain("Still signed out.");
    await click("Try again");
    await vi.waitFor(() => expect(container.textContent).toContain("Still signed out."));
    expect(refresh).toHaveBeenCalledTimes(2);
  });

  it("opens an account request as a step of the link sheet and returns to it without presenting another modal", async () => {
    const { container, goBack } = await open(settled, false, true);
    const findButton = (text: string) =>
      [...container.querySelectorAll("button")].find((node) => node.textContent === text);
    await vi.waitFor(() => expect(findButton("Sign in")).toBeDefined());
    await act(async () => findButton("Sign in")!.click());
    const step = findButton("Sign in to Muse")!;
    expect(step.getAttribute("data-browser")).toBe("true");
    expect(container.textContent).not.toContain("Nested modal");
    expect(findButton("Sign in")).toBeUndefined();
    await act(async () => step.click());
    expect(findButton("Sign in")).toBeDefined();
    await act(async () => findButton("Sign in")!.click());
    await act(async () => findButton("Finish sign-in")!.click());
    // The sheet can be shorter than the request. Show the outcome above the card.
    expect(container.textContent).toContain("Signed in as Second account");
    expect(container.textContent!.indexOf("Signed in as Second account")).toBeLessThan(
      container.textContent!.indexOf("Sign in"),
    );
    expect(goBack).not.toHaveBeenCalled();
  });

  it("draws the sheets' one bar over a settled Request, and closes from it", async () => {
    const { container, dispatch, goBack } = await settledSheet();
    const bar = container.querySelector('[data-testid="sheet-bar"]')!;
    expect(bar.querySelector("h1")?.textContent).toBe("Request");
    // One way to close: the bar's, never a second Close among the answers.
    expect(
      [...container.querySelectorAll("button")].filter((each) =>
        /Close/u.test(each.getAttribute("aria-label") ?? each.textContent ?? ""),
      ),
    ).toHaveLength(1);
    await act(async () => bar.querySelector<HTMLElement>('[aria-label="Close"]')!.click());
    expect(goBack).toHaveBeenCalledOnce();
    expect(dispatch).not.toHaveBeenCalled();
  });

  it("closes before it opens the task, never presenting it over itself", async () => {
    const { container, dispatch, goBack } = await settledSheet();
    expect(container.textContent).toContain("Open task");
    await click("Open task");
    expect(goBack).toHaveBeenCalledOnce();
    expect(dispatch).toHaveBeenCalledExactlyOnceWith({
      payload: {
        name: "Thread",
        params: expect.objectContaining({ requestId: settled, threadId }),
      },
      type: "PUSH",
    });
    expect(goBack.mock.invocationCallOrder[0]).toBeLessThan(dispatch.mock.invocationCallOrder[0]!);
  });

  it("shows a settled Request as it ended, read only, rather than closing", async () => {
    const { container, goBack } = await open(settled);
    await act(() =>
      vi.waitFor(() => expect(container.textContent).toContain("Send the launch email"), {
        timeout: 2_000,
      }),
    );
    expect(container.textContent).toContain("Answered");
    expect(container.textContent).not.toContain("Allow");
    expect(goBack).not.toHaveBeenCalled();
  });

  it("says a Request the Host no longer has isn't available, with the bar's Close its one way out", async () => {
    const { container } = await open("req_0192f4a1-1111-4000-8000-0000000000ff");
    await act(() =>
      vi.waitFor(() => expect(container.textContent).toContain("This isn't available"), {
        timeout: 2_000,
      }),
    );
    expect(
      [...container.querySelectorAll("button")].map(
        (each) => each.getAttribute("aria-label") ?? each.textContent,
      ),
    ).toEqual(["Close"]);
  });

  it("opens an ask no task made from the waiting list, and closes once it is answered", async () => {
    const host = new MockHostClient({
      latencyMs: 0,
      connections: mockConnectedAgents("seeded").connections,
    });
    await host.load();
    host.mockAgentWork();
    const waiting = host
      .getSnapshot()
      .waitingRequests.find(({ request }) => request.id === mockAgentOperationRequestId)!.request;
    expect(waiting.originatingThreadId).toBeNull();
    const deploymentId = host.getSnapshot().deploymentId!;
    const goBack = vi.fn();
    vi.mocked(useMobileState).mockReturnValue({
      selection: { deploymentId, hostClient: host },
    } as unknown as ReturnType<typeof useMobileState>);
    vi.mocked(useMobileClient).mockReturnValue({
      drafts: { readPending: () => null },
    } as unknown as ReturnType<typeof useMobileClient>);
    vi.mocked(useNavigation).mockReturnValue({
      dispatch: vi.fn(),
      goBack,
      isFocused: () => true,
    } as never);
    const container = document.createElement("div");
    document.body.append(container);
    const root = createRoot(container);
    roots.push(root);
    await act(async () =>
      root.render(
        <RequestSheetScreen
          route={{ params: { deploymentId, requestId: mockAgentOperationRequestId } }}
        />,
      ),
    );
    // Its form, drawn by the question card every ask has, under the sheets' one bar.
    await act(() =>
      vi.waitFor(
        () => expect(container.querySelector('[data-testid="sheet-bar"]')).not.toBeNull(),
        { timeout: 2_000 },
      ),
    );
    expect(container.textContent).not.toContain("This isn't available");
    expect(goBack).not.toHaveBeenCalled();
    // Answered elsewhere: nothing is left to decide here.
    await act(async () =>
      host.dispatch({
        idempotencyKey: "answered-elsewhere",
        ...requestDecision(waiting),
        response: { kind: "form", answers: { "operation-decision": ["deny"] } },
        type: "request.respond",
      }),
    );
    await act(() => vi.waitFor(() => expect(goBack).toHaveBeenCalledOnce()));
  });

  it("shows an agent's ask a link named, answered since, as it ended, and opens its agent", async () => {
    const host = new MockHostClient({
      latencyMs: 0,
      connections: mockConnectedAgents("seeded").connections,
    });
    await host.load();
    host.mockAgentWork();
    const waiting = host
      .getSnapshot()
      .waitingRequests.find(({ request }) => request.id === mockAgentOperationRequestId)!.request;
    const connectionId = waiting.originatingConnectionId!;
    await host.dispatch({
      idempotencyKey: "answered-before-the-link",
      ...requestDecision(waiting),
      response: { kind: "form", answers: { "operation-decision": ["deny"] } },
      type: "request.respond",
    });
    const deploymentId = host.getSnapshot().deploymentId!;
    const goBack = vi.fn();
    const dispatch = vi.fn();
    vi.mocked(useMobileState).mockReturnValue({
      selection: { deploymentId, hostClient: host },
    } as unknown as ReturnType<typeof useMobileState>);
    vi.mocked(useMobileClient).mockReturnValue({
      drafts: { readPending: () => null },
    } as unknown as ReturnType<typeof useMobileClient>);
    vi.mocked(useNavigation).mockReturnValue({ dispatch, goBack, isFocused: () => true } as never);
    const container = document.createElement("div");
    document.body.append(container);
    const root = createRoot(container);
    roots.push(root);
    await act(async () =>
      root.render(
        <RequestSheetScreen
          route={{
            params: { deploymentId, opened: "reference", requestId: mockAgentOperationRequestId },
          }}
        />,
      ),
    );
    await act(() =>
      vi.waitFor(() => expect(container.textContent).toContain("Open agent"), { timeout: 2_000 }),
    );
    expect(container.textContent).not.toContain("This isn't available");
    expect(goBack).not.toHaveBeenCalled();
    await click("Open agent");
    expect(goBack).toHaveBeenCalledOnce();
    expect(dispatch).toHaveBeenCalledExactlyOnceWith({
      payload: { name: "AgentView", params: { deploymentId, connectionId } },
      type: "PUSH",
    });
  });

  it("waits for its own computer and its connection, and calls neither an ask that is gone", async () => {
    const deploymentId = "dep_00000000-0000-4000-8000-000000000001";
    const goBack = vi.fn();
    const session = controlledClientSession();
    session.change({ network: "offline", phase: "recovering" });
    const snapshot = { network: "offline", user: { id: "usr" } };
    const hostClient = {
      connection: session.connection,
      getSnapshot: () => snapshot,
      rpc: {},
      subscribe: () => () => undefined,
    };
    vi.mocked(useNavigation).mockReturnValue({
      dispatch: vi.fn(),
      goBack,
      isFocused: () => true,
    } as never);
    const container = document.createElement("div");
    document.body.append(container);
    const root = createRoot(container);
    roots.push(root);
    const show = async (selected: string, host: object | null) => {
      vi.mocked(useMobileState).mockReturnValue({
        rows: [{ deploymentId }],
        selection: { deploymentId: selected, hostClient: host },
      } as unknown as ReturnType<typeof useMobileState>);
      await act(async () =>
        root.render(
          <RequestSheetScreen
            route={{ params: { deploymentId, opened: "reference", requestId: settled } }}
          />,
        ),
      );
    };
    const gate = (name: string) => container.querySelector(`[data-testid="${name}"]`);
    await show(deploymentId, null);
    expect(gate("deployment-gate")).not.toBeNull();
    await show(deploymentId, hostClient);
    expect(gate("connection-gate")).not.toBeNull();
    expect(container.textContent).not.toContain("This isn't available");
    await click("Close");
    expect(goBack).toHaveBeenCalledOnce();
    await show("dep_00000000-0000-4000-8000-000000000002", null);
    expect(gate("connection-gate")).toBeNull();
    expect(container.textContent).toContain("a computer that isn't open here now");
  });

  it("withholds the globally listed answer while the scoped Request review refreshes", async () => {
    const { container, goBack } = await open(settled, true);
    expect(container.textContent).toContain("Sending…");
    // No answer to give: the bar's Close is all there is.
    expect(
      [...container.querySelectorAll("button")].map((each) => each.getAttribute("aria-label")),
    ).toEqual(["Close"]);
    expect(goBack).not.toHaveBeenCalled();
  });
});

vi.mock("../ui/ai-sharing.js", async () => {
  const sharing = await import("../../test-support/ai-sharing.js");
  return { ...sharing, authorizeAiSharing: vi.fn(sharing.authorizeAiSharing) };
});
