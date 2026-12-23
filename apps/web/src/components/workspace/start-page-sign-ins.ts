import {
  createLocalProfile,
  mutationIdempotencyKey,
  unwrapRpcResult,
  type BrowserIdentityChoice,
  type HostClient,
  type LocalProfileOffer,
} from "@opensteer/client/host";
import { useCallback, useEffect, useRef, useState } from "react";
import { act, ActionNotDone, failureWords, runRead } from "../use-action.js";

/**
 * One press gives this computer a profile of its own and browses with it. An answer that was lost
 * keeps its request, so pressing again asks for that same profile, never a second one.
 */
export function useLocalProfile(
  hostClient: HostClient,
  offer: LocalProfileOffer | null,
  answered: {
    readonly onCreated: (choice: BrowserIdentityChoice) => void;
    readonly onFailed: (words: string) => void;
  },
): { readonly create: () => void; readonly pending: boolean } {
  const [pending, setPending] = useState(false);
  const request = useRef<{
    readonly client: HostClient;
    readonly key: string;
    readonly offer: LocalProfileOffer;
  } | null>(null);
  const latest = useRef(answered);
  latest.current = answered;
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  const busy = useRef(false);
  const create = useCallback(() => {
    if (!offer || busy.current) return;
    if (request.current?.client !== hostClient || request.current.offer.runnerId !== offer.runnerId)
      request.current = {
        client: hostClient,
        key: mutationIdempotencyKey("local-profile"),
        offer,
      };
    const asked = request.current;
    busy.current = true;
    setPending(true);
    void act(
      hostClient,
      { label: "create this profile", done: "created", happened: "this profile was created" },
      () => createLocalProfile(hostClient, asked.offer, asked.key),
    )
      .then(
        (choice) => {
          request.current = null;
          if (mounted.current && choice !== null) latest.current.onCreated(choice);
        },
        (error: unknown) => {
          // The Host said no: the next press is a new request.
          if (error instanceof ActionNotDone && error.outcome.kind === "rejected")
            request.current = null;
          const words = failureWords(error);
          if (mounted.current && words) latest.current.onFailed(words);
        },
      )
      .finally(() => {
        busy.current = false;
        if (mounted.current) setPending(false);
      });
  }, [hostClient, offer]);
  return { create, pending };
}

/** Whether a Chrome was connected when this was last read, so a new tab opens already knowing. */
const chromeRead = new WeakMap<HostClient, { readonly none: boolean; readonly scopeKey: string }>();

/** True only once the Host has answered that no Chrome is connected. */
export function useNoChrome(
  hostClient: HostClient,
  scopeKey: string | null,
  active: boolean,
): boolean {
  const [, setReads] = useState(0);
  useEffect(() => {
    if (!active || scopeKey === null) return;
    let current = true;
    void runRead(hostClient, {
      resource: "your Chromes",
      read: async () => unwrapRpcResult(await hostClient.rpc["browser.sources.get"]({})),
    }).then((read) => {
      if (!read.ok) return;
      chromeRead.set(hostClient, { none: read.value.sources.length === 0, scopeKey });
      if (current) setReads((count) => count + 1);
    });
    return () => {
      current = false;
    };
  }, [active, hostClient, scopeKey]);
  const held = chromeRead.get(hostClient);
  return active && held?.scopeKey === scopeKey && held?.none === true;
}
