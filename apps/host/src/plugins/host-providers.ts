import type { PluginCaller, PluginHostProvider } from "./engine-protocol.js";

export interface HostProviders {
  providers(context: PluginCaller): Promise<PluginHostProvider[]>;
}
