import { OAuthDeepLinkBroker, type NativeOAuthIdentity } from "@opensteer/client/auth";

/** What sign-in callbacks are handed to: the app's one client. */
interface OAuthCallbackClient {
  readonly oauth: { handleCallback(url: string): Promise<boolean> };
}

/**
 * The phone's sign-in callbacks: one broker, which holds a callback that arrives early, and one
 * attachment to the app's one client. Both live as long as the app's JavaScript, so the
 * attachment is made once, with the client, and never by a React tree: Android recreates its
 * Activity (a display density or font change) and mounts a new tree before the old one has let
 * go, and a second attachment would be refused. A build that refuses to run attaches nothing.
 */
export function mobileOAuthCallbacks(
  oauth: NativeOAuthIdentity,
  refused: boolean,
): {
  readonly broker: OAuthDeepLinkBroker;
  readonly deliverTo: (client: OAuthCallbackClient) => void;
} {
  const broker = new OAuthDeepLinkBroker(oauth);
  let delivering = false;
  return {
    broker,
    deliverTo: (client) => {
      if (refused || delivering) return;
      delivering = true;
      broker.attach((url) => client.oauth.handleCallback(url));
    },
  };
}
