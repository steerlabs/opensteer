import type { PluginResourceCategory } from "./plugins.js";

export const pluginCategoryResources = {
  scheduledRuns: "plugin-scheduled-runs",
  workflowRuns: "plugin-workflow-runs",
  webhooks: "plugin-webhooks",
  webhookSources: "plugin-webhook-sources",
  schedules: "plugin-schedules",
} as const satisfies Record<PluginResourceCategory, string>;

export const pluginChangeResources = ["plugin", ...Object.values(pluginCategoryResources)] as const;

export const personalResourceKinds = [
  "settings",
  "identity",
  "owner-profile",
  "environment",
  "machine",
  "harness",
  "harness-catalog",
  "tab",
  "tab-layout",
  "browser-profile",
  "browser-placement",
  "browser-home",
  "browser-availability",
  ...pluginChangeResources,
  "plugin-engine",
] as const;

/** Kinds whose revision a personal commit bumps; the rest change only at runtime. */
export const durablePersonalResourceKinds = personalResourceKinds.filter(
  (kind) => kind === "plugin" || !kind.startsWith("plugin-"),
);
export type DurablePersonalResourceKind = (typeof durablePersonalResourceKinds)[number];
