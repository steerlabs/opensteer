import { compatibilityDate } from "@opensteer/plugin-host/protocol";

/**
 * The capnp configuration the Home writes for each launch of the plugin host. It names no secret:
 * the three per-launch secrets reach workerd through its environment (`hostSecretVariables`), so
 * nothing on disk, and nothing a Home export archives, can open a credential handle or call the
 * host.
 */

/** Where workerd reads each secret binding from, in the environment the Home gives it. */
export const hostSecretVariables = {
  HOST_TOKEN: "OPENSTEER_PLUGIN_HOST_TOKEN",
  HOME_TOKEN: "OPENSTEER_PLUGIN_HOST_HOME_TOKEN",
  CREDENTIAL_SECRET: "OPENSTEER_PLUGIN_HOST_CREDENTIAL_SECRET",
} as const;

/** The worker's module files, embedded from the directory passed as workerd's import path. */
export const hostWorkerModules = {
  module: "host.js",
  wasm: "esbuild.wasm",
  vendor: "vendor.json",
} as const;

export interface HostConfigInput {
  /** Durable Object storage: each plugin's object, its database and its files. */
  readonly objects: string;
  /** Builds by digest, which the worker reads and never writes. */
  readonly builds: string;
  /** The Home's capability server, on loopback. */
  readonly homePort: number;
  readonly npmRegistry: string;
  readonly offline?: boolean;
}

/**
 * A capnp text literal. Capnp accepts C escapes but not JSON's `\u`, so a control character, which
 * no path or origin the Home writes contains, is refused rather than encoded.
 */
export function capnpText(value: string): string {
  if ([...value].some((character) => character < " " || character === "\u007f"))
    throw new Error("The plugin host configuration cannot contain control characters");
  return `"${value.replaceAll("\\", "\\\\").replaceAll('"', '\\"')}"`;
}

function port(value: number) {
  if (!Number.isInteger(value) || value < 1 || value > 65_535)
    throw new Error("The plugin host configuration needs a valid port");
  return value;
}

/**
 * The network plugins reach: workerd connects only to public addresses, checked on the address a
 * name resolved to. It refuses loopback, private, link-local and carrier-grade NAT (100.64.0.0/10,
 * which Tailscale uses) addresses, the Home's included; see host-network.integration.test.ts.
 */
export const publicNetwork =
  'network = (allow = ["public"], tlsOptions = (trustBrowserCas = true))';

/**
 * The host listens on an ephemeral loopback port and announces it on workerd's control descriptor.
 * Plugins reach the network only through `internet` (`publicNetwork`).
 * `enable_request_signal` carries a Home caller's cancellation to the plugin's request.
 */
export function hostConfig(input: HostConfigInput): string {
  const embed = (name: string) => capnpText(`/${name}`);
  const secret = (name: keyof typeof hostSecretVariables) =>
    `(name = ${capnpText(name)}, fromEnvironment = ${capnpText(hostSecretVariables[name])})`;
  // In a draft, replace the service itself so neither dependencies nor plugin
  // code can even resolve an external name. No network service is installed.
  const internet = input.offline
    ? `worker = (compatibilityDate = ${capnpText(compatibilityDate)}, modules = [(name = "offline.js", esModule = ${capnpText('export default { fetch() { return new Response("Network disabled for this plugin try.", { status: 403 }) } }')})])`
    : publicNetwork;
  return `using Workerd = import "/workerd/workerd.capnp";

const config :Workerd.Config = (
  services = [
    (name = "main", worker = .host),
    (name = "store", disk = (path = ${capnpText(input.objects)}, writable = true)),
    (name = "builds", disk = (path = ${capnpText(input.builds)}, writable = false)),
    (name = "home", external = (address = ${capnpText(`127.0.0.1:${port(input.homePort)}`)}, http = ())),
    (name = "internet", ${internet})
  ],
  sockets = [(name = "http", address = "127.0.0.1:0", http = (), service = "main")]
);

const host :Workerd.Worker = (
  modules = [
    (name = "host.js", esModule = embed ${embed(hostWorkerModules.module)}),
    (name = "esbuild.wasm", wasm = embed ${embed(hostWorkerModules.wasm)}),
    (name = "vendor.json", text = embed ${embed(hostWorkerModules.vendor)})
  ],
  compatibilityDate = ${capnpText(compatibilityDate)},
  compatibilityFlags = ["nodejs_compat", "enable_request_signal"],
  durableObjectNamespaces = [
    (className = "PluginHost", uniqueKey = "opensteer-plugin-host", enableSql = true)
  ],
  durableObjectStorage = (localDisk = "store"),
  bindings = [
    (name = "PLUGINS", durableObjectNamespace = "PluginHost"),
    (name = "LOADER", workerLoader = ()),
    (name = "BUILDS", service = "builds"),
    (name = "HOME", service = "home"),
    (name = "PUBLIC_FETCH", service = "internet"),
    ${secret("HOST_TOKEN")},
    ${secret("HOME_TOKEN")},
    ${secret("CREDENTIAL_SECRET")},
    (name = "NPM_REGISTRY", text = ${capnpText(input.npmRegistry)})
  ]
);
`;
}
