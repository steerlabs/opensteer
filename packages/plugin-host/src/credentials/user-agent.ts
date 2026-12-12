/**
 * The User-Agent PluginEngine sends when a request names none. Workers send no User-Agent, and some
 * services refuse a request without one: GitHub's API answers 403 with an HTML page.
 */
export const pluginEngineUserAgent = "PluginEngine";
