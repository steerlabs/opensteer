import { useEffect, useRef, useState, useSyncExternalStore, type ReactNode } from "react";
import type {
  AccountSignInFlow,
  AccountSignInState,
  HarnessAuthenticationView,
} from "@opensteer/client/host";
import type { TabId } from "@opensteer/core";
import type { HarnessSetupMethod, HostApiCommandInput } from "@opensteer/protocol";
import { copyText } from "@opensteer/shared/clipboard";
import { Dialog } from "./dialog.js";
import { ExternalLink } from "./external-link.js";
import { Icon, type IconName } from "./icon.js";

const copiedDwellMs = 2_000;

/** What adding an account takes: the account to create and how to talk about it. */
export interface AddHarnessAccount {
  readonly continued?: boolean;
  readonly onAdded?: (harnessInstanceId: string) => void;
  /** Leaves this sign-in for the other sources the engine offers. */
  readonly otherSources?: () => void;
  /** The way in to use, when the caller already knows it. */
  readonly selectMethod?: (methods: readonly HarnessSetupMethod[]) => string | undefined;
  readonly request: Extract<HostApiCommandInput, { readonly type: "harness.create" }>;
  readonly title: string;
  readonly whereLabel: string;
}

type PendingView = Extract<HarnessAuthenticationView, { readonly kind: "pending" }>;

const methodIcons = {
  "browser-code": "globe",
  "device-code": "devices",
  "local-import": "download",
  "secret-input": "key",
} as const satisfies Record<HarnessSetupMethod["kind"], IconName>;

type CopyState = "idle" | "copied" | "failed";

/**
 * Every way into an AI account, drawn from one flow: a code to enter, a page
 * that hands one back, or a key to paste. It only draws what the flow reports,
 * so web and mobile cannot disagree about what happens next.
 */
