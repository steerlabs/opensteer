import type { NativeOAuthIdentity } from "@opensteer/client/auth";
import {
  clientLoginId,
  clientScopeKey,
  type DeploymentConnectionInput,
} from "@opensteer/client/connections";
import {
  BrowserPreferences,
  createMessageOutboxStorage,
  messageStorageFingerprint,
  type BrowserPreferencesStorage,
} from "@opensteer/client/host";
import { MemoryPrivateFilesystem } from "@opensteer/client/test-support";
import { ControlPlaneAccountIdSchema } from "@opensteer/control-plane-protocol";
import {
  createId,
  DeploymentIdSchema,
  opensteerMobileAccountOAuthCallback,
  opensteerMobileHostOAuthCallback,
  opensteerMobileOAuthClientId,
  type DeploymentId,
} from "@opensteer/core";
import { encodeBase64Url } from "@opensteer/shared/base64url";
import { beforeEach, expect, it, vi } from "vitest";
import { asInput, testDeploymentConnection } from "../../test-support/deployment-fixtures.js";
import { MemorySecureStore } from "../platform/memory-secure-store.js";
import { createSecureRecordStore } from "../platform/secure-record-store.js";
import { createMockHostPort } from "./mock-host-port.js";

const alert = vi.hoisted(() => vi.fn());
vi.mock("react-native", () => ({ Alert: { alert }, Platform: { OS: "ios" } }));

const { MobileClient } = await import("./mobile-client.js");
const { confirmPhoneLeaves, signOutOfAccount } = await import("../screens/phone-sign-out.js");

const depAccount = DeploymentIdSchema.parse("dep_0192f4a1-1111-4000-8000-000000000001");
const depManual = DeploymentIdSchema.parse("dep_0192f4a1-4444-4000-8000-000000000004");
const depLeftover = DeploymentIdSchema.parse("dep_0192f4a1-6666-4000-8000-000000000006");
const accountOrigin = "https://accounts.opensteer.test";
const accountSubject1 = ControlPlaneAccountIdSchema.parse(
  "acct_0192f4a1-7777-4000-8000-000000000007",
);
const accountSubject2 = ControlPlaneAccountIdSchema.parse(
  "acct_0192f4a1-8888-4000-8000-000000000008",
);

const oauthIdentity: NativeOAuthIdentity = {
  accountCallback: opensteerMobileAccountOAuthCallback,
  application: "mobile",
  clientId: opensteerMobileOAuthClientId,
  hostCallback: opensteerMobileHostOAuthCallback,
};

function accountIdToken(subject: string = accountSubject1): string {
  const encode = (value: unknown) =>
    encodeBase64Url(new TextEncoder().encode(JSON.stringify(value)));
  const now = Math.floor(Date.now() / 1_000);
  return `${encode({ alg: "EdDSA", typ: "JWT" })}.${encode({
    aud: opensteerMobileOAuthClientId,
    auth_time: now - 60,
    email: "mobile@opensteer.test",
    exp: now + 3_600,
    iss: accountOrigin,
    sub: subject,
  })}.${"s".repeat(86)}`;
}

function memoryPreferencesStorage(): BrowserPreferencesStorage {
  const map = new Map<string, string>();
  return {
    keys: () => [...map.keys()],
    getItem: (key) => map.get(key) ?? null,
    setItem: (key, value) => void map.set(key, value),
    removeItem: (key) => void map.delete(key),
  };
}

function makeOutboxStore(privateFiles: MemoryPrivateFilesystem) {
  const outboxFolder = "/private/message-outbox";
  return createMessageOutboxStorage({
    read: async (key) => {
      const bytes = await privateFiles.readFile(`${outboxFolder}/${key}.json`, 20 * 1024 * 1024);
      return bytes === null ? null : new TextDecoder().decode(bytes);
    },
    write: async (key, value) => {
      await privateFiles.ensureDirectory(outboxFolder);
      await privateFiles.writeFileAtomic(`${outboxFolder}/${key}.json`, value);
    },
    remove: async (key) => {
      await privateFiles.removeFile(`${outboxFolder}/${key}.json`);
    },
    keys: async () =>
      (await privateFiles.listFiles(outboxFolder)).flatMap((name) =>
        name.endsWith(".json") ? [name.slice(0, -".json".length)] : [],
      ),
  });
}

