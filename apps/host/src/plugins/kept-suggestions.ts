import type { UserId } from "@opensteer/core";
import { installedUpstream, type PluginRecord } from "@opensteer/database";
import type { PluginCallResult } from "@opensteer/protocol";
import { z } from "zod";

const suggestionsSchema = z.object({
  items: z.array(z.object({ expiresAt: z.iso.datetime().optional() })),
});

interface Kept {
  readonly owner: UserId;
  readonly pluginId: string;
  /** The activation that answered. Any later one, also of the same version, may answer otherwise. */
  readonly activation: number;
  readonly result: PluginCallResult;
  /** When it was asked. A clock set back since may bring back what had expired. */
  readonly from: number;
  /** When its first suggestion expires: the plugin may then have another to give. */
  readonly until: number;
}

/** One read of the suggestions: what is kept for it, and where its own answer may be kept. */
export interface SuggestionsRead {
  readonly answer: PluginCallResult | undefined;
  readonly keep: (result: PluginCallResult) => void;
}

/**
 * What the Home's Suggestions plugin last answered. Every new-task screen reads it, which would
 * start the engine, for minutes, to hear the same answer again. It is held in memory, for one
 * owner and one activation, and only for the version the Home installed from the catalog: that one
 * reads nothing but its own data, and says when it changed. Whether the caller may read it at all
 * is the caller's to check, each time.
 */
export class KeptSuggestions {
  #kept: Kept | undefined;
  /** The read that may still be kept: the last one begun since the data may have changed. */
  #reading: { readonly pluginId: string } | undefined;

  /** Undefined for any call that is not the catalog's Suggestions plugin asked what it has. */
  read(
    owner: UserId,
    plugin: Pick<PluginRecord, "id" | "source" | "activeVersion" | "activationGeneration">,
    call: { readonly tool: string; readonly input: Readonly<Record<string, unknown>> },
    now = Date.now(),
  ): SuggestionsRead | undefined {
    const upstream = installedUpstream(plugin);
    if (
      upstream?.id !== "suggestions" ||
      upstream.installed.version !== plugin.activeVersion ||
      call.tool !== "get" ||
      Object.keys(call.input).length > 0
    )
      return undefined;
    const activation = plugin.activationGeneration;
    const kept = this.#kept;
    const stands =
      kept?.owner === owner &&
      kept.pluginId === plugin.id &&
      kept.activation === activation &&
      kept.from <= now &&
      kept.until > now;
    const reading = { pluginId: plugin.id };
    this.#reading = reading;
    return {
      answer: stands ? kept.result : undefined,
      keep: (result) => {
        if (this.#reading !== reading || result.status !== "completed") return;
        const items = suggestionsSchema.safeParse(result.value).data?.items;
        if (!items) return;
        const until = Math.min(
          ...items.map(({ expiresAt }) => (expiresAt ? Date.parse(expiresAt) : Infinity)),
        );
        this.#kept = { owner, pluginId: plugin.id, activation, result, from: now, until };
      },
    };
  }

  /** The plugin's data changed, or a call that may change it starts: the next read asks it. */
  changed(pluginId: string): void {
    if (this.#reading?.pluginId === pluginId) this.#reading = undefined;
    if (this.#kept?.pluginId === pluginId) this.#kept = undefined;
  }
}
