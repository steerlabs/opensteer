import type { PasswordSignInCard } from "@opensteer/protocol";
import type { PasswordSignInRequestClient } from "./components/thread-password-sign-in-action.js";
import { localSession } from "./components/use-action.js";
import "@fontsource-variable/inter/wght.css";
import "@fontsource-variable/fraunces/wght.css";
import "@fontsource-variable/fraunces/wght-italic.css";
import "./styles/index.css";
import { useSyncExternalStore } from "react";
import { createRoot } from "react-dom/client";
import { MemoryRouter, Outlet, Route, Routes } from "react-router";
import {
  passwordSignInOutcome,
  passwordSignInReceipt,
  type RequestReceiptEntry,
  type ToolEntry,
  type TranscriptEntry,
} from "@opensteer/client/host";
import { MockHostClient, mockPasswordSignInRequest, withToolStep } from "@opensteer/client/mock";
import { createId, emptyExecutionPreferences, type Request } from "@opensteer/core";
import type { PasswordSignInRequestResponse } from "@opensteer/protocol";
import type { SavedLoginResult } from "@opensteer/protocol";
import type { ChromeCookiesResult } from "@opensteer/protocol/browser-sources";
import {
  DesktopDeploymentSummarySchema,
  type DesktopPasswordsStatus,
  type OpensteerDesktopBridge,
} from "@opensteer/protocol/desktop";
import { AgentTranscript } from "./components/agent-activity.js";
import { ShellContext } from "./components/app-shell.js";
import { InputSurface } from "./components/input-surface.js";
import { SettingsSectionRoute, SettingsShell } from "./components/settings/settings-shell.js";
import { PasswordsSuggestion } from "./components/passwords-suggestion.js";
import { PasswordSignInRequestBody } from "./components/thread-password-sign-in-action.js";
import { ToastProvider } from "./components/toast.js";
import { previewPasswordsSignInCard } from "./desktop/desktop-preview-bridge.js";

/**
 * Visual QA for Opensteer Passwords, on the preview's own mock so a decline
 * settles as a Host would settle it. `?view=` picks the surface:
 *
 *   card      the sign-in card docked in a conversation the window's height (default)
 *             `&here` on the approving Mac, starting at `&card=` (see `previewPasswordsSignInCard`);
 *             `&cancel-auth` makes Allow come back as a cancelled Touch ID
 *   cards     every card stage side by side, here and elsewhere
 *   resolved  every way a sign-in ends: cards, Request receipts and agent sign-in steps
 *   settings  Settings → Passwords                            `&state=` below, `&waiting` adds two sign-ins
 *   suggestion the offer under a reply, elsewhere; `&here&state=not-set-up` on the Mac, where
 *             Set up finishes setup; `&need=no-login` asks for the login; `&work` reads as a task
 *
 * Settings states: not-set-up, ready (default), ready-off, development,
 * needs-reset, unsupported (hardware), unsupported-platform, unsupported-os,
 * unavailable, broken (the read itself fails), elsewhere (a browser or another
 * computer), server.
 */
const search = new URLSearchParams(location.search);
const view = search.get("view") ?? "card";
const here = search.has("here");
const settingsState = search.get("state") ?? "ready";

const threadId = "thr_00000000-0000-4000-8000-000000000004";
const noOp = () => undefined;
const origin = "http://127.0.0.1:4315";

const cardState = previewPasswordsSignInCard(location.search);

const client = new MockHostClient({
  latencyMs: 0,
  pendingRequests:
    view === "card"
      ? [
          mockPasswordSignInRequest(
            cardState.stage === "approval" ? { site: "https://github.com" } : {},
          ),
        ]
      : view === "settings" && search.has("waiting")
        ? [mockPasswordSignInRequest({ index: 1 }), mockPasswordSignInRequest({ index: 2 })]
        : [],
});

const bridge = view === "settings" || here ? passwordsBridge() : null;
const onThisMac = bridge !== null && settingsState !== "elsewhere";

