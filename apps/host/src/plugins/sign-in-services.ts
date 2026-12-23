import { browserSiteFromUrl } from "@opensteer/browser-source-wire/site";
import type { PluginSignInService } from "@opensteer/protocol";

/**
 * Sign-in services by the host their sign-in page or token address is on: what people call the
 * service, and its own page for creating an app. A service is listed when several plugins share
 * it, so its name isn't any one plugin's, or when its page is known. Any other goes by its
 * plugin's name for it, and setup says where to look instead of linking.
 */
const services: Readonly<Record<string, readonly [name: string, appsUrl: string | null]>> = {
  "accounts.google.com": ["Google", "https://console.cloud.google.com/auth/clients"],
  "accounts.spotify.com": ["Spotify", "https://developer.spotify.com/dashboard"],
  "accounts.zoho.com": ["Zoho", "https://api-console.zoho.com"],
  "app.mural.co": ["Mural", "https://app.mural.co/me/apps"],
  "appcenter.intuit.com": ["Intuit", "https://developer.intuit.com/app/developer/dashboard"],
  "auth.atlassian.com": ["Atlassian", "https://developer.atlassian.com/console/myapps"],
  "auth.freshbooks.com": ["FreshBooks", "https://my.freshbooks.com/#/developer"],
  "auth.uber.com": ["Uber", "https://developer.uber.com/dashboard"],
  "cloud.ouraring.com": ["Oura", "https://cloud.ouraring.com/oauth/applications"],
  "developer.api.autodesk.com": ["Autodesk", "https://aps.autodesk.com/myapps"],
  "discord.com": ["Discord", "https://discord.com/developers/applications"],
  "dribbble.com": ["Dribbble", "https://dribbble.com/account/applications"],
  "github.com": ["GitHub", "https://github.com/settings/developers"],
  "launchpad.37signals.com": ["Basecamp", "https://launchpad.37signals.com/integrations"],
  "login.coinbase.com": ["Coinbase", "https://portal.cdp.coinbase.com"],
  "login.microsoftonline.com": [
    "Microsoft",
    "https://entra.microsoft.com/#view/Microsoft_AAD_RegisteredApps/ApplicationsListBlade",
  ],
  "login.xero.com": ["Xero", "https://developer.xero.com/app/manage"],
  "secure.soundcloud.com": ["SoundCloud", "https://soundcloud.com/you/apps"],
  "slack.com": ["Slack", "https://api.slack.com/apps"],
  "www.dropbox.com": ["Dropbox", "https://www.dropbox.com/developers/apps"],
  "www.facebook.com": ["Meta", "https://developers.facebook.com/apps"],
  "www.figma.com": ["Figma", "https://www.figma.com/developers/apps"],
  "www.linkedin.com": ["LinkedIn", "https://www.linkedin.com/developers/apps"],
  "www.reddit.com": ["Reddit", "https://www.reddit.com/prefs/apps"],
  "www.tumblr.com": ["Tumblr", "https://www.tumblr.com/oauth/apps"],
  "x.com": ["X", "https://developer.x.com/en/portal/dashboard"],
  "zoom.us": ["Zoom", "https://marketplace.zoom.us/develop/create"],
};

/**
 * Hosts that finish a sign-in for a service whose own page is on another site, by that site. Any
 * other pair of sites is a plugin's word alone, so the person is told where the sign-in ends.
 */
const finishes: Readonly<Record<string, string>> = {
  "api.dropboxapi.com": "dropbox.com",
  "api.hubapi.com": "hubspot.com",
  "api.intercom.io": "intercom.com",
  "api.manus.ai": "manus.im",
  "api.twitter.com": "x.com",
  "oauth.accounting.sage.com": "sageone.com",
  "oauth2.googleapis.com": "google.com",
  "services.leadconnectorhq.com": "gohighlevel.com",
  "www.googleapis.com": "google.com",
};
const siteOf = (address: string) => {
  try {
    return new URL(browserSiteFromUrl(address)).hostname;
  } catch {
    return null;
  }
};
/** Whether the service at `address` finishes its own sign-ins at `tokenUrl`. */
function finishesItself(address: string, tokenUrl: string) {
  const site = siteOf(address);
  return site !== null && (siteOf(tokenUrl) === site || finishes[new URL(tokenUrl).host] === site);
}

/** The service at `address`; one not listed goes by `fallback`, or by its host. */
export function signInService(address: string | null, fallback?: string): PluginSignInService {
  const host = address === null ? null : (URL.parse(address)?.host ?? null);
  const listed = host === null ? undefined : services[host];
  return listed
    ? { name: listed[0], appsUrl: listed[1] }
    : { name: (fallback ?? host ?? "This service").slice(0, 240), appsUrl: null };
}

/**
 * What one of a plugin's sign-in methods amounts to. A plugin names each address itself: its
 * sign-in page can be a real service's while another site is sent what comes back, an app's secret
 * with it. Such a sign-in never goes by the listed service's name, and says where it ends. One that
 * claims a service's `issuer` and ends elsewhere takes no app of the person's own, since the claim
 * is what their saved app would be found by. A discovered service's addresses are its own metadata,
 * and one Opensteer has an app at (`registered`) is only ever signed in to at that app's addresses.
 */
export function pluginSignIn(
  method: {
    readonly discover?: string | undefined;
    readonly authorizationUrl?: string | undefined;
    readonly tokenUrl?: string | undefined;
    readonly issuer?: string | undefined;
  },
  provider: string,
  registered = false,
): { readonly service: PluginSignInService; readonly takesOwnApp: boolean } {
  const { authorizationUrl, discover, issuer, tokenUrl } = method;
  const address = discover ?? authorizationUrl ?? tokenUrl ?? null;
  if (registered || discover !== undefined || tokenUrl === undefined)
    return { service: signInService(address, provider), takesOwnApp: true };
  const own = [authorizationUrl, issuer].every(
    (claimed) => claimed === undefined || finishesItself(claimed, tokenUrl),
  );
  return {
    service: own
      ? signInService(address, provider)
      : { ...signInService(null, provider), endsAt: new URL(tokenUrl).host },
    takesOwnApp: issuer === undefined || finishesItself(issuer, tokenUrl),
  };
}
