import { classifyClientFailure } from "@opensteer/client/connections";
import { mutationIdempotencyKey, unwrapRpcResult, type HostClient } from "@opensteer/client/host";
import { callPluginTool } from "@opensteer/client/plugins";
import type { PersonalResourceKind } from "@opensteer/protocol/resources";
import {
  phoneScreensAppId,
  readPhoneLayout,
  readPhoneLayoutRows,
  type PhoneLayout,
  type PhoneLayoutRows,
  type PhoneLayoutSection,
  type UiBuild,
  type UiPlatformState,
} from "@opensteer/protocol";
import { useScreenRead } from "../ui/client-feedback.js";

/**
 * What a Home has chosen for this phone. A layout adds sections to the phone's own frame and may
 * bring the interface's own screens (`screens`: the page id they open under, while they are
 * served); everything else stays the standard interface.
 */
export type PhoneInterface =
  | { readonly kind: "standard" }
  | {
      readonly kind: "layout";
      readonly layout: PhoneLayout;
      readonly build: UiBuild;
      readonly screens: string | null;
    }
  /**
   * A layout is active but not drawn: `home`, the Home does not read its version; `app`, this
   * app does not (a newer layout than this app knows); `invalid`, it is not one this app reads.
   */
  | {
      readonly kind: "unserved";
      readonly reason: "home" | "app" | "invalid";
      readonly build: UiBuild;
    };

const standard: PhoneInterface = { kind: "standard" };

export function phoneInterfaceOf(mobile: UiPlatformState): PhoneInterface {
  const build = mobile.active;
  if (!build) return standard;
  if (!build.compatible || !mobile.layout) return { kind: "unserved", reason: "home", build };
  const read = readPhoneLayout(mobile.layout);
  if ("layout" in read)
    return {
      kind: "layout",
      layout: read.layout,
      build,
      screens: mobile.screens ? phoneScreensAppId(build.buildId) : null,
    };
  return { kind: "unserved", reason: read.unreadable === "version" ? "app" : "invalid", build };
}

/**
 * The Home's phone interface, read with `ui.get` and again whenever its settings move (an
 * activation, a publish, a Disconnect that reverts one): it applies without a relaunch. Each Home
 * has its own read through its own client.
 */
export function usePhoneInterface(hostClient: HostClient | null) {
  return useScreenRead(hostClient, {
    key: "phone-interface",
    label: "interface",
    remember: "across-mounts",
    read:
      hostClient === null
        ? null
        : async (signal) =>
            phoneInterfaceOf(
              unwrapRpcResult(await hostClient.rpc["ui.get"]({}, { signal })).platforms.mobile,
            ),
    subscribeInvalidation: (invalidate) =>
      hostClient?.watchPersonalResource(interfaceStaleWith, invalidate) ?? (() => undefined),
  });
}

/** The resource whose change makes the interface read stale, as Settings → Interface on web reads it. */
const interfaceStaleWith: PersonalResourceKind = "settings";

/** How long a section's tool may take before the section says it could not load. */
export const sectionTimeoutMs = 15_000;

/**
 * A section's answer: its rows, or why it has none, in the words its quiet line says. A Home
 * that cannot be reached throws instead, so the rows already shown stay while it is away.
 */
export type SectionRows = PhoneLayoutRows | { readonly unavailable: string };

/** The quiet lines a section shows instead of rows. */
export const sectionLines = {
  off: "This plugin is off. Turn it on in Plugins to see this section.",
  gone: "This section’s plugin is no longer in this Opensteer.",
  notRead: "This section’s tool is not a read tool.",
  failed: "Couldn’t load this section.",
  invalid: "This section’s plugin sent rows it can’t show.",
} as const;

/**
 * A section's rows: its tool, called as a read for the person on this Home each time. Rows are
 * the plugin's data: a row this phone does not read is left out, and an answer with no rows list
 * is the section's failure, never a guess at what was meant. A tool that takes longer than
 * `sectionTimeoutMs`, and an `unknown` answer, are failures too; the next read asks again. A
 * plugin that is Off or removed is no failure: its line says which.
 */
export async function readSectionRows(
  hostClient: HostClient,
  section: PhoneLayoutSection,
  signal: AbortSignal,
): Promise<SectionRows> {
  let result;
  // A tool that never answers ends here, whether or not the call heeds its signal.
  const timeout = new AbortController();
  const timer = setTimeout(
    () => timeout.abort(new Error("The section's tool timed out")),
    sectionTimeoutMs,
  );
  const timedOut = new Promise<never>((_, reject) =>
    timeout.signal.addEventListener("abort", () => reject(timeout.signal.reason as Error), {
      once: true,
    }),
  );
  try {
    ({ result } = await Promise.race([
      callPluginTool(
        hostClient,
        {
          pluginId: section.rows.plugin,
          tool: section.rows.tool,
          input: {},
          idempotencyKey: mutationIdempotencyKey(`phone-layout-${section.id}`),
          readOnly: true,
        },
        AbortSignal.any([signal, timeout.signal]),
      ),
      timedOut,
    ]));
  } catch (error) {
    if (timeout.signal.aborted) return { unavailable: sectionLines.failed };
    const failure = classifyClientFailure(error);
    if (failure.kind === "rejection" && failure.code === "not_found")
      return { unavailable: sectionLines.gone };
    throw error;
  } finally {
    clearTimeout(timer);
  }
  if (result.status !== "completed")
    return {
      unavailable:
        result.status === "refused" && result.code === "plugin_off"
          ? sectionLines.off
          : result.status === "refused" && result.code === "not_read_only"
            ? sectionLines.notRead
            : sectionLines.failed,
    };
  return readPhoneLayoutRows(result.value) ?? { unavailable: sectionLines.invalid };
}
