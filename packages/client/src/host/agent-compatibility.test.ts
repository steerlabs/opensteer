import { createId } from "@opensteer/core";
import { describe, expect, it, vi } from "vitest";
import { agentAccessView } from "../access/agents.js";
import { ClientOperationError } from "../connections/operation-error.js";
import { mockAgentWork } from "../mock/mock-agent-work.js";
import { mockConnectedAgents } from "../mock/mock-connected-agents.js";
import { MockHostClient } from "../mock/mock-host-client.js";
import { signInCodeRefusal } from "./agent-sign-in.js";
import { workTrace } from "./agent-work-trace.js";
import { draftFromGrant, grantFromDraft } from "./connected-agent-view.js";
import {
  answerAgentConnection,
  browserOnUpdate,
  ConnectedAgentsClient,
  createAccessToken,
  makeDraftProfile,
} from "./connected-agents.js";
import { createHttpHostApiClient } from "./host-api-client.js";

function olderHome() {
  const scene = mockConnectedAgents("seeded");
  const consent = scene.connectionConsent!;
  const host = new MockHostClient({ latencyMs: 0, connectionConsent: consent });
  host.setBrowserProfileHomes(undefined);
  vi.spyOn(host, "getAccess").mockResolvedValue({ devices: [], plugins: [] });
  const choice = {
    label: "Helper",
    accessMode: "approval-required" as const,
    grant: { scope: "selected" as const, tasks: true, resources: [] },
    newBrowser: { homeRunnerId: null },
  };
  return { host, scene, consent, choice };
}