export function AccountSignInDialog({
  continued = false,
  flow,
  onClose,
  onCancel = onClose,
  onDone,
  onOtherSources,
  onShowTab,
  title,
  whereLabel,
}: {
  /** Follows another dialog, so it appears without entering again. */
  readonly continued?: boolean;
  readonly flow: AccountSignInFlow;
  readonly onClose: () => void;
  readonly onCancel?: () => void;
  readonly onDone: (state: Extract<AccountSignInState, { readonly kind: "done" }>) => void;
  readonly onOtherSources?: (() => void) | undefined;
  /** Shows a tab of the Home's browser, where a sign-in that returns there is finished. */
  readonly onShowTab?: ((tabId: TabId) => void) | undefined;
  readonly title: string;
  readonly whereLabel: string;
}) {
  const state = useSyncExternalStore(flow.subscribe, flow.getState);
  const signingIn = state.kind === "signing-in" ? state : null;
  const method = signingIn?.methods.find(({ methodId }) => methodId === signingIn.methodId) ?? null;
  const view = signingIn?.session?.view ?? null;
  const pending = view?.kind === "pending" ? view : null;
  const code = pending && pending.inputPrompt === undefined ? pending.userCode : null;

  const [here, setHere] = useState(false);
  const [useHomeBrowser, setUseHomeBrowser] = useState(false);
  const [opened, setOpened] = useState(false);
  const [openError, setOpenError] = useState<string | null>(null);
  const [value, setValue] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [secretShown, setSecretShown] = useState(false);
  const [copy, setCopy] = useState<CopyState>("idle");
  const [linkCopy, setLinkCopy] = useState<CopyState>("idle");
  const codeRef = useRef<HTMLElement | null>(null);
  const primaryRef = useRef<HTMLAnchorElement | null>(null);
  const copiedTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const linkTimer = useRef<ReturnType<typeof setTimeout> | null>(null);

  const methodId = signingIn?.methodId ?? null;
  useEffect(() => {
    setHere(false);
    setUseHomeBrowser(false);
    setOpened(false);
    setOpenError(null);
    setSecretShown(false);
    setValue("");
  }, [methodId]);
  useEffect(() => {
    setCopy("idle");
  }, [code]);
  const link = pending?.verificationUrl ?? null;
  useEffect(() => {
    setLinkCopy("idle");
  }, [link]);
  useEffect(() => {
    if (pending && !opened) primaryRef.current?.focus({ preventScroll: true });
  }, [pending === null, opened]);
  useEffect(
    () => () => {
      if (copiedTimer.current !== null) clearTimeout(copiedTimer.current);
      if (linkTimer.current !== null) clearTimeout(linkTimer.current);
    },
    [],
  );

  const settled = useRef(false);
  useEffect(() => {
    if (settled.current) return;
    if (state.kind === "done") {
      settled.current = true;
      onDone(state);
    } else if (state.kind === "cancelled") {
      settled.current = true;
      onClose();
    }
  }, [onClose, onDone, state]);

  const copyCode = (text: string) => {
    void copyText(text).then((copied) => {
      if (copiedTimer.current !== null) clearTimeout(copiedTimer.current);
      setCopy(copied ? "copied" : "failed");
      if (copied) {
        copiedTimer.current = setTimeout(() => setCopy("idle"), copiedDwellMs);
      } else if (codeRef.current) {
        globalThis.getSelection?.()?.selectAllChildren(codeRef.current);
      }
    });
  };
  /** For a browser this dialog cannot open: another profile, or another device. */
  const copyLink = (onCopied?: () => void) =>
    link === null ? null : (
      <CopyLink
        copy={linkCopy}
        onCopy={() =>
          void copyText(link).then((copied) => {
            if (linkTimer.current !== null) clearTimeout(linkTimer.current);
            setLinkCopy(copied ? "copied" : "failed");
            if (!copied) return;
            linkTimer.current = setTimeout(() => setLinkCopy("idle"), copiedDwellMs);
            onCopied?.();
          })
        }
        url={link}
      />
    );
  const submit = () => {
    if (!pending || value.length === 0 || submitting) return;
    setSubmitting(true);
    void flow
      .submit(value)
      .then(() => setValue(""))
      .finally(() => setSubmitting(false));
  };
  const openPage = (url: string, label: string, primary: boolean, onOpen?: () => void) => (
    <ExternalLink
      authorization
      className={primary ? "btn btn--primary" : "btn"}
      href={url}
      onOpen={() => {
        onOpen?.();
        setOpened(true);
        setOpenError(null);
      }}
      onOpenError={(reason) => {
        if (reason instanceof Error && reason.message === "Sign-in canceled.") return;
        setOpenError("Couldn’t open this page. Try again.");
      }}
      {...(primary ? { ref: primaryRef } : {})}
    >
      {label}
      <Icon name="external-link" />
    </ExternalLink>
  );

  const cancel = (
    <button className="btn btn--ghost" onClick={onCancel} type="button">
      Cancel
    </button>
  );
  const methods = signingIn?.methods ?? [];
  const otherProvider = onOtherSources ? (
    <button
      className="btn btn--ghost account-sign-in__alternative"
      onClick={onOtherSources}
      type="button"
    >
      Another provider
    </button>
  ) : null;

  let body: ReactNode;
  let footer: ReactNode = cancel;
  const failure = signingIn?.error ?? (view?.kind === "failed" ? view.detail : null);

  if (state.kind === "finishing") {
    footer = null;
    body = <Status>Signed in. Finishing up…</Status>;
  } else if (state.kind === "duplicate") {
    footer = (
      <>
        <button className="btn btn--ghost" onClick={() => flow.keepDuplicate()} type="button">
          Keep both
        </button>
        <button
          className="btn btn--primary"
          onClick={() => void flow.removeDuplicate()}
          type="button"
        >
          Remove this one
        </button>
      </>
    );
    body = (
      <div className="notice notice--warn" role="status">
        {state.accountLabel} is already added. Your browser may have used that account.
      </div>
    );
  } else if (state.kind === "failed") {
    footer = (
      <>
        {cancel}
        <button className="btn btn--primary" onClick={() => flow.retry()} type="button">
          Try again
        </button>
      </>
    );
    body = (
      <div className="notice notice--error" role="alert">
        {state.message}
      </div>
    );
  } else if (failure !== null && !pending) {
    footer = (
      <>
        {otherProvider}
        {cancel}
        <button className="btn btn--primary" onClick={() => flow.retry()} type="button">
          Try again
        </button>
      </>
    );
    body = (
      <div className="notice notice--error" role="alert">
        {failure}
      </div>
    );
  } else if (view?.kind === "disconnected") {
    body = (
      <div className="notice notice--warn" role="status">
        {whereLabel} is offline. Sign-in continues when it’s back.
      </div>
    );
  } else if (method?.kind === "secret-input") {
    const placeholder = method.inputPlaceholder;
    footer = (
      <>
        {otherProvider}
        {cancel}
        <button
          className="btn btn--primary"
          disabled={!pending || value.length === 0 || submitting}
          form="account-sign-in-form"
          type="submit"
        >
          {submitting ? "Saving…" : "Save"}
        </button>
      </>
    );
    body = (
      <form
        className="account-sign-in__form"
        id="account-sign-in-form"
        onSubmit={(event) => {
          event.preventDefault();
          submit();
        }}
      >
        {failure !== null ? (
          <div className="notice notice--error" role="alert">
            {failure}
          </div>
        ) : null}
        <div className="field">
          <label className="field__label" htmlFor="account-sign-in-secret">
            {pending?.inputPrompt ?? method.inputLabel}
          </label>
          <span className="account-sign-in__secret">
            <input
              aria-describedby="account-sign-in-secret-hint"
              autoCapitalize="off"
              autoComplete="off"
              autoFocus
              className="text-input"
              disabled={submitting}
              id="account-sign-in-secret"
              onChange={(event) => setValue(event.target.value)}
              spellCheck={false}
              type={secretShown ? "text" : "password"}
              value={value}
              {...(placeholder ? { placeholder } : {})}
            />
            <button
              aria-label="Show what you typed"
              aria-pressed={secretShown}
              className="icon-btn icon-btn--small eye-toggle"
              onClick={() => setSecretShown(!secretShown)}
              title={secretShown ? "Hide" : "Show"}
              type="button"
            >
              <Icon name="eye" />
            </button>
          </span>
          <span className="field__hint" id="account-sign-in-secret-hint">
            Stored only on {whereLabel}.
          </span>
        </div>
      </form>
    );
  } else if (pending && code !== null) {
    body = (
      <DeviceCode
        code={code}
        codeRef={codeRef}
        copy={copy}
        failure={failure}
        link={copyLink()}
        onCopy={() => copyCode(code)}
        opened={opened}
        openError={openError}
        view={pending}
      />
    );
    footer = (
      <>
        {otherProvider}
        {cancel}
        {failure !== null ? (
          <button className="btn btn--primary" onClick={() => flow.retry()} type="button">
            Try again
          </button>
        ) : pending.verificationUrl ? (
          opened ? (
            openPage(pending.verificationUrl, "Open browser again", false)
          ) : (
            openPage(pending.verificationUrl, "Copy code and open browser", true, () =>
              copyCode(code),
            )
          )
        ) : null}
      </>
    );
  } else if (pending && signingIn?.loopbackRelay && !here && !useHomeBrowser) {
    const relay = signingIn.loopbackRelay;
    const busy = relay.status === "active" || relay.status === "submitting";
    footer = (
      <>
        {otherProvider}
        {cancel}
        {relay.status === "failed" ? (
          <>
            {signingIn.homeBrowser && onShowTab ? (
              <button className="btn" onClick={() => setUseHomeBrowser(true)} type="button">
                Open in {whereLabel}’s browser
              </button>
            ) : null}
            <button className="btn" onClick={() => setHere(true)} type="button">
              Paste code or link
            </button>
          </>
        ) : null}
        <button
          className="btn btn--primary"
          disabled={busy}
          onClick={() => void flow.startLoopbackRelay()}
          type="button"
        >
          {relay.status === "submitting"
            ? "Finishing…"
            : relay.status === "active"
              ? "Waiting for browser…"
              : relay.status === "failed"
                ? "Try again"
                : "Open sign-in page"}
        </button>
      </>
    );
    body = (
      <div className="account-sign-in__form">
        <p className="account-sign-in__lead">
          Sign in on the page that opens. Opensteer will finish automatically when you’re done.
        </p>
        {failure !== null || relay.error !== null ? (
          <div className="notice notice--error" role="alert">
            {failure ?? relay.error}
          </div>
        ) : null}
        {relay.status === "submitting" && failure === null ? (
          <Status>Finishing sign-in…</Status>
        ) : relay.status === "active" && failure === null ? (
          <>
            <Status>Waiting for you to finish in your browser…</Status>
            {/* This device is listening, so the copied link still finishes by itself here. */}
            {copyLink()}
            <button
              className="btn btn--ghost btn--small account-sign-in__fallback"
              onClick={() => setHere(true)}
              type="button"
            >
              Didn’t finish automatically? Paste code or link
            </button>
          </>
        ) : (
          // Opened elsewhere, the page cannot come back by itself; its answer is pasted.
          copyLink(() => setHere(true))
        )}
      </div>
    );
  } else if (pending && signingIn?.homeBrowser && onShowTab && !here) {
    const homeBrowser = signingIn.homeBrowser;
    const show = () => {
      if (homeBrowser.tabId !== null) onShowTab(homeBrowser.tabId);
      else
        void flow.openHomeBrowser().then((tabId) => {
          if (tabId !== null) onShowTab(tabId);
        });
    };
    footer = (
      <>
        {otherProvider}
        {cancel}
        {/* One way in from here: that computer's browser. This device is offered only once
            that browser could not open the page, to paste back where it lands. */}
        {homeBrowser.error !== null ? (
          <button className="btn" onClick={() => setHere(true)} type="button">
            Open on this device
          </button>
        ) : null}
        <button
          className="btn btn--primary"
          disabled={homeBrowser.opening}
          onClick={show}
          type="button"
        >
          {homeBrowser.opening ? "Opening…" : `Open in ${whereLabel}’s browser`}
        </button>
      </>
    );
    body = (
      <div className="account-sign-in__form">
        <p className="account-sign-in__lead">
          This sign-in finishes on {whereLabel}. It opens there as a browser tab you use from here,
          and the tab closes when you’re done.
        </p>
        {failure !== null || homeBrowser.error !== null ? (
          <div className="notice notice--error" role="alert">
            {failure ?? homeBrowser.error}
          </div>
        ) : null}
        {copyLink(() => setHere(true))}
      </div>
    );
  } else if (pending && signingIn?.isLocalLoopback && pending.verificationUrl && !here) {
    footer = (
      <>
        {otherProvider}
        {cancel}
        {failure !== null ? (
          <button className="btn" onClick={() => flow.retry()} type="button">
            Try again
          </button>
        ) : null}
        {opened
          ? openPage(pending.verificationUrl, "Open again", false)
          : openPage(pending.verificationUrl, "Open sign-in page", true)}
      </>
    );
    body = (
      <div className="account-sign-in__form">
        <p className="account-sign-in__lead">
          Sign in on the page that opens. Opensteer will finish automatically.
        </p>
        {failure !== null || openError !== null ? (
          <div className="notice notice--error" role="alert">
            {failure ?? openError}
          </div>
        ) : null}
        {opened && failure === null ? (
          <Status>Waiting for you to finish in your browser…</Status>
        ) : null}
        {copyLink(() => setOpened(true))}
        {opened || failure !== null ? (
          <button
            className="btn btn--ghost btn--small account-sign-in__fallback"
            onClick={() => setHere(true)}
            type="button"
          >
            Didn’t finish automatically? Paste code or link
          </button>
        ) : null}
      </div>
    );
  } else if (pending) {
    footer = (
      <>
        {otherProvider}
        {cancel}
        {failure !== null ? (
          <button className="btn" onClick={() => flow.retry()} type="button">
            Try again
          </button>
        ) : null}
        {pending.verificationUrl
          ? opened
            ? openPage(pending.verificationUrl, "Open again", false)
            : openPage(pending.verificationUrl, "Open sign-in page", true)
          : null}
        {opened || !pending.verificationUrl ? (
          <button
            className="btn btn--primary"
            disabled={value.length === 0 || submitting}
            form="account-sign-in-form"
            type="submit"
          >
            {submitting ? "Submitting…" : "Submit"}
          </button>
        ) : null}
      </>
    );
    body = (
      <form
        className="account-sign-in__form"
        id="account-sign-in-form"
        onSubmit={(event) => {
          event.preventDefault();
          submit();
        }}
      >
        <p className="account-sign-in__lead">Sign in on the page that opens.</p>
        {failure !== null || openError !== null ? (
          <div className="notice notice--error" role="alert">
            {failure ?? openError}
          </div>
        ) : null}
        {copyLink(() => setOpened(true))}
        <label className="field">
          <span className="field__label">{pending.inputPrompt}</span>
          <input
            autoComplete="one-time-code"
            className="text-input"
            disabled={submitting}
            onChange={(event) => setValue(event.target.value)}
            spellCheck={false}
            type="text"
            value={value}
          />
        </label>
        {here ? (
          <button
            className="btn btn--ghost btn--small account-sign-in__fallback"
            onClick={() => setHere(false)}
            type="button"
          >
            Back to automatic sign-in
          </button>
        ) : null}
      </form>
    );
  } else {
    if (signingIn) {
      footer = (
        <>
          {otherProvider}
          {cancel}
        </>
      );
    }
    body = (
      <div
        aria-busy="true"
        aria-label="Getting ready"
        className="account-sign-in__code"
        role="status"
      >
        <span className="skeleton account-sign-in__skeleton" />
      </div>
    );
  }

  return (
    <Dialog
      continued={continued}
      footer={footer}
      labelledBy="account-sign-in-title"
      onClose={onClose}
      title={title}
    >
      <div className="account-sign-in">
        {methods.length > 1 ? (
          <div aria-label="Sign in with" className="account-sign-in__methods" role="group">
            {methods.map((candidate) => (
              <button
                aria-pressed={candidate.methodId === methodId}
                key={candidate.methodId}
                onClick={() => {
                  if (candidate.methodId !== methodId) flow.chooseMethod(candidate.methodId);
                }}
                type="button"
              >
                <Icon name={methodIcons[candidate.kind]} />
                {candidate.label}
              </button>
            ))}
          </div>
        ) : null}
        {body}
      </div>
    </Dialog>
  );
}

