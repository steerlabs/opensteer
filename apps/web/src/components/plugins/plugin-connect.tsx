import { Fragment, useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from "react";
import { useNavigate } from "react-router";
import { copyText } from "@opensteer/shared/clipboard";
import {
  pluginOwnAppSteps,
  readPluginAccountReview,
  type PluginConnectField,
  type PluginConnectPick,
  type PluginConnectPress,
  type PluginConnectView,
  type PluginConsentLine,
  type PluginRequirementTarget,
} from "@opensteer/client/plugins";
import { usePluginConnect } from "@opensteer/client/react";
import { pluginSignInSurface } from "../../integrations/plugin-sign-in-surface.js";
import { useShell } from "../app-shell.js";
import { Dialog } from "../dialog.js";
import { ExternalLink } from "../external-link.js";
import { Icon } from "../icon.js";
import { PluginIcon } from "../integration-icon.js";
import { restoreFocus } from "../restore-focus.js";
import { useSettingsRead } from "../settings/use-settings-read.js";

/** What the connect window is opened for. `useShell().openPluginConnect` opens it from anywhere. */
export interface PluginConnectInput {
  readonly target: PluginRequirementTarget;
  /** `own-app` only adds an app of the person's own, to sign in with later. */
  readonly purpose?: "connect" | "own-app";
  /** The plugin was installed the moment before, in the dialog this one takes over from. */
  readonly installed?: boolean;
  /** An account was connected, or an app saved. */
  readonly onChanged?: () => void;
  /**
   * The window went, done or not: what opened it may be gone, so the keyboard needs a place.
   * Without it that is the heading of the page underneath.
   */
  readonly onClosed?: () => void;
}

const toHeading = () =>
  restoreFocus(null, () => document.querySelector<HTMLElement>('h1[tabindex="-1"]'));

/**
 * The one window that connects an account to a plugin, over the whole app: what asked for it, such
 * as a task's Request, can settle and disappear before the person is done here.
 */
export function PluginConnectWindow({
  input,
  onClose: close,
}: {
  readonly input: PluginConnectInput;
  readonly onClose: () => void;
}) {
  const { desktopBridge, hostClient } = useShell();
  const navigate = useNavigate();
  const titleId = useId();
  const { installed = false, onChanged, onClosed = toHeading, purpose = "connect", target } = input;
  const onClose = () => {
    close();
    onClosed();
  };
  const read = useSettingsRead(
    () => readPluginAccountReview(hostClient, target),
    `plugin-account:${target.pluginId}:${target.requirement}:${target.scope}`,
    false,
    { pluginId: target.pluginId },
    "what this plugin asks for",
  );
  const surface = useMemo(
    () => pluginSignInSurface(desktopBridge, hostClient),
    [desktopBridge, hostClient],
  );
  const review = read.data ?? null;
  const connecting = usePluginConnect({
    client: hostClient,
    surface,
    target,
    review,
    purpose,
    onReviewChanged: read.reload,
    onConnected: () => onChanged?.(),
    onOpenAccount: () => {
      onClose();
      void navigate("/settings/account");
    },
    onDone: () => {
      if (purpose === "own-app") onChanged?.();
      onClose();
    },
  });
  const view: PluginConnectView =
    !review && read.error
      ? {
          ...connecting,
          loading: false,
          error: read.error,
          primary: { label: "Try again", press: read.reload },
        }
      : connecting;
  return (
    <Dialog
      continued={installed}
      labelledBy={titleId}
      onClose={onClose}
      question={{
        art: (
          <span className={`connect-window__tile connect-window__tile--${view.screen}`}>
            {review ? (
              <PluginIcon
                iconRef={review.plugin.iconRef}
                id={review.requirement.provider}
                name={review.requirement.providerName}
                size="lg"
              />
            ) : (
              <span aria-hidden className="intg-icon intg-icon--lg" />
            )}
            {view.screen === "done" ? (
              <span aria-hidden className="connect-window__done">
                <Icon name="check" />
              </span>
            ) : null}
          </span>
        ),
      }}
      title={
        <span className="connect-window__title" key={view.screen}>
          {view.step ? (
            <span className="connect-window__step">
              {Array.from({ length: pluginOwnAppSteps }, (_, index) => (
                <span aria-hidden data-on={index < view.step! || undefined} key={index} />
              ))}
              Step {view.step} of {pluginOwnAppSteps}
            </span>
          ) : installed && view.screen === "connect" ? (
            <span className="connect-window__installed">
              <Icon name="check" />
              Installed. Now connect it.
            </span>
          ) : null}
          <span id={titleId}>{view.title}</span>
        </span>
      }
    >
      <ConnectScreen view={view} />
    </Dialog>
  );
}

/** One screen: its parts from the top, then the main button, always in the same place. */
function ConnectScreen({ view }: { readonly view: PluginConnectView }) {
  const screen = useRef<HTMLFormElement>(null);
  const shown = useRef(view.screen);
  const held = useRef<HTMLElement>(null);
  useEffect(() => {
    const moved = shown.current !== view.screen;
    shown.current = view.screen;
    const pressed = held.current;
    const lost = pressed?.isConnected === false && document.activeElement === document.body;
    if (!moved && !lost) return;
    // The control that led here is gone, with its screen or alone: start at this screen's first
    // field, or its main button. What took the main button's own place is that button.
    const main = screen.current?.querySelector<HTMLElement>(
      "a.connect-window__primary, button.connect-window__primary",
    );
    const next =
      !moved && pressed?.matches(".connect-window__primary")
        ? main
        : (screen.current?.querySelector<HTMLElement>("input, select") ?? main);
    next?.focus({ preventScroll: true });
  });
  // Never shorter than a screen before it, so the main button stays where it was pressed.
  const tallest = useRef(0);
  useLayoutEffect(() => {
    tallest.current = Math.max(tallest.current, screen.current?.offsetHeight ?? 0);
  });
  const { copy, permissions, primary } = view;
  return (
    <form
      className="connect-window"
      key={view.screen}
      onFocus={(event) => {
        held.current = event.target;
      }}
      style={{ minHeight: tallest.current || undefined }}
      onSubmit={(event) => {
        event.preventDefault();
        if (primary && !primary.disabled && !primary.busy && !primary.url) primary.press();
      }}
      ref={screen}
    >
      {view.screen === "create-app" && view.ways ? <WayPick pick={view.ways} /> : null}
      {view.text ? (
        <p className="connect-window__text" role={view.screen === "done" ? "status" : undefined}>
          {view.text}
        </p>
      ) : null}
      {view.facts.length ? (
        <ul className="connect-window__facts">
          {view.facts.map((fact) => (
            <ConnectFact fact={fact} key={fact.key} />
          ))}
        </ul>
      ) : null}
      {view.accounts ? <AccountPick pick={view.accounts} /> : null}
      {view.screen === "connect" && view.ways ? <WayPick pick={view.ways} /> : null}
      {copy ? <CopyValue label={copy.label} value={copy.value} /> : null}
      {permissions.length ? (
        <details className="connect-window__permissions">
          <summary>
            Permissions it needs <span>{permissions.length}</span>
            <Icon name="chevron-down" />
          </summary>
          <ul>
            {permissions.map((permission) => (
              <li key={permission}>
                <code>{permission}</code>
              </li>
            ))}
          </ul>
        </details>
      ) : null}
      {view.fields.map((field) => (
        <ConnectField field={field} key={field.key} />
      ))}
      <div className="connect-window__end">
        {view.error ? (
          <p className="connect-window__error" role="alert">
            {view.error}
          </p>
        ) : null}
        {primary ? (
          <Press
            className={`btn connect-window__primary ${
              view.screen === "waiting" && primary.busy
                ? "connect-window__primary--waiting"
                : "btn--primary"
            }`}
            press={primary}
            submit
          />
        ) : view.loading ? (
          <span className="skeleton connect-window__primary" role="status">
            <span className="visually-hidden">Getting this ready</span>
          </span>
        ) : null}
        {/* Its row stays when it is empty, so the button above never shifts. */}
        <p className="connect-window__links">
          {view.note ? <span>{view.note}</span> : null}
          {[...(view.back ? [{ label: "Back", press: view.back }] : []), ...view.links].map(
            (link) => (
              <Press className="connect-window__link" key={link.label} press={link} />
            ),
          )}
        </p>
      </div>
    </form>
  );
}

const factIcon = (fact: PluginConsentLine) =>
  fact.key === "credential"
    ? fact.tone === "warn"
      ? "eye"
      : "lock"
    : fact.key === "trust"
      ? "bolt"
      : fact.key === "ai"
        ? "brain"
        : fact.tone === "warn"
          ? "code"
          : "shield";

export function ConnectFact({ fact }: { readonly fact: PluginConsentLine }) {
  return (
    <li className={`connect-window__fact connect-window__fact--${fact.tone}`}>
      <Icon name={factIcon(fact)} />
      <span>
        {fact.text}
        {fact.note ? (
          <small>
            {fact.note}
            {/* Each site the credential may reach, apart from the plugin's names. */}
            {fact.sites.map((site, index) => (
              <Fragment key={site}>
                {index ? ", " : " "}
                <span className="connect-window__site">{site}</span>
              </Fragment>
            ))}
          </small>
        ) : null}
      </span>
    </li>
  );
}

function AccountPick({ pick }: { readonly pick: PluginConnectPick }) {
  const name = useId();
  return (
    <fieldset className="connect-window__accounts">
      <legend className="visually-hidden">{pick.label}</legend>
      {pick.choices.map((choice) => (
        <label key={choice.value}>
          <input
            checked={choice.value === pick.value}
            name={name}
            onChange={() => pick.pick(choice.value)}
            type="radio"
            value={choice.value}
          />
          <span>
            <span>{choice.label}</span>
            {choice.detail ? <small>{choice.detail}</small> : null}
          </span>
        </label>
      ))}
    </fieldset>
  );
}

function WayPick({ pick }: { readonly pick: PluginConnectPick }) {
  return (
    <label className="connect-window__field">
      <span>{pick.label}</span>
      <select
        className="select-input"
        onChange={(event) => pick.pick(event.currentTarget.value)}
        value={pick.value}
      >
        {pick.choices.map((choice) => (
          <option key={choice.value} value={choice.value}>
            {choice.label}
          </option>
        ))}
      </select>
    </label>
  );
}

function ConnectField({ field }: { readonly field: PluginConnectField }) {
  const hint = useId();
  const shared = {
    "aria-describedby": field.description ? hint : undefined,
    onChange: (event: { currentTarget: { value: string } }) =>
      field.change(event.currentTarget.value),
    value: field.value,
  };
  return (
    <label className="connect-window__field">
      <span>
        {field.label}
        {field.optional ? <small> (optional)</small> : null}
      </span>
      {field.choices ? (
        <select className="select-input" {...shared}>
          <option value="">Choose…</option>
          {field.choices.map((choice) => (
            <option key={choice} value={choice}>
              {choice}
            </option>
          ))}
        </select>
      ) : (
        <input
          autoCapitalize="none"
          autoComplete="off"
          autoCorrect="off"
          className="text-input"
          inputMode={field.numeric ? "decimal" : undefined}
          spellCheck={false}
          type={field.secret ? "password" : "text"}
          {...shared}
        />
      )}
      {field.description ? <small id={hint}>{field.description}</small> : null}
    </label>
  );
}

/** A value to paste at the service, whole, with its own Copy. */
function CopyValue({ label, value }: { readonly label: string; readonly value: string }) {
  const [copied, setCopied] = useState<boolean>();
  useEffect(() => {
    if (!copied) return;
    const timer = window.setTimeout(() => setCopied(undefined), 2_000);
    return () => window.clearTimeout(timer);
  }, [copied]);
  return (
    <div className="connect-window__copy">
      <code>{value}</code>
      <button
        aria-label={`Copy ${label}`}
        className="btn btn--small"
        onClick={() => void copyText(value).then(setCopied)}
        type="button"
      >
        {copied ? "Copied" : "Copy"}
      </button>
      <span className={copied === false ? undefined : "visually-hidden"} role="status">
        {copied === false
          ? "Copy was blocked. Select the text to copy it."
          : copied
            ? "Copied"
            : ""}
      </span>
    </div>
  );
}

function Press({
  className,
  press,
  submit = false,
}: {
  readonly className: string;
  readonly press: PluginConnectPress;
  readonly submit?: boolean;
}) {
  const label = (
    <>
      <span>{press.label}</span>
      {press.opens && !press.busy ? <Icon name="external-link" /> : null}
    </>
  );
  return press.url ? (
    <ExternalLink className={className} href={press.url} onOpen={press.press}>
      {label}
    </ExternalLink>
  ) : (
    // Not `disabled`, which would drop the focus the person's last press left here.
    <button
      aria-disabled={press.busy || press.disabled || undefined}
      className={className}
      onClick={submit || press.busy || press.disabled ? undefined : press.press}
      type={submit ? "submit" : "button"}
    >
      {label}
    </button>
  );
}