function makeClient(options?: {
  readonly privateFiles?: MemoryPrivateFilesystem;
  readonly browsingChoices?: BrowserPreferencesStorage;
  readonly subject?: () => string;
}) {
  const privateFiles = options?.privateFiles ?? new MemoryPrivateFilesystem();
  const browsingChoices = options?.browsingChoices ?? memoryPreferencesStorage();
  const opened: string[] = [];
  const forgottenMessages: { scope: unknown; uris: readonly (string | null)[] }[] = [];
  const forgottenDrafts: { scope: unknown; uris: readonly (string | null)[] }[] = [];
  const subject = options?.subject ?? (() => accountSubject1);
  const client = new MobileClient({
    accountOrigin,
    browsingChoiceStorage: browsingChoices,
    catalogFilePath: "/private/deployments.json",
    quietSeenFilePath: "/private/quiet-seen.json",
    draftsFilePath: "/private/drafts.json",
    usageNoticesFilePath: "/private/usage-notices.json",
    forgetDraftFiles: (scope, uris) => {
      forgottenDrafts.push({ scope, uris });
    },
    forgetMessageFiles: (scope, uris) => {
      forgottenMessages.push({ scope, uris });
    },
    fetch: async (input) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (url.endsWith("/revoke")) return new Response(null, { status: 200 });
      if (url.endsWith("/token"))
        return Response.json({
          access_token: `account-access-${"a".repeat(24)}`,
          expires_in: 3_600,
          id_token: accountIdToken(subject()),
          refresh_token: `account-refresh-${"r".repeat(24)}`,
          token_type: "Bearer",
        });
      return new Response("{}");
    },
    hostPort: createMockHostPort(),
    oauthIdentity,
    openAuthorization: async (url) => {
      opened.push(url);
    },
    openIntegrationAuthorization: async () => {
      throw new Error("Unused");
    },
    privateFiles,
    randomBytes: (size) => new Uint8Array(size).fill(7),
    records: createSecureRecordStore({ keyPrefix: "test", secureStore: new MemorySecureStore() }),
    selectionFilePath: "/private/selection.json",
    signedOutFilePath: "/private/signed-out.json",
  });
  return {
    client,
    privateFiles,
    opened,
    outboxStore: makeOutboxStore(privateFiles),
    browsingChoices,
    forgottenMessages,
    forgottenDrafts,
  };
}

async function signInTestAccount(
  client: InstanceType<typeof MobileClient>,
  opened: string[],
): Promise<void> {
  await client.oauth.beginAccountSignIn();
  const authorization = new URL(opened.at(-1)!);
  const callback = new URL(opensteerMobileAccountOAuthCallback);
  callback.searchParams.set("code", "account-code");
  callback.searchParams.set("iss", accountOrigin);
  callback.searchParams.set("state", authorization.searchParams.get("state")!);
  await client.oauth.handleCallback(callback.toString());
}

function accountHome(
  deploymentId: DeploymentId,
  subject = accountSubject1,
): DeploymentConnectionInput {
  return asInput(
    testDeploymentConnection({
      deploymentId,
      name: "Account Studio",
      source: { kind: "account", issuer: accountOrigin, subject },
    }),
  );
}

function manualHome(deploymentId: DeploymentId, name = "Manual Lab"): DeploymentConnectionInput {
  return asInput(
    testDeploymentConnection({
      deploymentId,
      name,
      source: { kind: "manual" },
    }),
  );
}

function outboxScope(deploymentId: DeploymentId, viewerId: string) {
  return {
    authorityKey: "https://route.example.com",
    deploymentId,
    viewerId,
    loginId: clientLoginId(createId("authSession")),
  };
}

function pictureAttachment(uri: string) {
  return {
    attachmentId: null,
    localUri: uri,
    mediaType: "image/png",
    name: "photo.png",
    sizeBytes: 128,
    status: "staged" as const,
  };
}

beforeEach(() => {
  alert.mockReset();
});

