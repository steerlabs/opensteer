import { useScreenVisible } from "./screen-visible.js";
import {
  createContext,
  useContext,
  useEffect,
  useEffectEvent,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import type { CloudComputerAccount } from "../connections/account-cloud-computers.js";
import {
  CloudComputerClient,
  cloudComputerPollMs,
  type CloudComputerSnapshot,
} from "../computers/cloud-computer.js";

const stores = new WeakMap<CloudComputerAccount, CloudComputerClient>();
const loading: CloudComputerSnapshot = {
  screen: { kind: "loading" },
  pending: null,
  actionFailure: null,
  checkoutFollowed: false,
  views: null,
};
const detachedSubscribe = () => () => {};
const detachedSnapshot = () => loading;

/** A long-lived desktop bridge or phone can serve several people in turn.
 * Bind the shared screen state to one signed-in identity at the application
 * root, including desktop surfaces which wrap the same bridge differently. */
const Session = createContext<CloudComputerClient | null | undefined>(undefined);
export const CloudComputerSessionProvider = Session.Provider;

type Owner = { readonly issuer?: string | undefined; readonly subject?: string | undefined };

export function useCloudComputerSession(
  account: CloudComputerAccount | null,
  owner: Owner | null | undefined,
) {
  // Authorizing and temporary errors have no settled identity. Preserve a
  // checkout in progress until sign-out or the next known owner.
  const identity = owner ? JSON.stringify([owner.issuer, owner.subject]) : owner;
  const [lastKnown, setLastKnown] = useState(identity);
  const key = identity === undefined ? lastKnown : identity;
  useLayoutEffect(() => {
    if (identity !== undefined && identity !== lastKnown) setLastKnown(identity);
  }, [identity, lastKnown]);

  const session = useMemo(() => {
    if (!account) return null;
    let active = false;
    return {
      key,
      store: new CloudComputerClient({ account, current: () => active }),
      attach() {
        active = true;
        return () => {
          active = false;
        };
      },
    };
  }, [account, key]);
  useLayoutEffect(() => session?.attach(), [session]);
  return session?.store ?? null;
}

/** Standalone clients can also supply a transport dedicated to a single Account. */
export function cloudComputerStore(account: CloudComputerAccount): CloudComputerClient {
  let store = stores.get(account);
  if (!store) {
    store = new CloudComputerClient({ account });
    stores.set(account, store);
  }
  return store;
}

/** Reading a cached snapshot for search never starts an Account request. */
export function useCloudComputerStore(account: CloudComputerAccount | null) {
  const session = useContext(Session);
  if (!account) return null;
  return session === undefined ? cloudComputerStore(account) : session;
}

export function useCloudComputer(account: CloudComputerAccount | null) {
  return useCloudComputerSnapshot(useCloudComputerStore(account));
}

/** Read while mounted. The platform refreshes on return to the app. */
export function useCloudComputerSnapshot(store: CloudComputerClient | null) {
  useEffect(() => store?.start(), [store]);
  const snapshot = useSyncExternalStore(
    store?.subscribe ?? detachedSubscribe,
    store?.getSnapshot ?? detachedSnapshot,
    store?.getSnapshot ?? detachedSnapshot,
  );
  return {
    ...snapshot,
    refresh: store?.refresh,
    act: store?.act,
    openCheckout: store?.openCheckout,
    checkoutOpened: store?.checkoutOpened,
    stopFollowingCheckout: store?.stopFollowingCheckout,
    dismissFailure: store?.dismissFailure,
  };
}

/**
 * Mount only on the settings page. Workers keep running
 * independently of the observer. Returning to a stale view checks it now.
 */
export function useCloudComputerSettings(
  account: CloudComputerAccount | null,
  visible: () => boolean,
  options?: { readonly showSsh: boolean },
) {
  const store = useCloudComputerStore(account);
  const cloud = useCloudComputerSnapshot(store);
  const computer = cloud.screen.kind === "computer" ? cloud.screen.computer : undefined;
  const workspace = computer?.workspace;
  const check = useEffectEvent(() => {
    if (visible()) store?.checkSettings();
  });
  useEffect(() => {
    if (store) check();
  }, [store]);
  const fast =
    workspace &&
    ((workspace.state === "available" && computer?.personalLinux) ||
      workspace.state === "starting" ||
      workspace.state === "stopping" ||
      workspace.device === "connecting" ||
      workspace.activeWorkers > 0 ||
      (options?.showSsh &&
        workspace.state === "running" &&
        workspace.keys.length > 0 &&
        !workspace.ssh &&
        !workspace.sshDelayed));
  const track =
    (computer?.personalLinux && computer.address && !workspace) ||
    (workspace &&
      (workspace.state === "running" ||
        workspace.state === "failed" ||
        (workspace.workerAccess?.expiresAt && workspace.workerAccess.limit) ||
        workspace.autoWake ||
        workspace.connectionPendingUpdate));
  const shown = useScreenVisible(!!store);
  const interval =
    !shown || cloud.pending ? null : fast ? cloudComputerPollMs : track ? 30_000 : null;
  useEffect(() => {
    if (!interval) return;
    const timer = setInterval(() => check(), interval);
    return () => clearInterval(timer);
  }, [store, interval]);
  return cloud;
}

interface DirectoryClient {
  refreshDirectory(): Promise<void>;
}

async function refreshList(client: DirectoryClient): Promise<boolean> {
  try {
    await client.refreshDirectory();
    return true;
  } catch {
    return false;
  }
}

/**
 * Readiness and the signed-in Account's list arrive separately. Sync the list once
 * for a missing Home, then wait for the list itself or an explicit retry. This
 * never opens a Home, and subsequent status reads do not trigger another sync.
 */
export function useCloudComputerDirectory(
  client: DirectoryClient | null,
  owner: Owner | null,
  missingDeploymentId: string | null,
  directoryFailed = false,
) {
  const [attempt, setAttempt] = useState(0);
  const issuer = owner?.issuer;
  const subject = owner === null ? null : (owner.subject ?? "");
  const request = useMemo(
    () =>
      typeof client?.refreshDirectory === "function" && subject !== null && missingDeploymentId
        ? { client, issuer, subject, missingDeploymentId, attempt }
        : null,
    [client, issuer, subject, missingDeploymentId, attempt],
  );
  type Request = NonNullable<typeof request>;
  const flight = useRef<{ request: Request; result: Promise<boolean> } | null>(null);
  const [finished, setFinished] = useState<{ request: Request; failed: boolean } | null>(null);
  useEffect(() => {
    if (!request) {
      flight.current = null;
      return;
    }
    // Reuse the same promise if React replays this effect.
    if (flight.current?.request !== request)
      flight.current = { request, result: refreshList(request.client) };
    let active = true;
    void flight.current.result.then((ok) => {
      if (active) setFinished({ request, failed: !ok });
    });
    return () => {
      active = false;
    };
  }, [request]);
  if (!request) return null;
  const pending = finished?.request !== request;
  return {
    pending,
    label: pending ? "Refreshing…" : "Refresh list",
    detail:
      finished?.request === request && (finished.failed || directoryFailed)
        ? "Couldn’t refresh your Opensteer list. Try again."
        : null,
    retry: () => {
      if (!pending && flight.current?.request === request) setAttempt((n) => n + 1);
    },
  };
}
