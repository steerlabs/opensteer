import type { WebhookSubscription } from "@opensteer/plugin-engine-sdk/core";
import { createHash } from "node:crypto";
import { keysetPage } from "./keyset-page.js";
import {
  pluginDetailPageMax,
  pluginDetailPreview,
  pluginStaleRunText,
} from "@opensteer/protocol/plugins";
import { jsonBytes, operations } from "./engine-protocol.js";
import { z } from "zod";

type Detail = z.infer<typeof operations.detail.output>;
export function skillsPage(raw: unknown, cursor?: string) {
  const detail = operations.detail.output
    .pick({ plugin: true, skills: true })
    .strip()
    .parse(JSON.parse(JSON.stringify(raw)));
  const page = keysetPage(
    (detail.skills?.skills ?? []).map(({ name, description }) => ({
      key: `${name.slice(0, 240)}\u0000${createHash("sha256").update(name).digest("hex")}`,
      name: name.slice(0, 240),
      description: String(description ?? "").slice(0, 2_000),
    })),
    (item) => item.key,
    {
      scope: `skills\u0000${detail.plugin.id}\u0000${detail.plugin.activeVersion}`,
      cursor,
      max: pluginDetailPageMax,
    },
  );
  return { ...page, items: page.items.map(({ key: _key, ...item }) => item) };
}
export function detailPreview(raw: unknown): Detail {
  const detail = operations.detail.output
    .omit({ skillCount: true })
    .parse(JSON.parse(JSON.stringify(raw)));
  const skills = detail.skills?.skills
    .map((item) => ({
      name: item.name.slice(0, 240),
      description: item.description.slice(0, 2_000),
    }))
    .sort((a, b) => a.name.localeCompare(b.name));
  return {
    ...detail,
    skillCount: skills?.length ?? 0,
    skills: detail.skills && {
      ...detail.skills,
      skills: skills!.slice(0, pluginDetailPreview.skills),
    },
  };
}

const definitionsMax = 25;
const definitionBytes = 8_192;
const definitionList = z.array(z.looseObject({ name: z.string() }));
/** Declarations an agent reads beside history: the first few, each small, without output schemas. */
export function agentDefinitions(raw: unknown) {
  const parsed = definitionList.safeParse(JSON.parse(JSON.stringify(raw ?? null)));
  if (!parsed.success) return null;
  return parsed.data
    .slice(0, definitionsMax)
    .map(({ outputSchema: _outputSchema, ...entry }) =>
      jsonBytes(entry) <= definitionBytes
        ? entry
        : { name: entry.name.slice(0, 240), truncated: true },
    );
}
/** The subscription facts a shared plugin exposes, without the callback address,
 * account binding or the identity of the person who set it up. */
export function sharedWebhook({
  id,
  name,
  status,
  failure,
  createdAt,
}: Pick<WebhookSubscription, "id" | "name" | "status" | "failure" | "createdAt">) {
  return { id, name, status, failure, createdAt };
}
/** A workflow run as an agent reads it: a stale end says plainly what to do. */
export function agentWorkflowRun<R extends { status: string }>(run: R) {
  return {
    ...run,
    outputIncluded: "output" in run,
    ...("error" in run && run.error === "stale" ? { error: pluginStaleRunText.workflow } : {}),
  };
}
/** A scheduled run as an agent reads it: a stale end says plainly what to do. */
export function agentScheduledRun<
  R extends { failure: string | null; owner?: string; requestId?: string | null },
>(run: R, shared = false) {
  const { owner: _owner, requestId: _requestId, ...facts } = run;
  const visible = shared ? facts : run;
  return run.failure === "stale" ? { ...visible, failure: pluginStaleRunText.schedule } : visible;
}
/** An agent reads a bounded preview of the output of a finished run. */
export function previewOutput<R extends { status: string }>(run: R) {
  if (!("output" in run)) return run;
  const text = JSON.stringify(run.output) ?? "null";
  return { ...run, output: { preview: text.slice(0, 512), truncated: text.length > 512 } };
}