it("keeps a manual Opensteer's drafts, pictures, waiting messages, and choices on account sign-out, and counts only the account's", async () => {
  const { client, opened, outboxStore, browsingChoices, forgottenMessages, forgottenDrafts } =
    makeClient();
  try {
    await client.initialize();
    await signInTestAccount(client, opened);
    await client.catalog.upsert(accountHome(depAccount));
    await client.catalog.upsert(manualHome(depManual));

    const userId = createId("user");
    const threadAccount = createId("thread");
    const threadManual = createId("thread");
    const scopeAccount = outboxScope(depAccount, userId);
    const scopeManual = outboxScope(depManual, userId);
    const accountMsgPic = "file:///private/attachment-drafts/acct-msg.png";
    const manualMsgPic = "file:///private/attachment-drafts/manual-msg.png";
    const accountDraftPic = "file:///private/attachment-drafts/acct-draft.png";
    const manualDraftPic = "file:///private/attachment-drafts/manual-draft.png";

    await outboxStore.put(scopeAccount, {
      localId: "msg-acct",
      command: {
        type: "thread.sendMessage",
        threadId: threadAccount,
        content: [{ type: "text", text: "Waiting on account Opensteer" }],
        delivery: "queue",
        idempotencyKey: "msg-acct",
      },
      createdAt: "2026-12-01T00:00:00.000Z",
      order: 1,
      attempted: false,
      phase: "waiting",
      localAttachmentUris: [accountMsgPic],
    });
    await outboxStore.put(scopeManual, {
      localId: "msg-manual",
      command: {
        type: "thread.sendMessage",
        threadId: threadManual,
        content: [{ type: "text", text: "Waiting on manual Opensteer" }],
        delivery: "queue",
        idempotencyKey: "msg-manual",
      },
      createdAt: "2026-12-01T00:00:00.000Z",
      order: 1,
      attempted: false,
      phase: "waiting",
      localAttachmentUris: [manualMsgPic],
    });

    await client.drafts.load();
    await client.drafts.writeDraft(depAccount, userId, threadAccount, "Account draft");
    await client.drafts.writeDraftAttachments(depAccount, userId, threadAccount, [
      pictureAttachment(accountDraftPic),
    ]);
    await client.drafts.writeDraft(depManual, userId, threadManual, "Manual draft");
    await client.drafts.writeDraftAttachments(depManual, userId, threadManual, [
      pictureAttachment(manualDraftPic),
    ]);
    await client.drafts.flush();

    const prefs = new BrowserPreferences(browsingChoices);
    prefs.setScope({ deploymentId: depAccount, userId });
    prefs.pinnedItems = ["plugin:trip"];
    prefs.showSearchSuggestions = false;
    prefs.pickBrowser({ kind: "guest" });
    prefs.setScope({ deploymentId: depManual, userId });
    prefs.showSearchSuggestions = false;
    prefs.pickBrowser({ kind: "guest" });

    // The question before signing out of the account counts only the account's, not the manual one.
    const counts = await client.countUnsent(null);
    expect(counts.messages).toBe(1);
    expect(counts.drafts).toBe(1);
    signOutOfAccount({ client, notifications: null, cloudIds: new Set() }, vi.fn());
    await vi.waitFor(() => expect(alert).toHaveBeenCalledTimes(1));
    const accountDetail = (alert.mock.calls[0] as [string, string])[1];
    expect(accountDetail).toContain("1 message and 1 draft haven't been sent yet.");
    expect(accountDetail).not.toContain("You may lose unsent drafts");

    await client.signOutAccount({ review: counts.review ?? null });

    expect(await outboxStore.load(scopeAccount)).toEqual([]);
    expect(forgottenMessages).toEqual([
      {
        scope: { deploymentId: depAccount, threadId: threadAccount, userId },
        uris: [accountMsgPic],
      },
    ]);
    expect(client.drafts.readDraft(depAccount, userId, threadAccount)).toBeNull();
    expect(forgottenDrafts).toEqual([
      {
        scope: { deploymentId: depAccount, threadId: threadAccount, userId },
        uris: [accountDraftPic],
      },
    ]);
    const reopened = new BrowserPreferences(browsingChoices);
    reopened.setScope({ deploymentId: depAccount, userId });
    expect(reopened.pinnedItems).toEqual(["plugin:trip"]);
    expect(reopened.showSearchSuggestions).toBe(false);

    // Everything belonging to the manual Opensteer stays intact.
    expect(await outboxStore.load(scopeManual)).toHaveLength(1);
    const manualDraft = client.drafts.readDraft(depManual, userId, threadManual);
    expect(manualDraft?.text).toBe("Manual draft");
    expect(manualDraft?.attachments?.[0]?.localUri).toBe(manualDraftPic);
    expect(browsingChoices.keys().some((key) => key.includes(depManual))).toBe(true);
  } finally {
    client.dispose();
  }
});

