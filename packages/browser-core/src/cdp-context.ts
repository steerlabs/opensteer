/** CDP parameters that select a browser context; routing supplies the admitted profile. */
export const contextScopedCdpMethods: ReadonlySet<string> = new Set([
  "Browser.setPermission",
  "Browser.grantPermissions",
  "Browser.resetPermissions",
  "Browser.setDownloadBehavior",
  "Browser.cancelDownload",
  "Storage.getCookies",
  "Storage.setCookies",
  "Storage.clearCookies",
]);

/** A profile's cookies, as its context names them and as a page's channel does. */
export const profileCookieMethods: ReadonlySet<string> = new Set([
  "Storage.getCookies",
  "Storage.setCookies",
  "Storage.clearCookies",
]);
export const pageCookieMethods: ReadonlySet<string> = new Set([
  "Network.getCookies",
  "Network.setCookie",
  "Network.setCookies",
  "Network.deleteCookies",
]);
