import { everythingAgentGrant } from "@opensteer/core";
import "@fontsource-variable/inter/wght.css";
import "@fontsource-variable/fraunces/wght.css";
import "@fontsource-variable/fraunces/wght-italic.css";
import "./styles/index.css";
import { createRoot } from "react-dom/client";
import { MockHostClient, mockConnectedAgents, mockSignInStatusFetch } from "@opensteer/client/mock";
import type { AgentConnectionConsent } from "@opensteer/protocol";
import { McpAuthorization, McpAuthorizationLaunch } from "./components/mcp-authorization.js";

/**
 * Visual QA for an agent's sign-in, on the preview's own mock so every answer is the one a Home
 * would give. `?view=` picks the page:
 *
 *   consent  the consent on a device that did not start the sign-in (default)
 *            `&scene=code` an agent nobody chose to connect, its code to type (482913)
 *            `&scene=expected` Claude, which the person just chose to connect
 *            `&scene=two` two sign-ins that both say they are Claude
 *   launch   the page that started it, nobody signed in
 *            `&scene=waiting` its code, waiting; `=finished` answered on another device a
 *            moment after it opens; `=expired` ended (expired, or too many wrong codes)
 */
const search = new URLSearchParams(location.search);
const view = search.get("view") ?? "consent";
const scene = search.get("scene") ?? (view === "launch" ? "waiting" : "code");
const requestId = "visualsignin0000000000000000000000000000000";
const later = new Date(Date.now() + 10 * 60_000).toISOString();

const claude = mockConnectedAgents("seeded").connections.find(({ label }) => label === "Claude")!;
function claudeSignIn(id: string): AgentConnectionConsent {
  return {
    requestId: id,
    clientName: "Claude",
    redirectUri: "https://claude.ai/api/mcp/auth_callback",
    resource: "https://opensteer.example.com/internal/v1/mcp",
    expiresAt: later,
    identity: claude.identity!,
    identityAtConsent: claude.identityAtConsent!,
  };
}
const grok: AgentConnectionConsent = {
  requestId,
  clientName: "Grok",
  redirectUri: "https://grok.com/oauth/callback",
  resource: "https://opensteer.example.com/internal/v1/mcp",
  expiresAt: later,
  ...mockConnectedAgents("seeded").connections.find(({ label }) => label === "Grok")!.identity,
};

async function start(): Promise<MockHostClient> {
  if (view === "launch" || scene === "code")
    return new MockHostClient({
      latencyMs: 120,
      connectionConsent: { ...grok, identity: undefined } as AgentConnectionConsent,
      connectionConsentCode: "482913",
    });
  const client = new MockHostClient({ latencyMs: 120 });
  await client.dispatch({
    type: "connection.intent.create",
    agent: "claude",
    idempotencyKey: "visual-intent",
  });
  client.arriveSignIn({ consent: claudeSignIn(requestId), code: "482913" });
  if (scene === "two")
    client.arriveSignIn({ consent: claudeSignIn(`${"z".repeat(42)}1`), code: "137904" });
  return client;
}

const client = await start();
if (view === "launch" && scene === "finished")
  setTimeout(
    () =>
      void client.dispatch({
        type: "connection.authorize",
        requestId,
        idempotencyKey: "visual-answer",
        decision: {
          kind: "approve",
          label: "Grok",
          accessMode: "approval-required",
          grant: everythingAgentGrant,
          confirmationCode: "482913",
        },
      }),
    600,
  );

const container = document.getElementById("root");
if (!container) throw new Error("Missing root");
createRoot(container).render(
  view === "launch" ? (
    <McpAuthorizationLaunch
      deploymentId="dep_00000000-0000-4000-8000-000000000001"
      fetch={mockSignInStatusFetch(client)}
      finish={() => undefined}
      requestId={scene === "expired" ? "unknownsignin000000000000000000000000000000" : requestId}
    />
  ) : (
    <McpAuthorization client={client} finish={() => undefined} requestId={requestId} />
  ),
);