it("clears unlisted leftovers and outgoing account data on account switch, while keeping manual data and same-account re-sign-in", async () => {
  const privateFiles = new MemoryPrivateFilesystem();
  const browsingChoices = memoryPreferencesStorage();
  let activeSubject: string = accountSubject1;
  const first = makeClient({ privateFiles, browsingChoices, subject: () => activeSubject });
  const userId = createId("user");
  const threadAccount = createId("thread");
  const threadManual = createId("thread");
  const threadLeftover = createId("thread");
  const scopeAccount = outboxScope(depAccount, userId);
  const scopeManual = outboxScope(depManual, userId);
  const scopeLeftover = outboxScope(depLeftover, userId);

  try {
    await first.client.initialize();
    await first.client.catalog.upsert(accountHome(depAccount, accountSubject1));
    await first.client.catalog.upsert(manualHome(depManual));
    const prefs = new BrowserPreferences(browsingChoices);
    prefs.setScope({ deploymentId: depAccount, userId });
    prefs.pinnedItems = ["plugin:trip"];
    prefs.setScope({ deploymentId: depManual, userId });
    prefs.pinnedItems = ["plugin:maps"];

    await first.outboxStore.put(scopeAccount, {
      localId: "msg-switch-acct",
      command: {
        type: "thread.sendMessage",
        threadId: threadAccount,
        content: [{ type: "text", text: "Account 1 message" }],
        delivery: "queue",
        idempotencyKey: "msg-switch-acct",
      },
      createdAt: "2026-12-01T00:00:00.000Z",
      order: 1,
      attempted: false,
      phase: "waiting",
    });
    await first.outboxStore.put(scopeManual, {
      localId: "msg-switch-manual",
      command: {
        type: "thread.sendMessage",
        threadId: threadManual,
        content: [{ type: "text", text: "Manual message" }],
        delivery: "queue",
        idempotencyKey: "msg-switch-manual",
      },
      createdAt: "2026-12-01T00:00:00.000Z",
      order: 1,
      attempted: false,
      phase: "waiting",
    });
    await first.outboxStore.put(scopeLeftover, {
      localId: "msg-switch-leftover",
      command: {
        type: "thread.sendMessage",
        threadId: threadLeftover,
        content: [{ type: "text", text: "Leftover unlisted message" }],
        delivery: "queue",
        idempotencyKey: "msg-switch-leftover",
      },
      createdAt: "2026-12-01T00:00:00.000Z",
      order: 1,
      attempted: false,
      phase: "waiting",
    });

    await first.client.drafts.load();
    await first.client.drafts.writeDraft(depAccount, userId, threadAccount, "Account 1 draft");
    await first.client.drafts.writeDraft(depManual, userId, threadManual, "Manual draft");
    await first.client.drafts.writeDraft(depLeftover, userId, threadLeftover, "Leftover draft");
    await first.client.drafts.flush();

    // Signing back into the same account after expiry keeps that account's drafts and messages.
    await signInTestAccount(first.client, first.opened);
    expect(await first.outboxStore.load(scopeAccount)).toHaveLength(1);
    expect(first.client.drafts.readDraft(depAccount, userId, threadAccount)?.text).toBe(
      "Account 1 draft",
    );

    // Switching to another account clears the outgoing account and unlisted leftovers, keeping manual.
    activeSubject = accountSubject2;
    await signInTestAccount(first.client, first.opened);

    const reopened = new BrowserPreferences(browsingChoices);
    reopened.setScope({ deploymentId: depAccount, userId });
    expect(reopened.pinnedItems).toEqual([]);
    reopened.setScope({ deploymentId: depManual, userId });
    expect(reopened.pinnedItems).toEqual(["plugin:maps"]);
    expect(await first.outboxStore.load(scopeAccount)).toEqual([]);
    expect(await first.outboxStore.load(scopeLeftover)).toEqual([]);
    expect(await first.outboxStore.load(scopeManual)).toHaveLength(1);
    expect(first.client.drafts.readDraft(depAccount, userId, threadAccount)).toBeNull();
    expect(first.client.drafts.readDraft(depLeftover, userId, threadLeftover)).toBeNull();
    expect(first.client.drafts.readDraft(depManual, userId, threadManual)?.text).toBe(
      "Manual draft",
    );
  } finally {
    first.client.dispose();
  }
});

