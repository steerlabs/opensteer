import { callPluginTool } from "../plugins/index.js";
import type { HostClient, HostSnapshot } from "./client.js";
import { mutationIdempotencyKey, unwrapRpcResult } from "./host-session-client.js";
import type { TaskStarter } from "./task-starters.js";

/** The key the Home records the Suggestions plugin it installed under, in Personal settings. */
export const homeSuggestionsKey = "suggestions";

export type HomeSetupState = "offered" | "started" | "done" | "dismissed";

export interface HomeSuggestion {
  readonly id: string;
  readonly title: string;
  readonly detail: string;
  readonly text: string;
  readonly expiresAt?: string;
}

export interface HomeSuggestionsData {
  readonly setup: HomeSetupState | null;
  readonly items: readonly HomeSuggestion[];
}

export const homeSetupStarter: TaskStarter & {
  readonly id: string;
  readonly featured: true;
  readonly home: true;
} = {
  id: "home-setup",
  title: "Set up Opensteer",
  detail: "Connect tools, set preferences, and tailor Opensteer",
  text: "Set up Opensteer. Load opensteer:home-setup and follow it.",
  featured: true,
  home: true,
};

/** The same way in for someone who began and did not finish: nothing else leads back to it. */
export const unfinishedHomeSetupStarter: typeof homeSetupStarter = {
  ...homeSetupStarter,
  title: "Finish setting up Opensteer",
  text: "Finish setting up Opensteer. Load opensteer:home-setup and follow it.",
};

function record(raw: unknown): Record<string, unknown> | undefined {
  if (typeof raw === "object" && raw !== null && !Array.isArray(raw))
    return raw as Record<string, unknown>;
  return undefined;
}

function unexpired(expiresAt: string | undefined, nowMs: number): boolean {
  return expiresAt === undefined || Date.parse(expiresAt) > nowMs;
}

export function parseHomeSuggestions(raw: unknown, nowMs = Date.now()): HomeSuggestionsData {
  const data = record(raw);
  const setup = data?.setup;
  const items: HomeSuggestion[] = [];
  if (Array.isArray(data?.items)) {
    for (const rawItem of data.items) {
      const item = record(rawItem);
      if (!item) continue;
      const { id, title, detail, text, expiresAt } = item;
      if (
        typeof id !== "string" ||
        id.length === 0 ||
        id === homeSetupStarter.id ||
        typeof title !== "string" ||
        typeof detail !== "string" ||
        typeof text !== "string" ||
        (expiresAt !== undefined && (typeof expiresAt !== "string" || !unexpired(expiresAt, nowMs)))
      )
        continue;
      items.push({ id, title, detail, text, ...(expiresAt === undefined ? {} : { expiresAt }) });
      if (items.length === 12) break;
    }
  }
  return {
    setup:
      setup === "offered" || setup === "started" || setup === "done" || setup === "dismissed"
        ? setup
        : null,
    items,
  };
}

/** The Suggestions plugin the Home installed, by the ID it recorded; null before it did. */
export function suggestionsPluginId(snapshot: Pick<HostSnapshot, "personalSettings">) {
  return snapshot.personalSettings?.defaultPlugins?.[homeSuggestionsKey] ?? null;
}

/** Whether that plugin is still installed with a version, and the person has not switched it off. */
export async function suggestionsPluginOn(
  client: Pick<HostClient, "rpc">,
  pluginId: string,
  signal?: AbortSignal,
): Promise<boolean> {
  const { plugins } = unwrapRpcResult(
    await client.rpc["plugins.installed.list"]({ pluginId }, signal ? { signal } : undefined),
  );
  return plugins.some(
    ({ id, decision, version }) => id === pluginId && decision !== "refuse" && version !== null,
  );
}

async function callSuggestions(
  client: Pick<HostClient, "rpc">,
  pluginId: string,
  tool: "get" | "dismiss" | "setSetup",
  input: Record<string, string>,
  signal?: AbortSignal,
): Promise<unknown> {
  const { result } = await callPluginTool(
    client,
    { pluginId, tool, input, idempotencyKey: mutationIdempotencyKey(`suggestions-${tool}`) },
    signal,
  );
  if (result.status !== "completed") throw new Error(result.reason);
  return result.value;
}

export async function readHomeSuggestions(
  client: Pick<HostClient, "rpc">,
  pluginId: string,
  signal?: AbortSignal,
  nowMs?: number,
): Promise<HomeSuggestionsData> {
  return parseHomeSuggestions(await callSuggestions(client, pluginId, "get", {}, signal), nowMs);
}

export async function dismissHomeSuggestion(
  client: Pick<HostClient, "rpc">,
  pluginId: string,
  id: string,
): Promise<void> {
  await callSuggestions(client, pluginId, "dismiss", { id });
}

export async function dismissHomeSetup(
  client: Pick<HostClient, "rpc">,
  pluginId: string,
): Promise<void> {
  await callSuggestions(client, pluginId, "setSetup", { state: "dismissed" });
}

export function buildHomeStarters(
  data: HomeSuggestionsData,
  options?: { readonly maxItems?: number; readonly nowMs?: number },
): readonly TaskStarter[] {
  if (data.setup === "offered") return [homeSetupStarter];
  if (data.setup === null) return [];
  const nowMs = options?.nowMs ?? Date.now();
  const items = data.items
    .filter(({ expiresAt }) => unexpired(expiresAt, nowMs))
    .map(({ id, title, detail, text }) => ({ id, title, detail, text }));
  return [...(data.setup === "started" ? [unfinishedHomeSetupStarter] : []), ...items].slice(
    0,
    Math.max(0, options?.maxItems ?? 3),
  );
}