function Status({ children }: { readonly children: ReactNode }) {
  return (
    <p className="account-sign-in__status" role="status">
      <span aria-hidden className="spinner" />
      {children}
    </p>
  );
}

function CopyLink({
  copy,
  onCopy,
  url,
}: {
  readonly copy: CopyState;
  readonly onCopy: () => void;
  readonly url: string;
}) {
  return (
    <div className="account-sign-in__link">
      <button className="btn btn--ghost btn--small" onClick={onCopy} type="button">
        <Icon name={copy === "copied" ? "check" : "link"} />
        {copy === "copied" ? "Link copied" : "Copy sign-in link"}
      </button>
      <span aria-live="polite" className="visually-hidden">
        {copy === "copied" ? "Link copied" : ""}
      </span>
      {copy === "failed" ? (
        <label className="field" role="alert">
          <span className="account-sign-in__warning">Couldn’t copy. Copy it from here.</span>
          <input
            aria-label="Sign-in link"
            className="text-input"
            onFocus={(event) => event.target.select()}
            readOnly
            value={url}
          />
        </label>
      ) : null}
    </div>
  );
}

function DeviceCode({
  code,
  codeRef,
  copy,
  failure,
  link,
  onCopy,
  opened,
  openError,
  view,
}: {
  readonly code: string;
  readonly codeRef: React.RefObject<HTMLElement | null>;
  readonly copy: CopyState;
  readonly failure: string | null;
  readonly link: ReactNode;
  readonly onCopy: () => void;
  readonly opened: boolean;
  readonly openError: string | null;
  readonly view: PendingView;
}) {
  return (
    <>
      <p className="account-sign-in__lead">Enter this code on the page that opens.</p>
      <div className="account-sign-in__code">
        <code aria-label="One-time code" ref={codeRef}>
          {code}
        </code>
        <button
          className={`btn btn--small account-sign-in__copy${copy === "copied" ? " is-copied" : ""}`}
          onClick={onCopy}
          type="button"
        >
          <Icon name={copy === "copied" ? "check" : "copy"} />
          {copy === "copied" ? "Copied" : "Copy"}
        </button>
      </div>
      {copy === "failed" ? (
        <p className="account-sign-in__warning" role="alert">
          Couldn’t copy. Select the code and copy it yourself.
        </p>
      ) : null}
      {view.codeReplaced ? (
        <div className="notice notice--warn" role="status">
          You have a new code. Use this one.
        </div>
      ) : null}
      {failure !== null || openError !== null ? (
        <div className="notice notice--error" role="alert">
          {failure ?? openError}
        </div>
      ) : null}
      {link}
      {opened && failure === null ? (
        <Status>Waiting for you to finish in your browser…</Status>
      ) : null}
    </>
  );
}

