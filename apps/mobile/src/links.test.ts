import { applicationLinkState } from "./navigation-state.js";
import { resolveRefreshedApplicationLink, routeComputerLink } from "./links.js";
import {
  buildMobileDevicesDeepLink,
  buildMobileAgentDeepLink,
  createId,
  buildMobileThreadDeepLink,
  buildMobileAskDeepLink,
  DeploymentIdSchema,
  opensteerDesktopClient,
  opensteerMobileAccountOAuthCallback,
  opensteerMobileClient,
  opensteerMobileHostOAuthCallback,
  RequestIdSchema,
  ThreadIdSchema,
} from "@opensteer/core";
import { describe, expect, it, vi } from "vitest";
import { agentConnectionDeepLink } from "@opensteer/protocol";
import { resolveApplicationLink } from "./links.js";

const deploymentId = DeploymentIdSchema.parse("dep_0192f4a1-1111-4000-8000-000000000001");
const otherDeploymentId = DeploymentIdSchema.parse("dep_0192f4a1-2222-4000-8000-000000000002");
const threadId = ThreadIdSchema.parse("thr_0192f4a1-3333-4000-8000-000000000003");
const requestId = RequestIdSchema.parse("req_0192f4a1-4444-4000-8000-000000000004");

function link(overrides: { readonly requestId?: typeof requestId } = {}): string {
  return buildMobileThreadDeepLink({
    deploymentId,
    requestId: overrides.requestId ?? null,
    threadId,
  });
}

describe("a link with a company's address", () => {
  it("opens nothing on the phone, so it can start no joining", () => {
    const { applicationId } = opensteerMobileClient;
    const server = `server=${encodeURIComponent("https://evil.example")}`;
    for (const url of [
      `${applicationId}:/settings/company?${server}`,
      `${applicationId}:/deployments/${deploymentId}/settings/company?${server}`,
      `${applicationId}:/open?d=${deploymentId}&${server}`,
      `https://app.opensteer.com/settings/company?${server}`,
    ]) {
      const open = vi.fn();
      expect(resolveApplicationLink(url, [deploymentId])).toEqual({ kind: "ignore" });
      expect(routeComputerLink(url, open)).toBe(false);
      expect(open).not.toHaveBeenCalled();
    }
  });
});

describe("resolveApplicationLink", () => {
  it("opens an access notice on that agent’s page in the named Home", () => {
    const connectionId = createId("agentConnection");
    const url = buildMobileAgentDeepLink(deploymentId, connectionId);
    expect(resolveApplicationLink(url, [otherDeploymentId]).kind).toBe("unknown-deployment");
    expect(resolveApplicationLink(url + "?extra=1", [deploymentId]).kind).toBe("ignore");
    const outcome = resolveApplicationLink(url, [deploymentId]);
    if (outcome.kind !== "agent-access") throw new Error("Missing agent");
    expect(
      applicationLinkState(outcome, {
        selectedDeploymentId: null,
        select: async () => {},
      }).routes.at(-1),
    ).toEqual({
      name: "ConnectedAgent",
      params: { deploymentId, connectionId },
    });
  });
  it("reads a link to what is waiting only on a known deployment", () => {
    const link = buildMobileAskDeepLink(deploymentId);
    expect(resolveApplicationLink(link, [deploymentId])).toEqual({
      kind: "ask",
      deploymentId,
      requestId: null,
    });
    expect(resolveApplicationLink(link, [otherDeploymentId]).kind).toBe("unknown-deployment");
    expect(resolveApplicationLink(`${link}?approve=true`, [deploymentId])).toEqual({
      kind: "ignore",
    });
  });
  it("keeps the ask a link to what is waiting names", () => {
    expect(
      resolveApplicationLink(buildMobileAskDeepLink(deploymentId, requestId), [deploymentId]),
    ).toEqual({ kind: "ask", deploymentId, requestId });
  });
  it("opens the named Request when iOS delivers a link with an empty host", () => {
    const url = `com.opensteer.mobile:///deployments/${deploymentId}/needs-you?requestId=${requestId}`;
    expect(resolveApplicationLink(url, [deploymentId])).toEqual({
      kind: "ask",
      deploymentId,
      requestId,
    });
    expect(resolveApplicationLink(url, [otherDeploymentId]).kind).toBe("unknown-deployment");
    expect(resolveApplicationLink(`${url}&approve=true`, [deploymentId])).toEqual({
      kind: "ignore",
    });
  });
  it("opens a thread on a deployment this phone has", () => {
    expect(resolveApplicationLink(link(), [deploymentId])).toEqual({
      deploymentId,
      kind: "open",
      requestId: null,
      threadId,
    });
  });

  it("carries the request a notification is about", () => {
    expect(resolveApplicationLink(link({ requestId }), [deploymentId])).toEqual({
      deploymentId,
      kind: "open",
      requestId,
      threadId,
    });
  });

  it("says what to do about a computer this phone isn't signed in to", () => {
    const outcome = resolveApplicationLink(link(), [otherDeploymentId]);

    expect(outcome.kind).toBe("unknown-deployment");
    expect(outcome.kind === "unknown-deployment" ? outcome.detail : "").toContain("Sign in");
  });

  it.each([
    ["an OAuth callback the broker takes", `${opensteerMobileHostOAuthCallback}?code=abc`],
    [
      "another application's scheme",
      `com.example.other:/deployments/${deploymentId}/threads/${threadId}`,
    ],
    ["a web address", `https://opensteer.example/deployments/${deploymentId}/threads/${threadId}`],
    ["an unreadable identifier", "com.opensteer.mobile:/deployments/nope/threads/nope"],
    ["nonsense", "not a url at all"],
  ])("ignores %s", (_label, url) => {
    expect(resolveApplicationLink(url, [deploymentId])).toEqual({ kind: "ignore" });
  });
});

