import {
  createLocalProfile,
  localProfileOffer,
  mutationIdempotencyKey,
  type BrowserHere,
  type BrowserIdentityChoice,
  type HostClient,
  type HostSnapshot,
  type LocalProfileOffer,
} from "@opensteer/client/host";
import { useHostSelectorWhen } from "@opensteer/client/react";
import { useCallback, useMemo, useRef } from "react";
import type { ActionLineValue } from "../ui/action-line.js";
import { useScreenAction } from "../ui/client-feedback.js";

export interface LocalProfile {
  /** Null once this phone keeps a profile of its own, or where it can't. */
  readonly create: (() => void) | null;
  readonly creating: boolean;
  readonly dismiss: () => void;
  readonly line: ActionLineValue | null;
}

/**
 * One tap gives this phone a profile of its own and browses with it. An answer that was lost keeps
 * its request, so tapping again asks for that same profile, never a second one.
 */
export function useLocalProfile(
  hostClient: HostClient,
  here: BrowserHere,
  active: boolean,
  onCreated: (choice: BrowserIdentityChoice) => void,
): LocalProfile {
  const selectOffer = useCallback(
    (snapshot: HostSnapshot) => localProfileOffer(snapshot, here),
    [here],
  );
  const offer = useHostSelectorWhen(hostClient, active, selectOffer, null, sameOffer);
  const request = useRef<{ readonly key: string; readonly offer: LocalProfileOffer } | null>(null);
  const action = useScreenAction<LocalProfileOffer, void>(hostClient, "local-profile-create", {
    label: "create this profile",
    done: "created",
    happened: "this profile was created",
    execute: async (wanted) => {
      if (request.current?.offer.runnerId !== wanted.runnerId)
        request.current = { key: mutationIdempotencyKey("local-profile"), offer: wanted };
      const asked = request.current;
      const choice = await createLocalProfile(hostClient, asked.offer, asked.key);
      request.current = null;
      onCreated(choice);
    },
  });
  const { dismiss, line, run, running } = action;
  const create = useCallback(() => {
    if (offer === null) return;
    void run(offer).then((outcome) => {
      // The Host said no: the next tap is a new request.
      if (outcome.kind === "rejected") request.current = null;
    });
  }, [offer, run]);
  return useMemo(
    () => ({ create: offer === null ? null : create, creating: running, dismiss, line }),
    [create, dismiss, line, offer, running],
  );
}

function sameOffer(left: LocalProfileOffer | null, right: LocalProfileOffer | null): boolean {
  return left?.runnerId === right?.runnerId && left?.name === right?.name;
}