function useShellContext(): ShellContext {
  const live = useSyncExternalStore(client.subscribe, client.getSnapshot);
  const snapshot = live;
  return {
    createThreadAndSend: async () => {
      throw new Error("Tasks don’t start in this preview.");
    },
    defaultPlacement: undefined,
    deploymentAccess: null,
    desktopBridge: onThisMac ? bridge : null,
    desktopDeployment: onThisMac
      ? DesktopDeploymentSummarySchema.parse({
          access: "owner",
          activeOrigin: origin,
          canonicalOrigin: origin,
          id: createId("deployment"),
          kind: "personal",
          lastUsedAt: null,
          name: "Mac mini",
          onThisComputer: true,
          routes: [{ kind: "canonical", origin, selected: true }],
        })
      : null,
    executionPreferences: emptyExecutionPreferences,
    hostClient: client,
    localExecutionStatus: null,
    addHarnessAccount: null,
    openHarnessAuthentication: null,
    refreshHarnessCatalog: async () => true,
    leaveSettings: noOp,
    openMobileNavigation: noOp,
    openInterfaceReview: noOp,
    openPluginConnect: noOp,
    placements: [],
    rememberExecution: noOp,
    reportActionError: noOp,
    setTaskDone: noOp,
    snapshot: { ...snapshot, connection: "connected" },
  };
}

function Shell() {
  return (
    <ShellContext value={useShellContext()}>
      <Outlet />
    </ShellContext>
  );
}

function CardView() {
  const { hostClient } = useShellContext();
  const detail = hostClient.getThreadTranscript(threadId)?.getSnapshot();
  const requests = detail?.requests ?? [];
  const receipts = (detail?.entries ?? []).filter(
    (entry) => entry.kind === "request" && entry.requestKind === "browser.password-sign-in",
  );
  // The thread's own frame, so the card meets the height a window gives it.
  return (
    <div className="thread">
      <header className="conv-header">
        <h1 className="conv-header__title">
          <span className="conv-header__name conv-header__name--static">Chat</span>
        </h1>
      </header>
      <div className="thread__conversation">
        <div className="transcript-scroll">
          <div className="transcript">
            <p className="sign-in-card__lead">Sign in to the site with my saved password.</p>
            {receipts.length > 0 ? <AgentTranscript entries={receipts} /> : null}
          </div>
        </div>
      </div>
      <div className="composer-dock">
        <InputSurface
          disabled={false}
          placeholder="Ask Opensteer…"
          requests={requests}
          running={false}
          threadId={threadId}
        />
      </div>
    </div>
  );
}

/** Every stage a card can be in, each on its own fake Mac. */
const stages: readonly (readonly [string, PasswordSignInCard | null])[] = [
  ["Approved account", previewPasswordsSignInCard("?card=authorized")],
  ["Elsewhere: a browser, a phone, another computer", null],
  ["On the Mac: two saved accounts", previewPasswordsSignInCard("?card=approval")],
  ["On the Mac: one saved account", previewPasswordsSignInCard("?card=approval-one")],
  ["On the Mac: nothing saved for the site", previewPasswordsSignInCard("?card=approval-none")],
  [
    "On the Mac: the same username saved three times",
    previewPasswordsSignInCard("?card=approval-duplicates"),
  ],
  ["On the Mac: usernames wider than the card", previewPasswordsSignInCard("?card=approval-long")],
  ["The Mac no longer runs it", previewPasswordsSignInCard("?card=gone")],
];

function CardsView() {
  return (
    <main style={pageStyle}>
      <div style={{ display: "grid", gap: 16 }}>
        {stages.map(([label, state], index) => (
          <section className="card card__form" key={label}>
            <span className="eyebrow eyebrow--micro">{label}</span>
            <PasswordSignInRequestBody
              client={cardClient(state ?? { stage: "gone" })}
              disabled={false}
              request={mockPasswordSignInRequest({ index: index + 1 })}
            />
          </section>
        ))}
      </div>
    </main>
  );
}

/** One sign-in on a Mac that answers as Electron main would and never changes by itself. */
function cardClient(initial: PasswordSignInCard): PasswordSignInRequestClient {
  return {
    connection: localSession.connection,
    dispatch: async (command) =>
      command.type === "browser.password-sign-in.respond"
        ? {
            type: command.type,
            status: command.decision.kind === "approve" ? "fulfilled" : "declined",
            card: { stage: "authorized" },
          }
        : client.dispatch(command),
    rpc: {
      ...client.rpc,
      "browser.password-sign-in.get": async () => ({ ok: true, data: initial }),
    },
  };
}

