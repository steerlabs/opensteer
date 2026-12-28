import { createDecipheriv, randomBytes } from "node:crypto";
import { HostNotificationPublicationSchema } from "@opensteer/control-plane-protocol";
import { notificationPreviewAad } from "./notification-preview.js";
import { createId } from "@opensteer/core";
import type { NotificationPublication } from "@opensteer/database";
import { describe, expect, it } from "vitest";
import {
  NotificationPublicationClient,
  type NotificationPublicationTarget,
} from "./notification-publication-client.js";
const deploymentId = createId("deployment");
const hostInstanceId = createId("hostInstance");
const accountId = `acct_${crypto.randomUUID()}`;
const target: NotificationPublicationTarget = {
  controlApiOrigin: new URL("https://accounts.opensteer.invalid"),
  hostCredential: `osc_${"a".repeat(43)}`,
};
function entry(overrides: Partial<NotificationPublication> = {}): NotificationPublication {
  return {
    title: "Private title",
    body: "Private body",
    eventId: createId("event"),
    expiresAt: new Date("2026-09-14T12:15:00.000Z"),
    id: createId("notification"),
    kind: "request-opened",
    messageId: null,
    occurredAt: new Date("2026-09-14T12:00:00.000Z"),
    requestId: createId("request"),
    runId: null,
    sequence: "42",
    threadId: createId("thread"),
    userId: createId("user"),
    connectionId: null,
    ...overrides,
  };
}
function acknowledgement(notificationId: string): Response {
  return new Response(
    JSON.stringify({
      accepted: true,
      deliveries: 1,
      notificationId,
    }),
    {
      headers: {
        "content-type": "application/json",
      },
      status: 202,
    },
  );
}
function clientAnswering(response: () => Response): NotificationPublicationClient {
  return new NotificationPublicationClient({
    deploymentId,
    fetch: async () => response(),
    hostInstanceId,
    target: async () => target,
  });
}
describe("NotificationPublicationClient", () => {
  it.each([false, true, "access"] as const)(
    "seals each recipient installation's decided text with the publication routing bytes (taskless: %s)",
    async (taskless) => {
      const published = entry({
        ...(taskless ? { threadId: null, requestId: null } : {}),
        ...(taskless === "access"
          ? { kind: "agent-access", agentConnectionId: createId("agentConnection") }
          : {}),
        title: "[Private title](opensteer:future)",
        body: "[Private body](/private/secret.txt)",
      });
      const key = randomBytes(32).toString("base64url");
      const keys = ["preview-installation-a", "preview-installation-b"].map((installationId) => ({
        accountId,
        installationId,
        keyId: randomBytes(16).toString("base64url"),
        key,
      }));
      let body = "";
      const client = new NotificationPublicationClient({
        deploymentId,
        hostInstanceId,
        target: async () => target,
        previews: {
          keys: async (userId, accountIds) => {
            expect(userId).toBe(published.userId);
            expect(accountIds).toEqual([accountId]);
            return keys;
          },
        },
        fetch: async (_url, init) => {
          body = String(init?.body);
          return acknowledgement(published.id);
        },
      });
      await client.publish({
        entry: published,
        recipientAccountIds: [accountId],
        signal: new AbortController().signal,
      });
      expect(body).not.toContain(published.title);
      expect(body).not.toContain(published.body);
      expect(body).not.toContain(key);
      const publication = HostNotificationPublicationSchema.parse(JSON.parse(body));
      expect(publication.previews).toHaveLength(2);
      expect(publication.previews![0]!.preview.nonce).not.toBe(
        publication.previews![1]!.preview.nonce,
      );
      for (const { installationId, preview } of publication.previews!) {
        const ciphertext = Buffer.from(preview.ciphertext, "base64url");
        const decipher = createDecipheriv(
          "aes-256-gcm",
          Buffer.from(key, "base64url"),
          Buffer.from(preview.nonce, "base64url"),
        );
        decipher.setAAD(
          notificationPreviewAad({
            deploymentId,
            notificationId: published.id,
            installationId,
            keyId: preview.keyId,
            kind: published.kind,
            expiresAt: publication.expiresAt,
            deepLink:
              taskless === "access"
                ? `com.opensteer.mobile:/deployments/${deploymentId}/agents/${published.agentConnectionId}`
                : taskless
                  ? `com.opensteer.mobile:/deployments/${deploymentId}/needs-you`
                  : `com.opensteer.mobile:/deployments/${deploymentId}/threads/${published.threadId}?requestId=${published.requestId}`,
          }),
        );
        decipher.setAuthTag(ciphertext.subarray(-16));
        expect(
          JSON.parse(
            Buffer.concat([
              decipher.update(ciphertext.subarray(0, -16)),
              decipher.final(),
            ]).toString("utf8"),
          ),
        ).toEqual({
          version: 1,
          title: "Private title",
          body: taskless === "access" ? published.body : "Private body",
        });
      }
      expect(
        HostNotificationPublicationSchema.safeParse({
          ...publication,
          expiresAt: "invalid",
        }).success,
      ).toBe(false);
      const first = publication.previews![0]!;
      expect(
        HostNotificationPublicationSchema.safeParse({
          ...publication,
          previews: [first, first],
        }).success,
      ).toBe(false);
      expect(
        HostNotificationPublicationSchema.safeParse({
          ...publication,
          recipientAccountIds: [`acct_${crypto.randomUUID()}`],
        }).success,
      ).toBe(false);
      expect(
        HostNotificationPublicationSchema.safeParse({
          ...publication,
          expiresAt: publication.expiresAt.replace(".000Z", "Z"),
        }).success,
      ).toBe(false);
    },
  );
  it("falls back to the generic alert when an Account without previews rejects them", async () => {
    const published = entry();
    const bodies: Record<string, unknown>[] = [];
    const client = new NotificationPublicationClient({
      deploymentId,
      hostInstanceId,
      target: async () => target,
      previews: {
        keys: async () => [
          {
            accountId,
            installationId: "preview-installation-a",
            keyId: randomBytes(16).toString("base64url"),
            key: randomBytes(32).toString("base64url"),
          },
        ],
      },
      fetch: async (_url, init) => {
        const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
        bodies.push(body);
        // The Account before sealed previews parsed publications strictly.
        return "previews" in body
          ? new Response("", {
              status: 400,
            })
          : acknowledgement(published.id);
      },
    });
    await expect(
      client.publish({
        entry: published,
        recipientAccountIds: [accountId],
        signal: new AbortController().signal,
      }),
    ).resolves.toEqual({
      status: "published",
    });
    expect(bodies).toHaveLength(2);
    expect(bodies[1]).not.toHaveProperty("previews");
    expect(bodies[1]).toEqual(
      Object.fromEntries(Object.entries(bodies[0]!).filter(([key]) => key !== "previews")),
    );
  });
  it("posts identifiers and the audience to the Account, and nothing else", async () => {
    const published = entry({
      kind: "reply-published",
      messageId: createId("message"),
      requestId: null,
      runId: createId("run"),
    });
    const calls: {
      readonly body: string;
      readonly init: RequestInit;
      readonly url: string;
    }[] = [];
    const client = new NotificationPublicationClient({
      deploymentId,
      fetch: async (input, init) => {
        calls.push({
          body: String(init?.body ?? ""),
          init: init ?? {},
          url: input.toString(),
        });
        return acknowledgement(published.id);
      },
      hostInstanceId,
      target: async () => target,
    });
    await client.publish({
      entry: published,
      recipientAccountIds: [accountId],
      signal: new AbortController().signal,
    });
    expect(calls[0]?.url).toBe("https://accounts.opensteer.invalid/v1/host/notifications");
    expect(calls[0]?.init.method).toBe("POST");
    expect(new Headers(calls[0]?.init.headers).get("authorization")).toBe(
      `Bearer ${target.hostCredential}`,
    );
    // No title, body, Thread name or person: those stay on this Deployment.
    expect(JSON.parse(calls[0]?.body ?? "{}")).toEqual({
      deploymentId,
      eventId: published.eventId,
      expiresAt: "2026-09-14T12:15:00.000Z",
      hostInstanceId,
      kind: "reply-published",
      messageId: published.messageId,
      notificationId: published.id,
      occurredAt: "2026-09-14T12:00:00.000Z",
      recipientAccountIds: [accountId],
      requestId: null,
      runId: published.runId,
      schemaVersion: 1,
      sequence: "42",
      threadId: published.threadId,
    });
  });
  it("omits the message for a notification that names none", async () => {
    const published = entry();
    let body: unknown;
    const client = new NotificationPublicationClient({
      deploymentId,
      fetch: async (_input, init) => {
        body = JSON.parse(String(init?.body ?? "{}"));
        return acknowledgement(published.id);
      },
      hostInstanceId,
      target: async () => target,
    });
    await client.publish({
      entry: published,
      recipientAccountIds: [accountId],
      signal: new AbortController().signal,
    });
    expect(body).not.toHaveProperty("messageId");
    expect(body).toMatchObject({
      kind: "request-opened",
      requestId: published.requestId,
    });
  });
  it.each([400, 401, 403, 404, 409, 302])("does not retry HTTP %i", async (status) => {
    await expect(
      clientAnswering(
        () =>
          new Response("", {
            status,
          }),
      ).publish({
        entry: entry(),
        recipientAccountIds: [accountId],
        signal: new AbortController().signal,
      }),
    ).resolves.toEqual({
      status: "failed",
      reason: `Notification publication API returned HTTP ${status}`,
      // Refused before the account took it: known never sent.
      sent: "never",
    });
  });
  it.each([429, 500, 503])("retries HTTP %i", async (status) => {
    await expect(
      clientAnswering(
        () =>
          new Response("", {
            status,
          }),
      ).publish({
        entry: entry(),
        recipientAccountIds: [accountId],
        signal: new AbortController().signal,
      }),
    ).resolves.toEqual({
      status: "retry",
      reason: `Notification publication API returned HTTP ${status}`,
    });
  });
  it("does not retry an invalid acknowledgement", async () => {
    await expect(
      clientAnswering(() => acknowledgement(createId("notification"))).publish({
        entry: entry(),
        recipientAccountIds: [accountId],
        signal: new AbortController().signal,
      }),
    ).resolves.toEqual({
      status: "failed",
      reason: "Notification publication API returned an invalid acknowledgement",
      // A success the Home could not read: the account may well have published it.
      sent: "maybe",
    });
  });
  it("warns when the Account has no push configured", async () => {
    const client = clientAnswering(
      () =>
        new Response(
          JSON.stringify({
            error: {
              reason: "push-not-configured",
            },
          }),
          {
            status: 404,
          },
        ),
    );
    await expect(
      client.publish({
        entry: entry(),
        recipientAccountIds: [accountId],
        signal: new AbortController().signal,
      }),
    ).resolves.toEqual({
      status: "push-not-configured",
    });
  });
  it("quietly skips a Host with no Account channel", async () => {
    const client = new NotificationPublicationClient({
      deploymentId,
      hostInstanceId,
      target: async () => null,
      fetch: async () => {
        throw new Error("must not be called");
      },
    });
    await expect(
      client.publish({
        entry: entry(),
        recipientAccountIds: [accountId],
        signal: new AbortController().signal,
      }),
    ).resolves.toEqual({
      status: "no-target",
    });
  });
  it("asks the hand-off immediately before each request leaves, and sends nothing on a refusal", async () => {
    const order: string[] = [];
    let admit = true;
    const fetch: typeof globalThis.fetch = async (_url, init) => {
      order.push(JSON.parse(String(init?.body)).previews ? "post-sealed" : "post-generic");
      return new Response("", { status: 400 });
    };
    const client = new NotificationPublicationClient({
      deploymentId,
      fetch,
      hostInstanceId,
      previews: {
        keys: async () => {
          order.push("keys");
          return [];
        },
      },
      target: async () => {
        order.push("target");
        return target;
      },
    });
    const handOff = async () => {
      order.push("hand-off");
      return admit;
    };
    await expect(
      client.publish({
        entry: entry(),
        recipientAccountIds: [accountId],
        signal: new AbortController().signal,
        handOff,
      }),
    ).resolves.toMatchObject({ status: "failed", sent: "never" });
    expect(order).toEqual(["target", "keys", "hand-off", "post-generic"]);
    order.length = 0;
    admit = false;
    await expect(
      client.publish({
        entry: entry(),
        recipientAccountIds: [accountId],
        signal: new AbortController().signal,
        handOff,
      }),
    ).resolves.toEqual({ status: "withdrawn" });
    expect(order).toEqual(["target", "keys", "hand-off"]);
  });
});