it("clears only the signed-out Opensteer on single sign-out without touching another or a prefix-similar id", async () => {
  const { client, outboxStore, browsingChoices, forgottenMessages, forgottenDrafts } = makeClient();
  try {
    await client.initialize();
    await client.catalog.upsert(manualHome(depAccount, "Studio"));
    await client.catalog.upsert(manualHome(depManual, "Lab"));

    const userId = createId("user");
    const threadA = createId("thread");
    const threadB = createId("thread");
    const scopeA = outboxScope(depAccount, userId);
    const scopeB = outboxScope(depManual, userId);
    const picA = "file:///private/attachment-drafts/a.png";
    const draftPicA = "file:///private/attachment-drafts/a-draft.png";

    await outboxStore.put(scopeA, {
      localId: "msg-a",
      command: {
        type: "thread.sendMessage",
        threadId: threadA,
        content: [{ type: "text", text: "Waiting on A" }],
        delivery: "queue",
        idempotencyKey: "msg-a",
      },
      createdAt: "2026-12-01T00:00:00.000Z",
      order: 1,
      attempted: false,
      phase: "waiting",
      localAttachmentUris: [picA],
    });
    await outboxStore.put(scopeB, {
      localId: "msg-b",
      command: {
        type: "thread.sendMessage",
        threadId: threadB,
        content: [{ type: "text", text: "Waiting on B" }],
        delivery: "queue",
        idempotencyKey: "msg-b",
      },
      createdAt: "2026-12-01T00:00:00.000Z",
      order: 1,
      attempted: false,
      phase: "waiting",
    });

    const prefs = new BrowserPreferences(browsingChoices);
    prefs.setScope({ deploymentId: depAccount, userId });
    prefs.pinnedItems = ["plugin:trip"];
    prefs.showSearchSuggestions = false;
    prefs.pickBrowser({ kind: "guest" });
    prefs.setScope({ deploymentId: depManual, userId });
    prefs.pickBrowser({ kind: "guest" });
    prefs.setScope({ deploymentId: `${depAccount}2`, userId });
    prefs.pickBrowser({ kind: "guest" });

    await client.drafts.load();
    await client.drafts.writeDraft(depAccount, userId, threadA, "Draft on A");
    await client.drafts.writeDraftAttachments(depAccount, userId, threadA, [
      pictureAttachment(draftPicA),
    ]);
    await client.drafts.writeDraft(depManual, userId, threadB, "Draft on B");
    await client.drafts.flush();

    const counts = await client.countUnsent(depAccount);
    await client.signOut(depAccount, counts.review);

    expect(await outboxStore.load(scopeA)).toEqual([]);
    expect(forgottenMessages).toEqual([
      { scope: { deploymentId: depAccount, threadId: threadA, userId }, uris: [picA] },
    ]);
    expect(forgottenDrafts).toEqual([
      { scope: { deploymentId: depAccount, threadId: threadA, userId }, uris: [draftPicA] },
    ]);
    expect(client.drafts.readDraft(depAccount, userId, threadA)).toBeNull();
    const reopened = new BrowserPreferences(browsingChoices);
    reopened.setScope({ deploymentId: depAccount, userId });
    expect(reopened.pinnedItems).toEqual(["plugin:trip"]);
    expect(browsingChoices.keys().some((key) => key.includes(`${depAccount}2`))).toBe(true);
    expect(await outboxStore.load(scopeB)).toHaveLength(1);
    expect(client.drafts.readDraft(depManual, userId, threadB)?.text).toBe("Draft on B");
    expect(browsingChoices.keys().some((key) => key.includes(depManual))).toBe(true);
  } finally {
    client.dispose();
  }
});

