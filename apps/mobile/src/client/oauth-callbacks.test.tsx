// @vitest-environment happy-dom
import { act, useEffect, useState, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { mobileOAuthCallbacks } from "./oauth-callbacks.js";

/*
 * The phone's sign-in callbacks. What can go wrong: Android recreates its Activity (a display
 * density or font change) and mounts a new tree before the old one is gone, and attaching again
 * throws; a callback that arrives before the client exists is lost, or reaches it twice; a build
 * that refuses to run handles one.
 */

const oauth = {
  accountCallback: "com.opensteer.mobile:/oauth/account-callback",
  application: "mobile",
  clientId: "opensteer-mobile",
  hostCallback: "com.opensteer.mobile:/oauth/host-callback",
} as const;
const callback = (code: string) => `${oauth.hostCallback}?code=${code}&state=s`;

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

it("hands every callback to the one client once, across a tree that is recreated over the old", async () => {
  const handleCallback = vi.fn(async (_url: string) => true);
  // The composition root, made once for the app's JavaScript.
  const callbacks = mobileOAuthCallbacks(oauth, false);
  const early = callback("early");
  callbacks.broker.accept(early);
  callbacks.deliverTo({ oauth: { handleCallback } });
  await callbacks.broker.settled();
  expect(handleCallback.mock.calls).toEqual([[early]]);

  // Each tree takes the root and takes links in, as the app's does.
  function Tree(props: { readonly url: string }): ReactNode {
    const [root] = useState(() => callbacks);
    useEffect(() => {
      root.broker.accept(props.url);
    }, [props.url, root]);
    return null;
  }
  const first = createRoot(document.createElement("div"));
  act(() => first.render(<Tree url={callback("first")} />));
  // The Activity is recreated: the new tree mounts while the old one is still there.
  const second = createRoot(document.createElement("div"));
  expect(() => act(() => second.render(<Tree url={callback("second")} />))).not.toThrow();
  act(() => first.unmount());
  callbacks.broker.accept(callback("after"));
  await callbacks.broker.settled();
  expect(handleCallback.mock.calls.map(([url]) => url)).toEqual([
    early,
    callback("first"),
    callback("second"),
    callback("after"),
  ]);
  // Delivery is the root's to start, once.
  expect(() => callbacks.deliverTo({ oauth: { handleCallback } })).not.toThrow();
  act(() => second.unmount());
});

it("hands no callback to a build that refuses to run", async () => {
  const handleCallback = vi.fn(async (_url: string) => true);
  const callbacks = mobileOAuthCallbacks(oauth, true);
  callbacks.deliverTo({ oauth: { handleCallback } });
  callbacks.broker.accept(callback("refused"));
  await callbacks.broker.settled();
  expect(handleCallback).not.toHaveBeenCalled();
});
