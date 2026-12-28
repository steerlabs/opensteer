import { clientLoginId, clientScopeKey } from "@opensteer/client/connections";
import type { StoredMessage } from "@opensteer/client/host";
import { createId, ModelSelectionSchema } from "@opensteer/core";
import { expect, it } from "vitest";
import {
  composerDraftKey,
  createComposerDraftStore,
  homeDraftId,
  type DraftStorage,
} from "../components/composer-drafts.js";
import { restoreComposerDraft } from "./message-outbox.js";

function memoryStorage(): DraftStorage {
  const entries = new Map<string, string>();
  return {
    getItem: (key) => entries.get(key) ?? null,
    key: (index) => [...entries.keys()][index] ?? null,
    get length() {
      return entries.size;
    },
    removeItem: (key) => void entries.delete(key),
    setItem: (key, value) => void entries.set(key, value),
  };
}

it("keeps the computer chosen for the current draft when editing a waiting start", () => {
  const storage = memoryStorage();
  const drafts = createComposerDraftStore(() => storage);
  const scope = {
    authorityKey: "host",
    deploymentId: "deployment",
    viewerId: "viewer",
    loginId: clientLoginId("login"),
  };
  const key = composerDraftKey(
    { deploymentId: scope.deploymentId, userId: scope.viewerId },
    { kind: "task", draftId: homeDraftId },
  );
  const target = { environmentId: createId("environment"), scope: clientScopeKey(scope)! };
  expect(drafts.update(key, { text: "Check this branch", workspaceTarget: target })).toBe(true);
  expect(drafts.read(key)?.workspaceTarget).toEqual(target);

  const environmentId = createId("environment");
  const entry: StoredMessage = {
    localId: "queued",
    createdAt: new Date().toISOString(),
    order: 1,
    phase: "restoring",
    attempted: false,
    command: {
      type: "thread.start",
      idempotencyKey: "queued",
      environmentId,
      execution: {
        accessMode: "approval-required",
        harnessInstanceId: createId("harnessInstance"),
        modelSelection: ModelSelectionSchema.parse({
          modelId: "muse",
          options: {},
          providerId: "meta",
        }),
      },
      content: [{ type: "text", text: "Review these edits" }],
    } as StoredMessage["command"],
  };
  expect(restoreComposerDraft(drafts, scope, entry, environmentId)).toBe("restored");
  const reopened = createComposerDraftStore(() => storage).read(key);
  expect(reopened?.text).toBe("Review these edits\n\nCheck this branch");
  expect(reopened?.workspaceTarget).toEqual(target);
});