/**
 * Stands in for the sign-in dialog while the person finishes in a tab of the
 * Home's browser. It keeps the sign-in going, finishes it when it succeeds, and
 * hands back to the dialog for anything the person must read or decide.
 */
export function AccountSignInAside({
  flow,
  onCancel,
  onDone,
  onReturn,
  title,
}: {
  readonly flow: AccountSignInFlow;
  readonly onCancel: () => void;
  readonly onDone: (state: Extract<AccountSignInState, { readonly kind: "done" }>) => void;
  readonly onReturn: () => void;
  readonly title: string;
}) {
  const state = useSyncExternalStore(flow.subscribe, flow.getState);
  const settled = useRef(false);
  useEffect(() => {
    if (settled.current) return;
    if (state.kind === "done") {
      settled.current = true;
      onDone(state);
    } else if (
      state.kind === "failed" ||
      state.kind === "duplicate" ||
      (state.kind === "signing-in" && (state.error !== null || state.homeBrowser === null))
    ) {
      settled.current = true;
      onReturn();
    }
  }, [onDone, onReturn, state]);
  return (
    <div className="notice notice--accent account-sign-in-aside" role="status">
      <div>
        {state.kind === "finishing"
          ? "Signed in. Finishing up…"
          : `${title}: finish signing in in the browser tab.`}
      </div>
      <button className="btn btn--small" onClick={onReturn} type="button">
        Back to sign-in
      </button>
      <button className="btn btn--small btn--ghost" onClick={onCancel} type="button">
        Cancel
      </button>
    </div>
  );
}
