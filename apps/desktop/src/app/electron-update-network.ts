import { getNetSession } from "electron-updater/out/electronHttpExecutor.js";

/**
 * Main-process transport for the update feed.
 *
 * Whatever the updater reads before handing a release to electron-updater (the Beta resolver's
 * `releases.atom` page and its per-release feed probes) must travel the same path as
 * electron-updater's own requests, so it can reach a release exactly when the download can:
 * electron-updater's in-memory `electron-updater` session, returned by the library's own
 * `getNetSession()`. That session honors the system proxy and certificates and follows GitHub's
 * cross-origin redirect from `github.com/.../releases/download/...` to its asset host.
 *
 * Never the default session: it belongs to the app window, and the window's request policy
 * (`configureDesktopSession`) refuses every request no window made. Nor a per-origin service
 * session (`ElectronServiceNetwork`): its origin policy refuses that asset-host redirect.
 */
export function updateFeedFetch(input: string, init?: RequestInit): Promise<Response> {
  return getNetSession().fetch(input, init);
}
