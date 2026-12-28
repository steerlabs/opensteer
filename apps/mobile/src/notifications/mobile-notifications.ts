import type { ClientLifecycle } from "@opensteer/client/host";
import type { MobileNotificationPort, OpenedNotification } from "./notification-port.js";
import { sameView, shouldPresentNotification, type VisibleView } from "./notification-routing.js";
import type { NotificationsIntro } from "./notifications-intro.js";
import type { PushRegistration } from "./push-registration.js";

/**
 * Notifications as the rest of the app sees them: one registration, and the
 * view currently on screen.
 *
 * The screen a person is looking at is the only thing that changes how an
 * arriving notification behaves, and it is not React state — the presentation
 * handler runs outside the tree, before any render — so it is held here and
 * a task or an agent's view reports its own comings and goings.
 */
export class MobileNotifications {
  /** The one-time ask, where this build offers it. */
  readonly intro: NotificationsIntro | null;
  readonly registration: PushRegistration;

  readonly #lifecycle: Pick<ClientLifecycle, "getSnapshot"> | null;
  readonly #port: MobileNotificationPort;
  #visible: VisibleView | null = null;
  /** Whether the open view is showing its latest activity, not older history. */
  #atLatest = false;
  /** The Home that tells its news in the app's own pop-ups, while it is connected. */
  #toldBy: string | null = null;
  readonly #listeners = new Set<() => void>();

  constructor(options: {
    readonly intro?: NotificationsIntro;
    readonly lifecycle?: Pick<ClientLifecycle, "getSnapshot">;
    readonly port: MobileNotificationPort;
    readonly registration: PushRegistration;
  }) {
    this.#lifecycle = options.lifecycle ?? null;
    this.#port = options.port;
    this.intro = options.intro ?? null;
    this.registration = options.registration;
    // Installed here rather than in `start`, because a notification that
    // arrives before the handler exists is discarded by the platform, not
    // queued — and `start` has to wait for this device's storage first.
    this.#port.presentWhen((payload) =>
      this.#lifecycle?.getSnapshot().visibility === "background"
        ? true
        : shouldPresentNotification(payload, this.#visible, this.#atLatest, this.#toldBy),
    );
  }

  /** Registers this phone, if this build, this Account and this phone allow it. */
  async start(): Promise<void> {
    // The channel first: on Android it decides how an arrival behaves and what
    // a person sees in the system's own settings, and it has to exist before
    // the first notification rather than be created by the one that finds it
    // missing.
    await this.#port.prepare();
    await this.registration.start();
  }

  /** Every notification tap, including the one that cold-started the process. */
  onOpened(listener: (notification: OpenedNotification) => Promise<void> | void): () => void {
    return this.#port.onOpened(listener);
  }

  /**
   * Called by a task or an agent's view while it is on screen. Opening a view
   * answers everything already delivered about it, so those are cleared; while
   * it stays open, a new one about it arrives without interrupting.
   */
  enterView(visible: VisibleView): () => void {
    this.#show(visible);
    // Where in the view they are is not known until it says so, and until then
    // an arriving alert is worth showing.
    this.#atLatest = false;
    void this.#port.clearView(visible);
    return () => {
      if (this.#visible === visible) {
        this.#show(null);
        this.#atLatest = false;
      }
    };
  }

  /**
   * Reported by the open view as the reader moves through it. Somebody
   * scrolled back into older history is not watching new work arrive, so an
   * alert about it is still worth showing.
   *
   * The report names its own view: a pane that has since left the screen can
   * still report its last position, and it is not what the reader is looking at.
   */
  readingLatest(view: VisibleView, atLatest: boolean): void {
    if (this.#visible === null || !sameView(this.#visible, view)) return;
    this.#atLatest = atLatest;
  }

  /** What the person is looking at, for the presentation rule and the app's own pop-ups. */
  readonly visibleView = (): VisibleView | null => this.#visible;

  readonly subscribe = (listener: () => void): (() => void) => {
    this.#listeners.add(listener);
    return () => {
      this.#listeners.delete(listener);
    };
  };

  /** Called while the app itself tells the news of this Home, so that the system does not too. */
  tellsItself(deploymentId: string): () => void {
    this.#toldBy = deploymentId;
    return () => {
      if (this.#toldBy === deploymentId) this.#toldBy = null;
    };
  }

  #show(visible: VisibleView | null): void {
    this.#visible = visible;
    for (const listener of this.#listeners) listener();
  }

  stop(): void {
    this.registration.stop();
  }
}