it("reads the true unsent count for an unattached Opensteer", async () => {
  const { client, outboxStore } = makeClient();
  try {
    await client.initialize();
    await client.catalog.upsert(manualHome(depAccount, "Studio"));
    await client.catalog.upsert(manualHome(depManual, "Lab"));

    const userId = createId("user");
    const threadB = createId("thread");
    const scopeB = outboxScope(depManual, userId);

    await outboxStore.put(scopeB, {
      localId: "msg-unattached-1",
      command: {
        type: "thread.sendMessage",
        threadId: threadB,
        content: [{ type: "text", text: "Waiting 1" }],
        delivery: "queue",
        idempotencyKey: "msg-unattached-1",
      },
      createdAt: "2026-12-01T00:00:00.000Z",
      order: 1,
      attempted: false,
      phase: "waiting",
    });
    await outboxStore.put(scopeB, {
      localId: "msg-unattached-2",
      command: {
        type: "thread.sendMessage",
        threadId: threadB,
        content: [{ type: "text", text: "Waiting 2" }],
        delivery: "queue",
        idempotencyKey: "msg-unattached-2",
      },
      createdAt: "2026-12-01T00:00:00.000Z",
      order: 2,
      attempted: false,
      phase: "waiting",
    });
    await client.drafts.load();
    await client.drafts.writeDraftAttachments(depManual, userId, threadB, [
      pictureAttachment("file:///private/attachment-drafts/unattached.png"),
    ]);
    await client.drafts.flush();

    confirmPhoneLeaves(
      { name: "Lab", phone: null, agents: null, client, deploymentId: depManual },
      vi.fn(),
    );
    await vi.waitFor(() => expect(alert).toHaveBeenCalledTimes(1));
    const detail = (alert.mock.calls[0] as [string, string])[1];
    expect(detail).toContain("2 messages and 1 draft haven't been sent yet.");
    expect(detail).not.toContain("You may lose unsent drafts");
  } finally {
    client.dispose();
  }
});

it.each([
  ["account", "busy"],
  ["account", "unreadable"],
  ["account", "new message"],
  ["one Opensteer", "busy"],
  ["one Opensteer", "unreadable"],
  ["one Opensteer", "new message"],
])(
  "signing out of %s asks about waiting messages and keeps what the question missed (%s)",
  async (target, state) => {
    const { client, opened, privateFiles, outboxStore } = makeClient();
    try {
      await client.initialize();
      if (target === "account") await signInTestAccount(client, opened);
      else await client.catalog.upsert(manualHome(depAccount, "Studio"));
      const scope = outboxScope(depAccount, createId("user"));
      const put = (key: string) =>
        outboxStore.put(scope, {
          localId: key,
          command: {
            type: "thread.sendMessage",
            threadId: createId("thread"),
            idempotencyKey: key,
            delivery: "queue",
            content: [{ type: "text", text: key }],
          },
          createdAt: new Date().toISOString(),
          order: 1,
          attempted: false,
          phase: "waiting",
        });
      await put("first");
      const dir = "/private/message-outbox";
      const path = `${dir}/${(await privateFiles.listFiles(dir))[0]}`;
      if (state === "unreadable") await privateFiles.writeFileAtomic(path, "{");
      const read = privateFiles.readFile.bind(privateFiles);
      let busy = state === "busy";
      vi.spyOn(privateFiles, "readFile").mockImplementation(async (file, limit) => {
        if (busy && file === path) {
          busy = false;
          throw new Error("Not available");
        }
        return read(file, limit);
      });
      let finished: Promise<void> | undefined;
      const run = vi.fn((signOut: () => Promise<void>) => {
        finished = signOut();
      });
      if (target === "account")
        signOutOfAccount({ client, notifications: null, cloudIds: new Set() }, run);
      else
        confirmPhoneLeaves(
          { name: "Studio", phone: null, agents: null, client, deploymentId: depAccount },
          (...review) => run(() => client.signOut(depAccount, ...review)),
        );
      await vi.waitFor(() => expect(alert.mock.calls.length + run.mock.calls.length).toBe(1));
      expect(run).not.toHaveBeenCalled();
      const [, detail, actions] = alert.mock.calls[0]!;
      expect(detail).toContain(
        state === "new message" ? "1 message hasn't been sent" : "couldn't be read",
      );
      if (state === "new message") await put("later");
      actions.at(-1).onPress();
      expect(run).toHaveBeenCalledOnce();
      await finished;
      if (state === "unreadable")
        expect(new TextDecoder().decode((await read(path, 1024))!)).toBe("{");
      else
        expect((await outboxStore.load(scope)).map((row) => row.localId)).toEqual([
          state === "busy" ? "first" : "later",
        ]);
    } finally {
      client.dispose();
    }
  },
);

