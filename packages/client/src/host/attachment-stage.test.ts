import type { Attachment } from "@opensteer/core";
import { expect, it, vi } from "vitest";
import { stageAttachment } from "./attachment-stage.js";
import type { HostClient } from "./client.js";

const hour = 60 * 60_000;
const file = { mediaType: "text/plain", name: "notes.txt", sizeBytes: 3 };
const row = (id: string, more: Partial<Attachment>) =>
  ({
    ...file,
    expiresAt: new Date(Date.now() + 24 * hour).toISOString(),
    id,
    messageId: null,
    state: "uploading",
    ...more,
  }) as Attachment;

/** Stages the file with a Host that holds `old` under its key, and makes a new one for any other. */
async function stage(old: Attachment, attachmentId: string | null = null) {
  const keys: string[] = [];
  const client = {
    createAttachment: async ({ idempotencyKey }: { readonly idempotencyKey: string }) => {
      keys.push(idempotencyKey);
      return idempotencyKey === "attachment:first" ? old : row("att-new", {});
    },
    getAttachment: async () => old,
    uploadAttachment: async ({ attachmentId: id }: { readonly attachmentId: string }) =>
      row(id, { state: "ready" }),
  } as unknown as HostClient;
  const onReserved = vi.fn();
  const staged = await stageAttachment(client, {
    ...file,
    attachmentId,
    deploymentId: "deployment",
    onReserved,
    reservationKey: "attachment:first",
    signal: new AbortController().signal,
    source: new Blob(["abc"]),
  });
  return { id: staged.id, keys, reserved: onReserved.mock.calls.flat() };
}

const ended = [
  ["being deleted", { state: "deleting" }],
  ["past its time", { state: "ready", expiresAt: new Date(Date.now() - hour).toISOString() }],
] as const;

it.each(ended)("uploads again when the file's own key names an upload %s", async (_name, more) => {
  expect(await stage(row("att-old", more))).toEqual({
    id: "att-new",
    keys: ["attachment:first", "attachment:replace:att-old"],
    reserved: ["att-new"],
  });
});

it.each(ended)("uploads again when the upload it knows is %s", async (_name, more) => {
  expect(await stage(row("att-old", more), "att-old")).toEqual({
    id: "att-new",
    keys: ["attachment:replace:att-old"],
    reserved: ["att-new"],
  });
});

it("keeps an upload that is still good, and refuses one a message holds", async () => {
  expect(await stage(row("att-old", { state: "ready" }))).toEqual({
    id: "att-old",
    keys: ["attachment:first"],
    reserved: ["att-old"],
  });
  await expect(
    stage(row("att-old", { state: "ready", messageId: "msg-1" as Attachment["messageId"] })),
  ).rejects.toMatchObject({ status: 409 });
});
