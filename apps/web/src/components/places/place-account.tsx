import {
  computerRemovalWorkIn,
  desktopProfileRemoval,
  macRemovalErases,
} from "@opensteer/client/computers";
import { discardAllStagedFiles } from "../attachments/use-staged-attachments.js";
import {
  createMessageOutboxStorage,
  hostMessageOutbox,
  messageStorageFingerprint,
  unsentSignOutLines,
  type HostClient,
  type MessageOutboxReview,
} from "@opensteer/client/host";
import { composerDrafts, createComposerDraftStore } from "../composer-drafts.js";
import {
  clearQuestionDrafts,
  hasQuestionDrafts,
  subscribeQuestionDrafts,
} from "../question-drafts.js";
import {
  browserMessageRecords,
  forgetBrowserMessageRecords,
} from "../../host/message-outbox-records.js";
import { forgetSavedState } from "../../host/personal-checkpoint-storage.js";
import {
  createContext,
  use,
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import type { DeploymentAccessSnapshot, OpensteerDesktopBridge } from "@opensteer/protocol/desktop";
import { Dialog, DialogFacts, type DialogFact, type DialogQuestion } from "../dialog.js";
import { SetupFrame } from "../first-run/setup-frame.js";
import { setPendingLocalSetup } from "../first-run/setup-memory.js";
import { ErrorNotice } from "../onboarding-card.js";
import { forgetAddThisMac } from "./add-this-mac.js";

type AccountState = DeploymentAccessSnapshot["account"];

const SignOutRequestContext = createContext<(() => void) | null>(null);

/**
 * Every way to sign out (the account menu, Settings, Switch account on a setup screen) opens the
 * one sign-out dialog the app keeps at its top, so each asks the same question and none can be
 * left half-open behind a screen that changed.
 */
export const SignOutRequestProvider = SignOutRequestContext.Provider;

/** Opens the sign-out dialog; null where nobody can sign out, such as a build without accounts. */
export function useSignOutRequest(): (() => void) | null {
  return use(SignOutRequestContext);
}

/**
 * What stands in for the places an Account lists while that Account is not
 * signed in: one card that says what signing in brings, instead of a list of
 * places this app can no longer vouch for.
 */
export function PlaceSignInCard({
  account,
  onCancel,
  onSignIn,
  pending = false,
}: {
  readonly account: AccountState;
  readonly onCancel: () => void;
  readonly onSignIn: () => void;
  readonly pending?: boolean;
}) {
  if (!account.available || account.status === "signed-in") return null;
  if (account.status === "authorizing") {
    return (
      <div aria-live="polite" className="place-card" role="status">
        <p className="place-card__title">Finish signing in in your browser</p>
        <p className="place-card__body">This window continues by itself.</p>
        <button className="btn btn--small btn--ghost" onClick={onCancel} type="button">
          Cancel
        </button>
      </div>
    );
  }
  const again = account.status === "error";
  return (
    <div className={`place-card${again ? " place-card--attention" : ""}`}>
      <p className="place-card__title">
        {again ? "Sign in again" : "Sign in to see your other computers"}
      </p>
      <p className="place-card__body">
        {again
          ? "You were signed out on this computer. Sign in again to see your other computers. They keep running."
          : "Open your other computers from here."}
      </p>
      <button
        className="btn btn--small btn--primary"
        disabled={pending}
        onClick={onSignIn}
        type="button"
      >
        {again ? "Sign in again" : "Sign in"}
      </button>
    </div>
  );
}

type PreviewBridge = Pick<OpensteerDesktopBridge, "accountSignOutPreview">;
type Memberships = Awaited<ReturnType<PreviewBridge["accountSignOutPreview"]>>;
type AccountLeaves =
  | { readonly state: "loading" }
  | { readonly state: "error" }
  | { readonly state: "ready"; readonly memberships: Memberships };

async function readLeaves(bridge: PreviewBridge): Promise<AccountLeaves> {
  try {
    return { state: "ready", memberships: await bridge.accountSignOutPreview() };
  } catch {
    return { state: "error" };
  }
}

function sameMemberships(before: Memberships, after: Memberships) {
  return (
    before.length === after.length &&
    before.every(({ deploymentId, name }) =>
      after.some((entry) => entry.deploymentId === deploymentId && entry.name === name),
    )
  );
}

const lastAccountKey = "opensteer.last-account";
const keptLocalKeys = new Set([
  lastAccountKey,
  "opensteer.signed-out-here",
  "opensteer.sidebar-collapsed",
  "opensteer.sidebar-width",
  "opensteer.sidebar-tabs-height",
  "opensteer.dock-width",
]);
const keptSessionKeys = new Set(["opensteer.oidc.auto-attempt"]);
const noSubscribe = () => () => {};
const isDeferredKey = (key: string) =>
  key === "opensteer.personal-stream.databases" || key.startsWith("opensteer:composer-draft:v1:");

function sweepStorage(
  storage: Storage | undefined,
  keep: ReadonlySet<string>,
  skip?: (key: string) => boolean,
) {
  if (!storage) return;
  try {
    for (const key of Object.keys(storage))
      if (
        !key.startsWith("opensteer:pending-send:v1:") &&
        !keep.has(key) &&
        !skip?.(key) &&
        /^(?:opensteer[.:]|interface-update:)/.test(key)
      )
        storage.removeItem(key);
  } catch {
    /* Restricted storage leaves nothing readable here either. */
  }
}

/** Removes local drafts and setup, and only the waiting messages covered by sign-out. */
export async function clearLocalDraftsAndSetup(review?: MessageOutboxReview | null): Promise<void> {
  forgetAddThisMac();
  setPendingLocalSetup(null);
  clearQuestionDrafts();
  discardAllStagedFiles();
  await Promise.all([
    composerDrafts.clearAll().catch(() => {
      // The tab can still reach its saved drafts when the shared transaction is unavailable.
      createComposerDraftStore(() => globalThis.localStorage).clearAll();
    }),
    forgetSavedState(),
  ]);
  await forgetBrowserMessageRecords(review);
  // Last: if the app quits before this, its next start still knows there is something to clear.
  try {
    globalThis.localStorage.removeItem(lastAccountKey);
  } catch {
    /* Restricted storage kept no account either. */
  }
}

/**
 * Clears what another account left in this app, also after a restart. A sign-in that ran out
 * clears nothing. Only a digest says who it was, and signing out removes it. Null when there is
 * nothing to clear.
 */
export function clearAfterOtherAccount(issuer: string, subject: string): Promise<void> | null {
  const digest = messageStorageFingerprint(JSON.stringify([issuer, subject]));
  const remember = () => globalThis.localStorage.setItem(lastAccountKey, digest);
  try {
    const last = globalThis.localStorage.getItem(lastAccountKey);
    if (last === digest) return null;
    if (last !== null) {
      // Clear the previous account's choices before a listener reads them back.
      sweepStorage(globalThis.sessionStorage, keptSessionKeys);
      sweepStorage(globalThis.localStorage, keptLocalKeys, isDeferredKey);
      const storage = createMessageOutboxStorage(browserMessageRecords({ notify: false }));
      return Promise.resolve(storage.review?.({ except: new Set() }))
        .catch(() => null)
        .then((review) => clearLocalDraftsAndSetup(review))
        .then(() => {
          sweepStorage(globalThis.localStorage, keptLocalKeys);
          remember();
        })
        .catch(() => undefined);
    }
    remember();
  } catch {
    /* Restricted storage keeps nothing to clear. */
  }
  return null;
}

/**
 * The messages covered by this question, for whichever Opensteer.
 * Null until they are read, or when they can't be. `open` changing has them read again.
 */
function useStoredMessages(open: number | null): MessageOutboxReview | null {
  const [review, setReview] = useState<MessageOutboxReview | null>(null);
  useEffect(() => {
    let live = true;
    const show = (next: MessageOutboxReview | null) => {
      if (live) setReview(next);
    };
    const records = browserMessageRecords();
    const storage = createMessageOutboxStorage(records);
    const read = () =>
      void Promise.resolve(storage.review?.({ except: new Set() }) ?? null).then(show, () =>
        show(null),
      );
    read();
    const stop = records.subscribe?.(read);
    return () => {
      live = false;
      stop?.();
    };
  }, [open]);
  return review;
}

/** What signing out would take: every waiting message and begun draft here, not only the open Opensteer's. */
export function useUnsentCounts(hostClient?: HostClient | null) {
  const outbox = hostClient ? hostMessageOutbox(hostClient) : null;
  const readMessages = () => {
    const snap = outbox?.getSnapshot();
    if (!snap || snap.loading || snap.issue?.code === "storage-unavailable") return null;
    return snap.messages.filter((row) => row.phase !== "restoring").length;
  };
  const open = useSyncExternalStore(
    outbox ? outbox.subscribe : noSubscribe,
    readMessages,
    readMessages,
  );
  const review = useStoredMessages(open);
  const stored = review?.messages ?? null;
  const readDrafts = () => composerDrafts.countAll();
  const drafts = useSyncExternalStore(composerDrafts.subscribeContent, readDrafts, readDrafts);
  const answers = useSyncExternalStore(
    subscribeQuestionDrafts,
    hasQuestionDrafts,
    hasQuestionDrafts,
  );
  return {
    review,
    unreadable: review !== null && review.unreadable > 0,
    messages: open === null && stored === null ? null : Math.max(open ?? 0, stored ?? 0),
    drafts,
    elsewhere: open === null || stored === null ? 0 : Math.max(0, stored - open),
    unsure: answers || open === null || stored === null,
  };
}

const unsentFacts = (
  where: "app" | "browser",
  unsent: ReturnType<typeof useUnsentCounts>,
): readonly DialogFact[] =>
  unsentSignOutLines(`in this ${where}`, unsent.messages, unsent.drafts, unsent).map((text) => ({
    icon: text.startsWith("You may") ? "trash" : "alert-circle",
    text,
    danger: true,
  }));

function useSendFirst(hostClient: HostClient | null | undefined, onClose: () => void) {
  const outbox = hostClient ? hostMessageOutbox(hostClient) : null;
  const connection = hostClient?.connection ?? null;
  const readSendable = () =>
    (outbox?.getSnapshot().messages ?? []).filter(
      (row) =>
        row.phase !== "restoring" &&
        (row.phase !== "rejected" || row.rejection?.code === "unconfirmed"),
    ).length;
  const sendableCount = useSyncExternalStore(
    outbox ? outbox.subscribe : noSubscribe,
    readSendable,
    readSendable,
  );
  const [sendError, setSendError] = useState<string | null>(null);
  const sendFirst =
    outbox && connection && sendableCount > 0
      ? () => {
          const snap = connection.getSnapshot();
          if (snap.phase !== "ready" || snap.network === "offline") {
            setSendError(
              "Couldn’t send your messages right now. Check your connection and try again.",
            );
            return;
          }
          connection.retry();
          for (const row of outbox.getSnapshot().messages)
            if (
              row.phase === "waiting" ||
              (row.phase === "rejected" && row.rejection?.code === "unconfirmed")
            )
              void outbox.retry(row.localId);
          onClose();
        }
      : null;
  return { sendFirst, sendError };
}

/**
 * Sign-out stopped this computer's Opensteer and the account's session is gone; what is left is
 * telling the account's Opensteer this computer left. Until that is done nothing else shows, so a
 * sign-in can't start on top of it. When it can't be done, the screen says so and tries again.
 */
export function SignOutProgress({
  bridge,
  state,
}: {
  readonly bridge: Pick<OpensteerDesktopBridge, "signOut">;
  readonly state: NonNullable<DeploymentAccessSnapshot["signOutState"]>;
}) {
  const [pending, setPending] = useState(false);
  const finishing = state === "finishing" || pending;
  return (
    <SetupFrame
      account={false}
      description={
        finishing
          ? "Removing this computer from your account."
          : "This computer couldn’t reach your account to finish. Check its internet connection, then try again."
      }
      footer={
        finishing ? null : (
          <button
            className="btn btn--primary"
            onClick={() => {
              setPending(true);
              void bridge
                .signOut()
                .then(
                  () => clearLocalDraftsAndSetup(null),
                  () => {},
                )
                .finally(() => setPending(false));
            }}
            type="button"
          >
            Try again
          </button>
        )
      }
      stepKey={finishing ? "finishing" : "failed"}
      title={finishing ? "Signing out…" : "Sign-out didn’t finish"}
    >
      {finishing ? <span aria-hidden className="setup-spinner" /> : null}
    </SetupFrame>
  );
}

/** What signing out does on this computer: pause the agents here, remove it, or neither. */
type SignOutKind = "pause" | "remove" | "plain";

const signOutQuestions = {
  pause: { question: { icon: "pause", tone: "amber" }, title: "Sign out and pause your agents?" },
  remove: {
    question: { icon: "desktop", tone: "neutral" },
    title: "Sign out and remove this computer?",
  },
  plain: { question: { icon: "log-out", tone: "neutral" }, title: "Sign out of Opensteer?" },
} as const satisfies Record<SignOutKind, { question: DialogQuestion; title: string }>;

/**
 * This computer can host one Opensteer and be a device of others at the same time.
 * Signing out pauses the first and removes this computer from the others it joined by account.
 */
export function SignOutDialog({
  bridge = null,
  hostClient = null,
  mainName = null,
  onClose,
  onConfirm,
  snapshot = null,
}: {
  readonly bridge?: PreviewBridge | null;
  readonly hostClient?: HostClient | null;
  /** The name of the account's main computer, when known. */
  readonly mainName?: string | null;
  readonly onClose: () => void;
  readonly onConfirm: () => Promise<void>;
  readonly snapshot?: DeploymentAccessSnapshot | null;
}) {
  const titleId = useId();
  const unsent = useUnsentCounts(hostClient);
  const { sendFirst, sendError } = useSendFirst(hostClient, onClose);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [inventory, setInventory] = useState<AccountLeaves>({ state: "loading" });
  const [attempt, setAttempt] = useState(0);
  const submitting = useRef(false);
  const account = snapshot?.account;
  const main = snapshot?.mainComputer;
  const hosts = main?.here === "main";
  const canCheck = typeof bridge?.accountSignOutPreview === "function";
  const leaves = inventory.state === "ready" ? inventory.memberships : [];
  // Until the list is read, a computer already added to the account reads as one it removes, so
  // the question doesn't change under the person as the answer arrives.
  const kind: SignOutKind = hosts
    ? "pause"
    : leaves.length > 0 || (inventory.state !== "ready" && main?.joined === true)
      ? "remove"
      : "plain";
  const context = JSON.stringify([
    account?.issuer,
    account?.subject,
    account?.email,
    account?.status,
    hosts,
  ]);
  const [openedFor] = useState(context);
  const active = useRef(false);
  useLayoutEffect(() => {
    active.current = context === openedFor;
    if (!active.current && !submitting.current) onClose();
    return () => {
      active.current = false;
    };
  }, [context, openedFor, onClose]);

  useEffect(() => {
    if (!bridge || !canCheck) return;
    let live = true;
    void readLeaves(bridge).then((result) => {
      if (live) setInventory(result);
    });
    return () => {
      live = false;
    };
  }, [bridge, canCheck, attempt]);

  const close = () => {
    if (!submitting.current) onClose();
  };
  const confirm = async () => {
    if (!bridge || inventory.state !== "ready" || submitting.current || !active.current) return;
    submitting.current = true;
    setPending(true);
    setError(null);
    try {
      // A device can join while this dialog is open. Never approve a different list silently.
      const current = await readLeaves(bridge);
      if (!active.current) {
        onClose();
        return;
      }
      if (current.state !== "ready" || !sameMemberships(leaves, current.memberships)) {
        setInventory(current);
        if (current.state === "ready")
          setError("Your devices changed while this was open. Check what signing out does now.");
        return;
      }
      await onConfirm();
      // The app can quit right after this closes, so nothing may still be on its way.
      await clearLocalDraftsAndSetup(unsent.review).catch(() => undefined);
    } catch {
      setError("Signing out didn’t finish. Try again.");
      return;
    } finally {
      submitting.current = false;
      setPending(false);
    }
    onClose();
  };
  const deletes = leaves.length > 0;
  const removal: DialogFact[] = [];
  if (deletes) {
    const names = new Intl.ListFormat("en").format(
      leaves.map(({ deploymentId, name }) =>
        deploymentId === main?.elsewhere?.deploymentId ? (mainName ?? name) : name,
      ),
    );
    const profiles =
      leaves.length === 1
        ? "You lose the browser profiles kept here for that Opensteer."
        : "You lose the browser profiles kept here for those Opensteers.";
    removal.push(
      { icon: "alert-circle", text: computerRemovalWorkIn(names), danger: true },
      { icon: "trash", text: `${profiles} ${desktopProfileRemoval}`, danger: true },
    );
    if (navigator.platform.startsWith("Mac"))
      removal.push({ icon: "alert-circle", text: macRemovalErases, danger: true });
  }
  const facts: readonly DialogFact[] =
    kind === "pause"
      ? [
          {
            icon: "pause",
            text: deletes
              ? `Agents in ${main?.hereName ?? "the Opensteer on this computer"} pause until you sign in here again.`
              : "They pause until you sign in here again.",
          },
          {
            icon: "folder",
            text: deletes
              ? "Its tasks and files stay on this computer."
              : "Tasks and files stay on this computer.",
          },
          ...removal,
        ]
      : kind === "remove"
        ? removal
        : [
            {
              icon: "user",
              text: account?.email ? (
                <>
                  You’re signed in as <span className="onboarding__address">{account.email}</span>.
                </>
              ) : (
                "You can sign in again at any time."
              ),
            },
          ];
  const asked = signOutQuestions[kind];
  return (
    <Dialog
      footer={
        <>
          <button
            autoFocus
            className="btn btn--ghost"
            disabled={pending}
            onClick={close}
            type="button"
          >
            Cancel
          </button>
          {sendFirst ? (
            <button className="btn" disabled={pending} onClick={sendFirst} type="button">
              Send first
            </button>
          ) : null}
          <button
            className={deletes || kind === "remove" ? "btn btn--destructive" : "btn btn--primary"}
            disabled={pending || !canCheck || inventory.state !== "ready" || context !== openedFor}
            onClick={() => void confirm()}
            type="button"
          >
            {pending ? (
              <span role="status">Signing out…</span>
            ) : kind === "remove" ? (
              "Sign out and remove"
            ) : (
              "Sign out"
            )}
          </button>
        </>
      }
      labelledBy={titleId}
      onClose={close}
      question={asked.question}
      title={<span id={titleId}>{asked.title}</span>}
    >
      <DialogFacts facts={[...facts, ...unsentFacts("app", unsent)]} />
      {inventory.state === "loading" && canCheck ? (
        <span className="visually-hidden" role="status">
          Checking what signing out changes…
        </span>
      ) : null}
      {!canCheck ? (
        <ErrorNotice message="Update Opensteer before signing out on this computer." />
      ) : inventory.state === "error" ? (
        <div className="dialog-retry">
          <ErrorNotice message="Opensteer couldn’t check what signing out removes." />
          <button
            className="btn btn--small"
            onClick={() => {
              setInventory({ state: "loading" });
              setAttempt((value) => value + 1);
            }}
            type="button"
          >
            Try again
          </button>
        </div>
      ) : null}
      <ErrorNotice message={error ?? sendError} />
    </Dialog>
  );
}

/** Signing out ends this browser’s session. Other devices stay signed in. */
export function BrowserSignOutDialog({
  failed,
  hostClient = null,
  onClose,
  onConfirm,
  where,
}: {
  readonly failed: boolean;
  readonly hostClient?: HostClient | null;
  readonly onClose: () => void;
  readonly onConfirm: (review: MessageOutboxReview | null) => void;
  /** Where the agents keep running: its own name, or "your Cloud Computer". Null: they don't. */
  readonly where: string | null;
}) {
  const titleId = useId();
  const unsent = useUnsentCounts(hostClient);
  const { sendFirst, sendError } = useSendFirst(hostClient, onClose);
  return (
    <Dialog
      footer={
        <>
          <button autoFocus className="btn btn--ghost" onClick={onClose} type="button">
            Cancel
          </button>
          {sendFirst ? (
            <button className="btn" onClick={sendFirst} type="button">
              Send first
            </button>
          ) : null}
          <button
            className="btn btn--primary"
            onClick={() => onConfirm(unsent.review)}
            type="button"
          >
            Sign out
          </button>
        </>
      }
      labelledBy={titleId}
      onClose={onClose}
      question={{ icon: "globe", tone: "neutral" }}
      title={<span id={titleId}>Sign out of this browser?</span>}
    >
      <DialogFacts
        facts={[
          ...(where
            ? [{ icon: "check", text: `Your agents keep running on ${where}.` } as const]
            : []),
          { icon: "check", text: "Your phone and computers stay signed in." },
          ...unsentFacts("browser", unsent),
        ]}
      />
      <ErrorNotice message={failed ? "Signing out didn’t finish. Try again." : sendError} />
    </Dialog>
  );
}
