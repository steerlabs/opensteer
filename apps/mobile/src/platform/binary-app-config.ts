import { requireOptionalNativeModule } from "expo";

/**
 * The app config this binary was built with.
 *
 * `Constants.expoConfig` is the running update's: under a mobile UI build the Home served, it is
 * the config that build was exported with (`extra.expoClient`), which knows nothing of this
 * binary's own build inputs. A fact about the binary — what `app.config.ts` stated when it was
 * built — is read here, from the config embedded at build time, whatever JavaScript is running.
 */
export function binaryAppConfig(): { readonly extra?: Readonly<Record<string, unknown>> } | null {
  const embedded = requireOptionalNativeModule<{ readonly manifest?: unknown }>(
    "ExponentConstants",
  )?.manifest;
  // Android hands the config over as JSON text, iOS as an object.
  try {
    const config: unknown = typeof embedded === "string" ? JSON.parse(embedded) : embedded;
    return config !== null && typeof config === "object"
      ? (config as { readonly extra?: Readonly<Record<string, unknown>> })
      : null;
  } catch {
    return null;
  }
}
