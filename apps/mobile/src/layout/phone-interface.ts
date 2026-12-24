import { classifyClientFailure } from "@opensteer/client/connections";
import {
  mutationIdempotencyKey,
  onPluginData,
  unwrapRpcResult,
  type HostClient,
} from "@opensteer/client/host";
import { callPluginTool } from "@opensteer/client/plugins";
import { createClientRead, type ClientRead } from "@opensteer/client/reads";
import type { PersonalResourceKind } from "@opensteer/protocol/resources";
import {
  phoneScreensAppId,
  readPhoneLayout,
  readPhoneTree,
  type PhoneLayout,
  type PhoneNode,
  type PhoneSurface,
  type UiBuild,
  type UiPlatformState,
} from "@opensteer/protocol";
import { useCallback, useEffect, useMemo, useSyncExternalStore } from "react";
import { useScreenRead } from "../ui/client-feedback.js";

/**
 * What a Home has chosen for this phone. A layout names the plugin tools whose trees draw the
 * phone's native surfaces inside its own frame, and may bring the interface's own screens
 * (`screens`: the page id they open under, while they are served); everything else stays the
 * standard interface.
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
  const read = useScreenRead(hostClient, {
    key: "phone-interface",
    label: "interface",
    remember: "across-mounts",
    read:
      hostClient === null
        ? null
        : async (signal) => {
            const { platforms } = unwrapRpcResult(await hostClient.rpc["ui.get"]({}, { signal }));
            return { phone: phoneInterfaceOf(platforms.mobile), platforms };
          },
    subscribeInvalidation: (invalidate) =>
      hostClient?.watchPersonalResource(interfaceStaleWith, invalidate) ?? (() => undefined),
  });
  return read.status === "ready"
    ? { ...read, data: read.data.phone, platforms: read.data.platforms }
    : { ...read, platforms: null };
}

/** The resource whose change makes the interface read stale, as Settings → Interface on web reads it. */
const interfaceStaleWith: PersonalResourceKind = "settings";

/** How long a surface's tool may take before the surface says it could not load. */
export const surfaceTimeoutMs = 15_000;

/** How old a surface's last read may be when it comes into view before it reads again. */
export const surfaceStaleMs = 30_000;

/**
 * A surface's answer: its tree, or why it has none, in the words its quiet line says. A Home
 * that cannot be reached throws instead, so the tree already shown stays while it is away.
 */
export type SurfaceTree =
  { readonly tree: readonly PhoneNode[] } | { readonly unavailable: string };

/** The quiet lines the sidebar shows under the standard sidebar when its tree can't be drawn. */
export const sidebarLines = {
  off: "This interface’s plugin isn’t set to Allow, so the standard sidebar shows. Change it in Plugins.",
  toolOff:
    "This interface’s sidebar tool isn’t one you allow, so the standard sidebar shows. Change it in Plugins.",
  gone: "This interface’s plugin is no longer in this Opensteer, so the standard sidebar shows.",
  notRead: "This interface’s sidebar tool is not a read tool, so the standard sidebar shows.",
  failed: "Couldn’t load this interface’s sidebar, so the standard sidebar shows.",
  invalid: "This interface’s plugin sent no sidebar, so the standard sidebar shows.",
} as const;

/**
 * A surface's tree: its tool, called as a read for the person on this Home each time. The tree
 * is the plugin's data, read by `readPhoneTree`, which leaves out what this phone does not draw;
 * an answer with no tree is the surface's failure, never a guess at what was meant. A tool that
 * takes longer than `surfaceTimeoutMs`, and an `unknown` answer, are failures too; the next read
 * asks again. A plugin that is Off or removed is no failure: its line says which.
 */
export async function readSurfaceTree(
  hostClient: HostClient,
  surface: PhoneSurface,
  signal: AbortSignal,
): Promise<SurfaceTree> {
  let result;
  // A tool that never answers ends here, whether or not the call heeds its signal.
  const timeout = new AbortController();
  const timer = setTimeout(
    () => timeout.abort(new Error("The surface's tool timed out")),
    surfaceTimeoutMs,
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
          pluginId: surface.plugin,
          tool: surface.tool,
          input: {},
          idempotencyKey: mutationIdempotencyKey("phone-surface"),
          readOnly: true,
        },
        AbortSignal.any([signal, timeout.signal]),
      ),
      timedOut,
    ]));
  } catch (error) {
    if (timeout.signal.aborted) return { unavailable: sidebarLines.failed };
    const failure = classifyClientFailure(error);
    if (failure.kind === "rejection" && failure.code === "not_found")
      return { unavailable: sidebarLines.gone };
    throw error;
  } finally {
    clearTimeout(timer);
  }
  if (result.status !== "completed")
    return {
      unavailable:
        result.status === "refused" && result.code === "plugin_off"
          ? sidebarLines.off
          : result.status === "refused" && result.code === "tool_off"
            ? sidebarLines.toolOff
            : result.status === "refused" && result.code === "not_read_only"
              ? sidebarLines.notRead
              : sidebarLines.failed,
    };
  const read = readPhoneTree(result.value);
  return read === null ? { unavailable: sidebarLines.invalid } : { tree: read.tree };
}

