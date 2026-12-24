import { createHash } from "node:crypto";
import { DeviceThingIdSchema, type DeviceThingId } from "@opensteer/core";
import { canonicalJson } from "@opensteer/shared/canonicalJson";
import type { PluginHostProvider } from "./engine-protocol.js";

// Local tools and plugins get disjoint address roots, so neither can take the other's name.
// The short identity suffix keeps a local tool's address stable when another one shares its name.
const suffix = (value: string) => createHash("sha256").update(value).digest("hex").slice(0, 8);

const featurePrefix = "app_device_";
export function isLocalProviderId(id: string): boolean {
  return id.startsWith(featurePrefix) || id.startsWith("app_server_");
}

/** An iPhone's own feature, such as its Photos, is a provider named by its device and itself. */
export function deviceFeatureProviderId(id: DeviceThingId): string {
  return `${featurePrefix}${id}`;
}

export function deviceFeatureProvider(plugin: string): DeviceThingId | null {
  if (!plugin.startsWith(featurePrefix)) return null;
  return DeviceThingIdSchema.safeParse(plugin.slice(featurePrefix.length)).data ?? null;
}

export function pluginNamespace(slug: string): string {
  return /^(?:local|plugin)-/u.test(slug) ? `plugin-${slug.slice(0, 45)}-${suffix(slug)}` : slug;
}

export function localNamespace(slug: string, id: string): string {
  const end = `-${suffix(id)}`;
  if (slug.startsWith("local-") && slug.endsWith(end)) return slug;
  return `local-${slug.slice(0, 48).replace(/-+$/u, "")}${end}`;
}

export const versionOf = (value: unknown) =>
  `dpl_${createHash("sha256").update(canonicalJson(value)).digest("hex").slice(0, 32)}`;

/**
 * What a local tool is, as an agent is told of it, and where. An update of its plugin or a restart
 * that leaves it as it was is nothing to a call that was already on its way; one that was allowed on
 * a computer goes to no other.
 */
export const localToolVersion = (
  { place }: Pick<PluginHostProvider, "place">,
  tool: PluginHostProvider["tools"][number],
) => versionOf([place ?? null, tool]);

/** The tools a connected agent's call or program was admitted with, by name, as one version. */
export const localToolsVersion = (tools: Readonly<Record<string, string>>) => versionOf(tools);

/** The engine's address rule: a DNS label, never one of its reserved roots. */
export function slugify(value: string): string {
  const label = value
    .normalize("NFKD")
    .toLowerCase()
    .replace(/[̀-ͯ]/gu, "")
    .replace(/[^a-z0-9]+/gu, "-")
    .replace(/^-+|-+$/gu, "")
    .slice(0, 63)
    .replace(/-+$/u, "");
  return !label || ["search", "constructor", "prototype", "then"].includes(label)
    ? `local-${label || "tool"}`
    : label;
}

// The engine renders canonical tool names as JavaScript dot/bracket expressions.
export function localToolPath(slug: string, tool?: string): string {
  return (
    "tools" +
    (tool === undefined ? slug : `${slug}.${tool}`)
      .split(".")
      .map((segment) =>
        /^[A-Za-z_$][\w$]*$/u.test(segment) ? `.${segment}` : `[${JSON.stringify(segment)}]`,
      )
      .join("")
  );
}