const endings: readonly (readonly [string, Request])[] = [
  ["Authorized", fulfilled({ outcome: "authorized", account: "t•••@example.com" }, 20)],
  ["Declined", mockPasswordSignInRequest({ index: 3, status: "declined" })],
  ["Expired", fulfilled({ outcome: "expired" }, 4)],
  ["Passwords off", fulfilled({ outcome: "unavailable", reason: "passwords-off" }, 11)],
  ["Session closed", fulfilled({ outcome: "session-closed" }, 13)],
  ["Interrupted", fulfilled({ outcome: "interrupted" }, 14)],
];

const site = "https://github.com";
/** What the two sign-in tools can return, as the transcript shows each call. */
const autonomous: readonly (
  | { readonly tool: "saved_login_request"; readonly result: SavedLoginResult }
  | { readonly tool: "chrome_cookies_request"; readonly result: ChromeCookiesResult }
)[] = [
  {
    tool: "saved_login_request",
    result: {
      status: "ready",
      site,
      loginRef: `lgn_${"0".repeat(32)}`,
      account: "t•••@example.com",
    },
  },
  {
    tool: "saved_login_request",
    result: { status: "pending", site, requestId: createId("request"), replayed: false },
  },
  {
    tool: "saved_login_request",
    result: { status: "unavailable", site, reason: "no-saved-login" },
  },
  {
    tool: "saved_login_request",
    result: { status: "declined", site, requestId: createId("request") },
  },
  {
    tool: "chrome_cookies_request",
    result: { status: "copied", site, sourceName: "Work", profileName: null },
  },
  {
    tool: "chrome_cookies_request",
    result: { status: "pending", site, requestId: createId("request"), replayed: false },
  },
  {
    tool: "chrome_cookies_request",
    result: { status: "unavailable", site, reason: "chrome-signed-out" },
  },
];

function signInStep({ tool, result }: (typeof autonomous)[number], index: number): ToolEntry {
  const createdAt = new Date(Date.UTC(2026, 9, 11, 9, 0, index * 2)).toISOString();
  return withToolStep({
    arguments: {
      reason: "Download the October statement",
      tabId: "tab-preview",
      site,
    },
    callId: `preview-sign-in-${index}`,
    completedAt: createdAt,
    createdAt,
    id: `tool:preview:sign-in-${index}`,
    integration: null,
    isError: false,
    kind: "tool",
    output: { text: JSON.stringify(result) },
    runId: "run_00000000-0000-4000-8000-000000000004",
    state: "done",
    streamText: "",
    tool: { name: tool, namespace: "opensteer" },
  });
}

function fulfilled(response: PasswordSignInRequestResponse, index: number): Request {
  return mockPasswordSignInRequest({ index, response, status: "fulfilled" });
}

function ResolvedView() {
  const receipts: RequestReceiptEntry[] = endings.map(([, request]) => ({
    createdAt: request.resolvedAt ?? request.createdAt,
    id: `request:${request.id}`,
    kind: "request",
    outcome: passwordSignInReceipt(request),
    requestId: request.id,
    requestKind: request.kind,
    runId: request.originatingRunId,
    succeeded: passwordSignInOutcome(request)?.signedIn ?? false,
    title: request.presentation.title,
  }));
  return (
    <main style={pageStyle}>
      <div style={{ display: "grid", gap: 16 }}>
        {endings.map(([label, request]) => (
          <section className="card card__form" key={request.id}>
            <span className="eyebrow eyebrow--micro">{label}</span>
            <PasswordSignInRequestBody client={client} disabled={false} request={request} />
          </section>
        ))}
      </div>
      <h2 className="settings-group__title" style={{ marginTop: 32 }}>
        In the transcript
      </h2>
      <AgentTranscript entries={receipts} />
      <h2 className="settings-group__title" style={{ marginTop: 32 }}>
        Agent sign-ins in the transcript
      </h2>
      <AgentTranscript entries={autonomous.map(signInStep) satisfies TranscriptEntry[]} />
    </main>
  );
}

