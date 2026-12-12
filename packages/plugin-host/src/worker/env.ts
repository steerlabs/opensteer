import type { PluginHost } from "./host.ts";
export interface Env {
  LOADER: WorkerLoader;
  PLUGINS: DurableObjectNamespace<PluginHost>;
  BUILDS: Fetcher;
  HOME: Fetcher;
  PUBLIC_FETCH: Fetcher;
  HOST_TOKEN: string;
  HOME_TOKEN: string;
  CREDENTIAL_SECRET: string;
  SELF_ORIGIN: string;
  NPM_REGISTRY: string;
}
export { compatibilityDate } from "../protocol.ts";
