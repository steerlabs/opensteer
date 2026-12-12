/**
 * The `code` of the rejection an app's `fetch` gets when PluginEngine's network refuses it the host
 * API's document of another revision, as it does while a deploy changes the API. The rejection
 * crosses back from the app's isolate as the app's own failure, so its presentation says that the
 * app reported it.
 */
export const hostApiChangingCode = "PLUGIN_ENGINE_API_CHANGING";