function SuggestionView() {
  const runId = "run_00000000-0000-4000-8000-000000000004";
  const at = "2026-10-11T09:00:00.000Z";
  const entries: TranscriptEntry[] = [
    {
      author: { displayName: "You", kind: "human", principalId: "user:preview" },
      body: "Pull this month’s card spend from Brex",
      createdAt: at,
      id: "preview-ask",
      kind: "message",
      messageKind: "input",
      runId: null,
    },
    {
      ...signInStep(
        {
          tool: "saved_login_request",
          result: {
            status: "unavailable",
            site: "https://brex.com",
            reason: search.get("need") === "no-login" ? "no-saved-login" : "passwords-not-set-up",
          },
        },
        0,
      ),
      runId,
    },
    {
      author: { cause: "preview", kind: "platform" },
      body: "I can’t sign in to Brex yet: Opensteer Passwords has no login for it. You can add one, or sign in yourself in the Brex tab.",
      createdAt: at,
      id: "preview-reply",
      kind: "message",
      messageKind: "assistant",
      runId,
    },
    {
      createdAt: at,
      error: null,
      id: `run:${runId}`,
      kind: "run",
      replyMessageId: "preview-reply",
      runId,
      status: "completed",
    },
  ];
  return (
    <div style={{ margin: "0 auto", maxWidth: 720, padding: 24 }}>
      <AgentTranscript
        conversation={!search.has("work")}
        entries={entries}
        renderPasswordsSuggestion={(offer) => <PasswordsSuggestion offer={offer} />}
      />
    </div>
  );
}

function App() {
  if (view === "resolved") return <ResolvedView />;
  if (view === "cards") return <CardsView />;
  return (
    <MemoryRouter initialEntries={[view === "settings" ? "/settings/passwords" : "/visual"]}>
      <div className="app-shell">
        <main className="app-shell__main">
          <Routes>
            <Route element={<Shell />}>
              <Route element={<SettingsShell />} path="settings">
                <Route element={<SettingsSectionRoute section="passwords" />} path="passwords" />
                <Route element={<SettingsSectionRoute section="chrome" />} path="chrome" />
              </Route>
              <Route element={view === "suggestion" ? <SuggestionView /> : <CardView />} path="*" />
            </Route>
          </Routes>
        </main>
      </div>
    </MemoryRouter>
  );
}

/** The Mac's side, as `&state=` and `&card=` describe it. */
function passwordsBridge(): OpensteerDesktopBridge {
  const status = previewStatus(settingsState);
  let statusListener: ((next: DesktopPasswordsStatus) => void) | null = null;
  const fake: Pick<
    OpensteerDesktopBridge,
    "onPasswordsStatusChanged" | "passwordsOpen" | "passwordsStatus"
  > = {
    onPasswordsStatusChanged: (listener) => {
      statusListener = listener;
      return () => undefined;
    },
    passwordsOpen: async () => {
      if (view === "suggestion") statusListener?.(previewStatus("ready"));
      else window.alert("The Passwords window opens.");
    },
    passwordsStatus: async () => {
      if (settingsState === "broken") {
        throw new Error("The Opensteer app couldn’t reach Opensteer Passwords.");
      }
      return status;
    },
  };
  // The page reaches only the Passwords members; nothing else on it asks the bridge.
  return fake as unknown as OpensteerDesktopBridge;
}

function previewStatus(state: string): DesktopPasswordsStatus {
  const available = (
    vault: "needs-reset" | "not-set-up" | "ready",
    agentSignIns: "off" | "on",
    development = false,
  ): DesktopPasswordsStatus => ({
    availability: "available",
    broker: { agentSignIns, personFill: agentSignIns, personSave: agentSignIns, vault },
    development,
  });
  switch (state) {
    case "not-set-up":
      return available("not-set-up", "off");
    case "needs-reset":
      return available("needs-reset", "off");
    case "ready-off":
      return available("ready", "off");
    case "development":
      return available("ready", "on", true);
    case "unsupported":
      return { availability: "unsupported", reason: "hardware" };
    case "unsupported-platform":
      return { availability: "unsupported", reason: "platform" };
    case "unsupported-os":
      return { availability: "unsupported", reason: "os" };
    case "unavailable":
      return {
        availability: "unavailable",
        message: "Opensteer Passwords isn’t responding. Quit and reopen Opensteer.",
      };
    default:
      return available("ready", "on");
  }
}

const pageStyle = { margin: "48px auto", padding: 16, width: "min(760px, 100%)" } as const;

const container = document.getElementById("root");
if (!container) throw new Error("Missing root");
createRoot(container).render(
  <ToastProvider>
    <App />
  </ToastProvider>,
);