describe("an app connected to a Home without the new agent capabilities", () => {
  it("does not count a browser created at Allow as an existing sign-in", async () => {
    const { host, consent, choice } = olderHome();
    const dispatch = vi.spyOn(host, "dispatch");
    const snapshot = host.getSnapshot.bind(host);
    vi.spyOn(host, "getSnapshot").mockImplementation(() => ({
      ...snapshot(),
      signInConsentAvailable: true,
    }));
    try {
      await answerAgentConnection(host, consent, { kind: "approve", ...choice });
      expect(dispatch.mock.calls.map(([command]) => command.type)).toEqual([
        "browser.profile.create",
        "connection.authorize",
      ]);
      expect(JSON.stringify(dispatch.mock.calls)).not.toContain("sawSignInWarning");
    } finally {
      host.dispose();
    }
  });

  it("uses only old fields and calls for sign-in, tokens, edits and activity", async () => {
    const { host, scene, consent, choice } = olderHome();
    const dispatch = vi.spyOn(host, "dispatch");
    const resource = new ConnectedAgentsClient(host);
    const stop = resource.start();
    try {
      const before = host.getSnapshot().browserProfiles.length;
      await answerAgentConnection(host, consent, { kind: "approve", ...choice });
      const input = { ...choice, idempotencyKey: "create-token" };
      const token = await createAccessToken(host, input);
      await expect(createAccessToken(host, input)).resolves.toEqual(token);
      await vi.waitFor(() => expect(resource.getSnapshot().connections).toHaveLength(2));

      const { id, label, grant, grantRevision } = token.connection;
      const draft = draftFromGrant(grant);
      const edit = agentAccessView(await host.getAccess(), draft, choice.accessMode, {
        profiles: [],
        madeFor: { id, name: label },
      });
      const changed = await makeDraftProfile(host, label, {
        ...draft,
        newProfile: edit.newBrowser(null),
      });
      expect(browserOnUpdate(changed)).toBeNull();
      await resource.update(id, {
        grant: grantFromDraft(changed),
        expectedRevision: grantRevision,
      });

      const profiles = host.getSnapshot().browserProfiles.slice(before);
      expect(profiles).toHaveLength(3);
      const granted = profiles.map(({ id: profileId }) => ({ kind: "browser-profile", profileId }));
      const commands = dispatch.mock.calls.map(([command]) => command);
      expect(commands.map(({ type }) => type)).toEqual([
        "browser.profile.create",
        "connection.authorize",
        "browser.profile.create",
        "connection.token.create",
        "connection.token.create",
        "browser.profile.create",
        "connection.update",
      ]);
      expect(commands[1]).toMatchObject({
        decision: { grant: { tasks: true, resources: [granted[0]] } },
      });
      expect(commands[3]).toMatchObject({ grant: { tasks: true, resources: [granted[1]] } });
      expect(commands[4]).toEqual(commands[3]);
      expect(commands[6]).toMatchObject({
        grant: { tasks: true, resources: expect.arrayContaining(granted.slice(1)) },
      });
      expect(JSON.stringify(commands)).not.toMatch(/newBrowser|sawSignInWarning/u);

      const { operations } = mockAgentWork({
        now: new Date(),
        connections: scene.connections,
        userId: token.connection.userId,
      });
      const event = { ...operations.find(({ operation }) => operation.canReadCalls)!.operation };
      delete event.canReadCalls;
      expect(workTrace([event]).stretches[0]!.steps[0]!.callsId).toBeNull();

      const fetch = vi.fn();
      const rpc = createHttpHostApiClient({
        baseUrl: new URL(consent.resource),
        fetch,
        onAuthenticationRequired: vi.fn(),
        supports: () => false,
      });
      await expect(
        rpc["commands.dispatch"]({
          type: "connection.notice.dismiss",
          noticeId: createId("notification"),
          idempotencyKey: "dismiss",
        }),
      ).resolves.toMatchObject({ ok: false, error: { reason: "unsupported" } });
      expect(fetch).not.toHaveBeenCalled();
    } finally {
      stop();
      host.dispose();
    }
  });

  it("creates nothing on denial", async () => {
    const { host, consent } = olderHome();
    const dispatch = vi.spyOn(host, "dispatch");
    try {
      await answerAgentConnection(host, consent, { kind: "deny" });
      expect(dispatch.mock.calls.map(([command]) => command.type)).toEqual([
        "connection.authorize",
      ]);
    } finally {
      host.dispose();
    }
  });

  it.each(["connection.authorize", "connection.token.create"])(
    "removes only the new browser when %s is refused",
    async (refused) => {
      const { host, consent, choice } = olderHome();
      const before = host.getSnapshot().browserProfiles;
      const send = host.dispatch.bind(host);
      const dispatch = vi.spyOn(host, "dispatch").mockImplementation(async (command) => {
        if (command.type === refused) throw new Error("Refused");
        return send(command);
      });
      try {
        await expect(
          refused === "connection.authorize"
            ? answerAgentConnection(host, consent, { kind: "approve", ...choice })
            : createAccessToken(host, { ...choice, idempotencyKey: "refused" }),
        ).rejects.toThrow("Refused");
        expect(dispatch.mock.calls.map(([command]) => command.type)).toEqual([
          "browser.profile.create",
          refused,
          "browser.profile.delete",
        ]);
        expect(host.getSnapshot().browserProfiles).toEqual(before);
      } finally {
        host.dispose();
      }
    },
  );

  it("reports a wrong code even if cleanup fails and retries cleanup on refusal", async () => {
    const { host, consent, choice } = olderHome();
    host.arriveSignIn({ consent, code: "123456" });
    const before = host.getSnapshot().browserProfiles;
    const send = host.dispatch.bind(host);
    let deletes = 0;
    const dispatch = vi.spyOn(host, "dispatch").mockImplementation(async (command) => {
      if (command.type === "browser.profile.delete" && ++deletes === 1) throw new Error("Offline");
      return send(command);
    });
    try {
      const wrong = { ...choice, kind: "approve" as const, confirmationCode: "000000" };
      for (let attempt = 0; attempt < 2; attempt++) {
        const error = await answerAgentConnection(host, consent, wrong).catch((e: unknown) => e);
        expect(signInCodeRefusal(error)).toBe("mismatch");
      }
      expect(dispatch.mock.calls.map(([command]) => command.type)).toEqual([
        "browser.profile.create",
        "connection.authorize",
        "browser.profile.delete",
        "connection.authorize",
        "browser.profile.delete",
      ]);
      expect(host.getSnapshot().browserProfiles).toEqual(before);
    } finally {
      host.dispose();
    }
  });

  it("keeps the browser and reports the refusal when a lost reply cannot be replayed", async () => {
    const { host, choice } = olderHome();
    const before = host.getSnapshot().browserProfiles.length;
    const send = host.dispatch.bind(host);
    const refusal = new Error("That access token request can no longer be replayed.");
    const dispatch = vi
      .spyOn(host, "dispatch")
      .mockImplementationOnce(send)
      .mockImplementationOnce(async (command) => {
        await send(command);
        throw new ClientOperationError("Lost reply", "transient", { outcomeUnknown: true });
      })
      .mockRejectedValueOnce(refusal);
    try {
      const input = { ...choice, idempotencyKey: "retry" };
      await expect(createAccessToken(host, input)).rejects.toThrow("Lost reply");
      const profiles = host.getSnapshot().browserProfiles.slice(before);
      expect(profiles).toHaveLength(1);
      await expect(createAccessToken(host, input)).rejects.toBe(refusal);
      expect(dispatch).toHaveBeenCalledTimes(3);
      expect(dispatch.mock.calls[2]).toEqual(dispatch.mock.calls[1]);
      expect(host.getSnapshot().browserProfiles.slice(before)).toEqual(profiles);
    } finally {
      host.dispose();
    }
  });

  it("retries a lost token reply with the same browser, never deleting a live grant", async () => {
    const { host, choice } = olderHome();
    const before = host.getSnapshot().browserProfiles.length;
    const send = host.dispatch.bind(host);
    let lost = true;
    const dispatch = vi.spyOn(host, "dispatch").mockImplementation(async (command) => {
      const reply = await send(command);
      if (lost && command.type === "connection.token.create") {
        lost = false;
        throw new ClientOperationError("Lost reply", "transient", { outcomeUnknown: true });
      }
      return reply;
    });
    try {
      const input = { ...choice, idempotencyKey: "retry" };
      await expect(createAccessToken(host, input)).rejects.toThrow("Lost reply");
      const { connection } = await createAccessToken(host, input);
      const profiles = host.getSnapshot().browserProfiles.slice(before);
      expect(profiles).toHaveLength(1);
      expect(connection.grant).toMatchObject({
        resources: [{ kind: "browser-profile", profileId: profiles[0]!.id }],
      });
      expect(dispatch.mock.calls.map(([command]) => command.type)).toEqual([
        "browser.profile.create",
        "connection.token.create",
        "connection.token.create",
      ]);
      expect(dispatch.mock.calls[2]).toEqual(dispatch.mock.calls[1]);
      dispatch.mockRejectedValueOnce(new Error("Refused"));
      await expect(createAccessToken(host, input)).rejects.toThrow("Refused");
      expect(host.getSnapshot().browserProfiles.slice(before)).toEqual(profiles);
    } finally {
      host.dispose();
    }
  });
});
