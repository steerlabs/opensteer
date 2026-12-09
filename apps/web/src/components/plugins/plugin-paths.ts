export const pluginsPath = "/settings/plugins";
export const pluginPath = (pluginId: string) =>
  `${pluginsPath}/installed/${encodeURIComponent(pluginId)}`;
export const pluginAccountsPath = `${pluginsPath}/accounts`;
