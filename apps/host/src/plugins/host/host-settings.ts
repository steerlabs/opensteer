/**
 * Settings the Home makes for a new-format plugin (`Settings.generated()`): a random secret per
 * setting, made once when a build first declares it and kept for the plugin's life, sealed in the
 * Home's database under a context naming the plugin and the setting.
 */
import { createHash, randomBytes } from "node:crypto";
import type { AesGcmSecretVault } from "@opensteer/access";
import type { PluginHostStore } from "@opensteer/database";
import type { Description } from "@opensteer/plugin-host/protocol";
import { canonicalJson } from "@opensteer/shared/canonicalJson";

type Vault = Pick<AesGcmSecretVault, "seal" | "open">;
type Store = Pick<PluginHostStore, "settings" | "generateSettings">;

const context = (pluginId: string, name: string) => ({
  purpose: "plugin-host-setting",
  recordId: name,
  scope: `plugin:${pluginId}`,
});

export class HostSettings {
  readonly #vault: Vault;
  readonly #store: Store;
  constructor(vault: Vault, store: Store) {
    this.#vault = vault;
    this.#store = store;
  }

  /** Makes a value for each generated setting that has none; a stored value is never replaced. */
  async generate(pluginId: string, description: Pick<Description, "settings">): Promise<void> {
    const stored = new Set((await this.#store.settings(pluginId)).map(({ name }) => name));
    const missing = description.settings.filter(
      ({ kind, name }) => kind === "generated" && !stored.has(name),
    );
    const values = await Promise.all(
      missing.map(async ({ name }) => {
        const sealed = await this.#vault.seal(
          { value: randomBytes(32).toString("base64url") },
          context(pluginId, name),
        );
        return { name, encryptedValue: sealed.envelope.toString("base64") };
      }),
    );
    if (values.length) await this.#store.generateSettings(pluginId, values);
  }

  /** The plugin's values by name, and a version that changes whenever one does. */
  async read(pluginId: string): Promise<{ values: Record<string, string>; version: string }> {
    const values: Record<string, string> = {};
    for (const { name, encryptedValue } of await this.#store.settings(pluginId)) {
      const opened = await this.#vault.open(
        Buffer.from(encryptedValue, "base64"),
        context(pluginId, name),
      );
      if (typeof opened.value === "string") values[name] = opened.value;
    }
    const version = createHash("sha256").update(canonicalJson(values)).digest("hex");
    return { values, version };
  }
}