/** When each surface's tool was last called, by read key, for each Home's client. */
const readTimes = new WeakMap<HostClient, Map<string, number>>();

/**
 * A surface's tree, read through this Home's client: `answer` is the last one (null before the
 * first), `failed` says no answer ever came, and `refresh` reads it again now. It reads its tool
 * once, then whenever its plugin says its data changed or the plugin itself changes (Off, On,
 * removed, a new version), after a reconnect (when a notice may have been missed), on `refresh`
 * (a pull, or a tree's own tool action settling), and when it comes into view with a tree older
 * than `surfaceStaleMs`. Nothing reads on a timer, so a Home that sleeps when idle stays asleep.
 * It keeps its last tree while it reads again, and across mounts. With no surface it is null.
 */
export function useSurfaceTree(
  hostClient: HostClient | null,
  surface: PhoneSurface | null,
  visible: boolean,
): {
  readonly answer: SurfaceTree | null;
  readonly failed: boolean;
  readonly refresh: () => Promise<void>;
} | null {
  // A settings read hands over a new layout object each time; only what it names starts new reads.
  const plugin = surface?.plugin ?? null;
  const tool = surface?.tool ?? null;
  const surfaceRead = useMemo(() => {
    if (hostClient === null || plugin === null || tool === null) return null;
    let times = readTimes.get(hostClient);
    if (!times) readTimes.set(hostClient, (times = new Map()));
    const calls = times;
    const key = `phone-surface:${plugin}:${tool}`;
    const read: ClientRead<SurfaceTree> = createClientRead(hostClient, {
      key,
      label: "this sidebar",
      remember: "across-mounts",
      read: async (signal) => {
        calls.set(key, Date.now());
        const next = await readSurfaceTree(hostClient, { plugin, tool }, signal);
        // The same answer again is the one already held, so the drawer has nothing to draw.
        const held = read.getSnapshot().data;
        return held !== null && JSON.stringify(held) === JSON.stringify(next) ? held : next;
      },
      subscribeInvalidation: (invalidate) => onSurfacePlugin(hostClient, plugin, invalidate),
    });
    return { read, readAt: () => calls.get(key) };
  }, [hostClient, plugin, tool]);
  // Subscribed while the layout is active, so a plugin's notice refreshes it even out of view.
  const subscribe = useCallback(
    (listener: () => void) => surfaceRead?.read.subscribe(listener) ?? (() => undefined),
    [surfaceRead],
  );
  // Only a new answer draws again: a read starting or settling to the same answer does not.
  const answer = useSyncExternalStore(
    subscribe,
    () => surfaceRead?.read.getSnapshot().data ?? null,
    () => null,
  );
  const failed = useSyncExternalStore(
    subscribe,
    () => surfaceRead?.read.getSnapshot().status === "failed",
    () => false,
  );
  useEffect(() => {
    if (!visible || surfaceRead === null) return;
    const at = surfaceRead.readAt();
    // A surface never read is reading now, as it is drawn.
    if (at !== undefined && Date.now() - at >= surfaceStaleMs) surfaceRead.read.invalidate();
  }, [surfaceRead, visible]);
  const refresh = useCallback(
    () => surfaceRead?.read.refresh() ?? Promise.resolve(),
    [surfaceRead],
  );
  return useMemo(
    () => (surfaceRead === null ? null : { answer, failed, refresh }),
    [answer, failed, refresh, surfaceRead],
  );
}

/**
 * Calls `listener` whenever a surface's plugin may answer differently: its data changed, or its
 * record did (turned Off or On, removed, installed again, a new version), so an Off line or a
 * plugin's return shows without a pull. Both come from this Home's own notices.
 */
function onSurfacePlugin(hostClient: HostClient, pluginId: string, listener: () => void) {
  const record = () => hostClient.getSnapshot().pluginRecordVersions?.[pluginId] ?? 0;
  let seen = record();
  const releaseRecord = hostClient.subscribe(() => {
    const version = record();
    if (version === seen) return;
    seen = version;
    listener();
  });
  const releaseData = onPluginData(hostClient, pluginId, listener);
  return () => {
    releaseRecord();
    releaseData();
  };
}
