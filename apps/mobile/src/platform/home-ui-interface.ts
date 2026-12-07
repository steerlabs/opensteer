import { mutationIdempotencyKey, unwrapRpcResult, type HostClient } from "@opensteer/client/host";

/** The Home's active mobile build; null is the standard interface. */
export interface MobileInterfaceBuild {
  readonly buildId: string;
  /** False when the Home no longer serves it (made for an older Home): phones run standard. */
  readonly compatible: boolean;
  /** Made for an earlier Opensteer than the Home's: an update rebuilds it. */
  readonly behind: boolean;
  /** The task updating it, while that task is listed. */
  readonly updateTaskId: string | null;
  readonly createdAt: string;
  readonly author: string | null;
  /** The runtime version the build was made for on each platform it names. */
  readonly runtimeVersions: {
    readonly ios?: string | undefined;
    readonly android?: string | undefined;
  };
}

/**
 * The Home's mobile interface: `ui.get`, and `ui.activate` and `ui.update` through the command
 * door. Registered per attached client, like the other Home-specific ports; a Home without one
 * shows no row.
 */
export interface MobileInterfaceSource {
  read(): Promise<MobileInterfaceBuild | null>;
  /** `ui.activate { platform: "mobile", buildId: null }`. */
  useStandard(): Promise<void>;
  /** `ui.update { platform: "mobile" }`: a task of the person's rebuilds it. */
  update(): Promise<void>;
}

const sources = new WeakMap<object, MobileInterfaceSource>();

export function registerMobileInterfaceSource(client: object, source: MobileInterfaceSource): void {
  sources.set(client, source);
}

export function mobileInterfaceSource(client: object): MobileInterfaceSource | undefined {
  return sources.get(client);
}

/** The attached Home's mobile interface, read with `ui.get` and changed by command. */
export function homeMobileInterfaceSource(client: HostClient): MobileInterfaceSource {
  return {
    async read() {
      const { active, updateTaskId } = unwrapRpcResult(await client.rpc["ui.get"]({})).platforms
        .mobile;
      if (!active) return null;
      return {
        buildId: active.buildId,
        compatible: active.compatible,
        behind: active.behind === true,
        updateTaskId: updateTaskId ?? null,
        createdAt: active.createdAt,
        author: active.author.label ?? null,
        runtimeVersions: active.runtimeVersions ?? {},
      };
    },
    async useStandard() {
      await client.dispatch({
        type: "ui.activate",
        idempotencyKey: mutationIdempotencyKey("ui-activate-mobile"),
        platform: "mobile",
        buildId: null,
      });
    },
    async update() {
      await client.dispatch({
        type: "ui.update",
        idempotencyKey: mutationIdempotencyKey("ui-update-mobile"),
        platform: "mobile",
      });
    },
  };
}