describe("devices links", () => {
  it("opens Devices for a known deployment and rejects unknown deployments", () => {
    const devicesUrl = buildMobileDevicesDeepLink(deploymentId);
    expect(resolveApplicationLink(devicesUrl, [deploymentId])).toEqual({
      deploymentId,
      kind: "devices",
    });
    expect(resolveApplicationLink(devicesUrl, [otherDeploymentId]).kind).toBe("unknown-deployment");
  });
});

describe("agent connection links", () => {
  const agentRequestId = "a".repeat(43);
  const agentLink = agentConnectionDeepLink(opensteerMobileClient.applicationId, {
    deploymentId,
    requestId: agentRequestId,
  });

  it("opens the request for review on a deployment this phone has", () => {
    expect(resolveApplicationLink(agentLink, [deploymentId])).toEqual({
      deploymentId,
      kind: "authorize-agent",
      requestId: agentRequestId,
    });
  });

  it("says what to do about a deployment this phone has never been added to", () => {
    expect(resolveApplicationLink(agentLink, [otherDeploymentId]).kind).toBe("unknown-deployment");
  });

  it("ignores the desktop app's link", () => {
    const desktop = agentConnectionDeepLink(opensteerDesktopClient.applicationId, {
      deploymentId,
      requestId: agentRequestId,
    });
    expect(resolveApplicationLink(desktop, [deploymentId])).toEqual({ kind: "ignore" });
  });
});

describe("computer URL boundary", () => {
  it("routes an unknown computer before consulting the Thread catalog", () => {
    const selected: Array<{ readonly id: string; readonly provider?: string }> = [];
    const id = "dep_0192f4a1-1111-4000-8000-000000000001";
    expect(
      routeComputerLink(`com.opensteer.mobile:/open?d=${id}`, (value, provider) =>
        selected.push({ id: value, ...(provider ? { provider } : {}) }),
      ),
    ).toBe(true);
    expect(
      routeComputerLink(`com.opensteer.mobile:/open?d=${id}&p=apple`, (value, provider) =>
        selected.push({ id: value, ...(provider ? { provider } : {}) }),
      ),
    ).toBe(true);
    expect(
      routeComputerLink(`com.opensteer.mobile:/open?d=${id}&p=invalid`, (value, provider) =>
        selected.push({ id: value, ...(provider ? { provider } : {}) }),
      ),
    ).toBe(true);
    expect(selected).toEqual([{ id }, { id, provider: "apple" }, { id }]);
    expect(
      routeComputerLink("com.opensteer.mobile:/oauth/account?code=x", (value) =>
        selected.push({ id: value }),
      ),
    ).toBe(false);
    expect(selected).toEqual([{ id }, { id, provider: "apple" }, { id }]);
  });
});

describe("removed pairing links", () => {
  const pairingUrl = `com.opensteer.mobile:/pair?o=${encodeURIComponent("https://mac.tailnet.ts.net")}&c=osp_${"A1_-".repeat(10)}abc`;

  it("ignores pairing links now that pairing codes are removed", () => {
    expect(resolveApplicationLink(pairingUrl, [])).toEqual({
      kind: "ignore",
    });
  });
});

describe("sign-in callbacks", () => {
  it("leaves the sign-in callbacks to the authorization broker", () => {
    const origin = "https://home.example";
    for (const callback of [
      `${opensteerMobileHostOAuthCallback}?code=c&state=s&iss=${encodeURIComponent(origin)}`,
      `${opensteerMobileAccountOAuthCallback}?code=c&state=s`,
    ])
      expect(resolveApplicationLink(callback, [deploymentId])).toEqual({ kind: "ignore" });
  });
});

describe("directory discovery for an external destination", () => {
  it.each([true, false])(
    "refreshes once before accepting or rejecting an unknown deployment (found: %s)",
    async (found) => {
      let known: readonly string[] = [];
      const refreshDirectory = vi.fn(async () => {
        known = found ? [deploymentId] : [];
      });
      const outcome = await resolveRefreshedApplicationLink(link(), {
        knownDeployments: async () => known,
        refreshDirectory,
      });
      expect(refreshDirectory).toHaveBeenCalledTimes(1);
      expect(outcome.kind).toBe(found ? "open" : "unknown-deployment");
      if (outcome.kind === "unknown-deployment") expect(outcome.detail).toContain("Sign in");
    },
  );
});