it("reads a waiting task in ~/x beside a reply in local storage", async () => {
  const files = new MemoryPrivateFilesystem();
  const storage = makeOutboxStore(files);
  const scope = outboxScope(depAccount, createId("user"));
  const owner = clientScopeKey(scope)!;
  const key = `message-outbox-v1-${messageStorageFingerprint(owner)}`;
  const waiting = { createdAt: new Date().toISOString(), attempted: false, phase: "waiting" };
  const content = [{ type: "text", text: "Save both readings" }];
  const entries = [
    {
      ...waiting,
      order: 1,
      localId: "new",
      command: { type: "thread.start", idempotencyKey: "new", folder: "~/x", content },
    },
    {
      ...waiting,
      order: 2,
      localId: "reply",
      command: {
        type: "thread.sendMessage",
        threadId: createId("thread"),
        idempotencyKey: "reply",
        delivery: "queue",
        content,
      },
    },
  ];
  const raw = JSON.stringify({ version: 1, scope: owner, entries });
  await files.ensureDirectory("/private/message-outbox");
  await files.writeFileAtomic(`/private/message-outbox/${key}.json`, raw);
  expect.soft(await storage.count!({ only: scope.deploymentId })).toBe(2);
  expect(await storage.load(scope)).toEqual(entries);
});

it.each(["remove", "markRemoved"] as const)(
  "keeps a waiting message and its file when the phone leaves without a count (%s)",
  async (action) => {
    const { client, outboxStore, forgottenMessages, forgottenDrafts, browsingChoices } =
      makeClient();
    try {
      await client.catalog.upsert(manualHome(depManual));
      await client.initialize();
      const userId = createId("user");
      const threadId = createId("thread");
      const scope = outboxScope(depManual, userId);
      const prefs = new BrowserPreferences(browsingChoices);
      prefs.setScope({ deploymentId: depManual, userId });
      prefs.pinnedItems = ["plugin:trip"];
      await client.drafts.load();
      await client.drafts.writeDraft(depManual, userId, threadId, "My draft");
      await client.drafts.writeDraftAttachments(depManual, userId, threadId, [
        pictureAttachment("file:///private/attachment-drafts/notes.png"),
      ]);
      await client.drafts.flush();
      const saved = await outboxStore.put(scope, {
        localId: "reading",
        command: {
          type: "thread.sendMessage",
          threadId: createId("thread"),
          idempotencyKey: "reading",
          delivery: "queue",
          content: [{ type: "text", text: "Keep this reading" }],
        },
        createdAt: new Date().toISOString(),
        order: 1,
        attempted: false,
        phase: "waiting",
        localAttachmentUris: ["file:///private/attachment-drafts/reading.png"],
      });
      await client[action](depManual);
      const reopened = new BrowserPreferences(browsingChoices);
      reopened.setScope({ deploymentId: depManual, userId });
      expect.soft(reopened.pinnedItems).toEqual(["plugin:trip"]);
      expect.soft(client.drafts.readDraft(depManual, userId, threadId)?.text).toBe("My draft");
      expect.soft(forgottenDrafts).toEqual([]);
      expect.soft(forgottenMessages).toEqual([]);
      expect(await outboxStore.load(scope)).toEqual([saved]);
    } finally {
      client.dispose();
    }
  },
);
