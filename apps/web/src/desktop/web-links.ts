import {
  DesktopWebLinkDeliverySchema,
  DesktopWebLinkSchema,
  type DesktopWebLink,
  type DesktopWebLinkDelivery,
  type OpensteerDesktopBridge,
} from "@opensteer/protocol/desktop";
import {
  pageOpenTarget,
  resolveBrowserChoice,
  type BrowserHere,
  type BrowserIdentityChoice,
  type BrowserIdentityOpenInput,
  type HostClient,
  type HostSnapshot,
  type TabDestination,
} from "@opensteer/client/host";

/** Who browses a link and, for Guest, on which computer: bound once, so a retry or reload replays it. */
interface LinkTarget {
  readonly identity: BrowserIdentityChoice;
  readonly placement?: BrowserIdentityOpenInput["placement"] | undefined;
}

/** The same tab.open the start page sends, under a key the link fixes, so a retry replays it. */
export async function openDesktopWebLink(
  value: unknown,
  client: HostClient,
  { identity, placement }: LinkTarget,
  show: (destination: TabDestination) => void,
  acknowledge: (id: string) => Promise<void>,
): Promise<void> {
  const link = DesktopWebLinkSchema.parse(value);
  const result = await client.dispatch({
    type: "tab.open",
    target: pageOpenTarget(
      placement ? { identity, placement } : { identity },
      link.url,
      client.getSnapshot().machines,
    ),
    idempotencyKey: `desktop-web-link:${link.id}`,
  });
  if (result.type !== "tab.open") throw new Error("Unexpected tab open result.");
  show({ kind: "tab", tabId: result.tab.tabId });
  await acknowledge(link.id);
}

function linkBinding(
  id: string,
  { identity, placement }: LinkTarget,
): NonNullable<DesktopWebLinkDelivery["bind"]> {
  return DesktopWebLinkDeliverySchema.shape.bind
    .unwrap()
    .parse({ id, identity, ...(placement ? { placement } : {}) });
}

export interface WebLinkFailureActions {
  readonly retry: () => Promise<void>;
  readonly dismiss: () => Promise<void>;
}
type OpenDelivery = (
  link: DesktopWebLink,
  acknowledge: (id: string) => Promise<void>,
) => Promise<void>;

export function receiveDesktopWebLinks(
  bridge: OpensteerDesktopBridge,
  scope: {
    deploymentId: DesktopWebLinkDelivery["deploymentId"];
    userId: DesktopWebLinkDelivery["userId"];
    /** Where a link opens now, or null while no browser can take one. */
    target: () => LinkTarget | null;
  },
  start: () => OpenDelivery,
  error: (error: unknown, actions?: WebLinkFailureActions) => void,
): () => void {
  const generation = crypto.randomUUID();
  let active = true;
  const inFlight = new Set<string>();
  const delivery = (input: Partial<DesktopWebLinkDelivery>) =>
    bridge.webLinkDelivery!({
      deploymentId: scope.deploymentId,
      userId: scope.userId,
      generation,
      ready: true,
      ...input,
    });
  const unsubscribe = bridge.onPersonalTabCommand((command) => {
    if (
      !active ||
      command.type !== "open-web-url" ||
      command.generation !== generation ||
      inFlight.has(command.id)
    )
      return;
    const open = start();
    let bound: DesktopWebLink | null = null;
    let busy = false;
    let done = false;
    const attempt = async () => {
      if (!active || busy || done) return;
      busy = true;
      inFlight.add(command.id);
      try {
        if (!bound) {
          const target = command.request ?? scope.target();
          if (!target) throw new Error("No browser can open this link right now.");
          bound = await delivery({ bind: linkBinding(command.id, target) });
        }
        if (!active) return;
        const request = bound?.request;
        if (
          !bound ||
          !request ||
          request.deploymentId !== scope.deploymentId ||
          request.userId !== scope.userId
        )
          throw new Error(
            "This web link belongs to another signed-in Personal session. Return to that session or dismiss the link.",
          );
        await open(bound, async (id) => {
          if (active) await delivery({ acknowledgedId: id });
        });
        done = true;
      } catch (reason) {
        if (active) error(reason, actions);
      } finally {
        busy = false;
        inFlight.delete(command.id);
      }
    };
    const actions: WebLinkFailureActions = {
      retry: attempt,
      dismiss: async () => {
        if (!active || busy || done) return;
        busy = true;
        try {
          await delivery({ dismissedId: command.id });
          done = true;
        } catch (reason) {
          if (active) error(reason, actions);
        } finally {
          busy = false;
        }
      },
    };
    void attempt();
  });
  void delivery({}).catch((reason) => {
    if (active) error(reason);
  });
  return () => {
    active = false;
    unsubscribe();
    void delivery({ ready: false }).catch(() => undefined);
  };
}

/** Links wait in the app until a signed-in person is connected and the resolved browser placement is available. */
export function desktopWebLinksReady(
  personal: boolean,
  snapshot: HostSnapshot,
  here: BrowserHere,
  preference: BrowserIdentityChoice | null,
): boolean {
  if (!personal || snapshot.connection !== "connected" || snapshot.user === null) return false;
  const target = resolveBrowserChoice({ snapshot, here, preference });
  if (!target) return false;
  const { identity } = target;
  const runnerId =
    identity.kind === "profile"
      ? (snapshot.browserProfiles.find((p) => p.id === identity.profileId)?.homeRunnerId ?? null)
      : (target.placement?.runnerId ?? null);
  if (runnerId !== null) {
    const exact = snapshot.browserPlacements.find((p) => p.runnerId === runnerId);
    if (exact) return exact.available;
    if (snapshot.browserPlacements.some((p) => p.runnerId !== undefined)) return false;
  }
  return snapshot.browserPlacements.some((p) => p.available);
}

export interface WebLinkView {
  readonly revision: number;
  /** Wall-clock time of the change that produced this revision. */
  readonly changedAt: number;
}

/**
 * Selects each link's tab unless the person chose another view after it
 * arrived. Main hands over one waiting link at a time, so a choice seen while
 * one link opened also covers the links that were already waiting behind it.
 */
export function webLinkSelection(
  view: () => WebLinkView,
): <Destination extends TabDestination>(
  show: (destination: Destination) => void,
) => (receivedAt: number | undefined) => (destination: Destination) => void {
  let leftAt = Number.NEGATIVE_INFINITY;
  return (show) => {
    const arrival = view().revision;
    return (receivedAt) => (destination) => {
      const current = view();
      if (current.revision !== arrival) leftAt = Math.max(leftAt, current.changedAt);
      else if (receivedAt === undefined || receivedAt >= leftAt) show(destination);
    };
  };
}
