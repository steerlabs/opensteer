import { useEffect, useRef, useState } from "react";
import {
  appShareView,
  republishApp,
  shareApp,
  stopSharingApp,
  type AppShareView,
  type HostClient,
} from "@opensteer/client/host";
import { usePlugin } from "@opensteer/client/react";
import type { AppHostedBlocker } from "@opensteer/core";
import type { InstalledPluginView } from "@opensteer/protocol";
import { copyText } from "@opensteer/shared/clipboard";
import { Icon } from "../icon.js";
import { Popover } from "../popover.js";
import { useStartTaskFor } from "../start-task-draft.js";
import { act, failureWords } from "../use-action.js";

/**
 * An app's Share button: it opens the Share panel, the way a document is shared. Nothing shows
 * for a page that only this Home can serve.
 */
export function ShareButton({
  hostClient,
  pluginId,
  className = "btn btn--small app-share-button",
}: {
  readonly hostClient: HostClient;
  readonly pluginId: string;
  readonly className?: string;
}) {
  const { plugin } = usePlugin(hostClient, pluginId);
  const [open, setOpen] = useState(false);
  const anchor = useRef<HTMLButtonElement | null>(null);
  if (!plugin?.share) return null;
  const { shared } = appShareView(plugin);
  return (
    <>
      <button
        aria-expanded={open}
        aria-haspopup="dialog"
        className={className}
        data-shared={shared || undefined}
        onClick={() => setOpen((value) => !value)}
        ref={anchor}
        title={shared ? "Anyone with the link can open it" : "Share"}
        type="button"
      >
        <Icon name={shared ? "globe" : "share"} />
        Share
      </button>
      {open && anchor.current ? (
        <Popover
          align="end"
          anchor={anchor.current}
          below
          className="popover--share"
          label={`Share ${plugin.plugin.name}`}
          onClose={() => setOpen(false)}
          role="dialog"
        >
          <SharePanel hostClient={hostClient} onDone={() => setOpen(false)} plugin={plugin} />
        </Popover>
      ) : null}
    </>
  );
}

/**
 * Who can open the app, its link, and whether the link serves it yet. In a popover it has a title
 * and Done; on the app's settings page it is the Sharing card's body.
 */
export function SharePanel({
  hostClient,
  plugin,
  onDone,
  onChanged,
}: {
  readonly hostClient: HostClient;
  readonly plugin: InstalledPluginView;
  readonly onDone?: () => void;
  /** After a change lands: a page that holds its own copy of the plugin reads it again. */
  readonly onChanged?: () => void;
}) {
  const view = appShareView(plugin);
  const pluginId = plugin.plugin.id;
  const [choosing, setChoosing] = useState<boolean | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);
  useEffect(() => {
    if (!copied) return;
    const timer = setTimeout(() => setCopied(false), 1_800);
    return () => clearTimeout(timer);
  }, [copied]);
  // The choice shows at once, until the app's next read says the same or the change fails.
  const shared = choosing ?? view.shared;
  useEffect(() => {
    if (choosing !== null && view.shared === choosing) setChoosing(null);
  }, [choosing, view.shared]);
  const run = (label: string, done: string, work: () => Promise<unknown>) => {
    if (busy) return;
    setBusy(true);
    setError(null);
    void act(hostClient, { label, done }, work)
      .catch((reason: unknown) => {
        setChoosing(null);
        setError(failureWords(reason) ?? "That didn't work. Try again.");
      })
      .finally(() => {
        setBusy(false);
        onChanged?.();
      });
  };
  const choose = (link: boolean) => {
    if (busy || link === shared) return;
    setChoosing(link);
    if (link) run("share this app", "shared", () => shareApp(hostClient, pluginId));
    else run("stop sharing this app", "stopped", () => stopSharingApp(hostClient, pluginId));
  };
  const blocked = !view.shared && (view.refused !== null || view.blocker !== null);
  return (
    <div className="app-share">
      {onDone ? <h2 className="app-share__title">Share {plugin.plugin.name}</h2> : null}
      <div aria-label="Who can open it" className="app-share__options" role="radiogroup">
        <ShareOption
          checked={!shared}
          detail="Only you can open it"
          disabled={busy}
          icon="lock"
          label="Only you"
          onSelect={() => choose(false)}
        />
        <ShareOption
          checked={shared}
          detail={
            blocked ? (view.refused ?? blockerWords(view.blocker!)) : "No Opensteer account needed"
          }
          disabled={busy || blocked}
          icon="globe"
          label="Anyone with the link"
          onSelect={() => choose(true)}
        />
      </div>
      <ShareStatus
        busy={busy}
        choosing={choosing}
        error={error}
        hostClient={hostClient}
        plugin={plugin}
        retry={(version) =>
          run("publish this app", "started", () => republishApp(hostClient, pluginId, version))
        }
        view={view}
      />
      <div className="app-share__footer">
        <button
          className="btn btn--small app-share__copy"
          disabled={!shared || !view.link}
          onClick={() => {
            if (view.link) void copyText(view.link).then((ok) => ok && setCopied(true));
          }}
          type="button"
        >
          <Icon name={copied ? "check" : "link"} />
          {copied ? "Copied" : "Copy link"}
        </button>
        {onDone ? (
          <button className="btn btn--primary btn--small" onClick={onDone} type="button">
            Done
          </button>
        ) : null}
      </div>
    </div>
  );
}

function ShareOption({
  checked,
  detail,
  disabled,
  icon,
  label,
  onSelect,
}: {
  readonly checked: boolean;
  readonly detail: string;
  readonly disabled: boolean;
  readonly icon: "lock" | "globe";
  readonly label: string;
  readonly onSelect: () => void;
}) {
  return (
    <button
      aria-checked={checked}
      // Not `disabled`: a disabled row cannot take focus, and its reason is what it has to say.
      aria-disabled={disabled}
      className={
        icon === "globe"
          ? "picker__row app-share__option app-share__option--link"
          : "picker__row app-share__option"
      }
      onClick={() => {
        if (!disabled) onSelect();
      }}
      role="radio"
      type="button"
    >
      <span className="picker__glyph">
        <Icon name={icon} />
      </span>
      <span className="picker__label-stack">
        <span className="picker__label">{label}</span>
        <span className="picker__detail">{detail}</span>
      </span>
      <span className="picker__check">{checked ? <Icon name="check" /> : null}</span>
    </button>
  );
}

/** One quiet line under the choice: only what the person may need to know or do. */
function ShareStatus({
  busy,
  choosing,
  error,
  hostClient,
  plugin,
  retry,
  view,
}: {
  readonly busy: boolean;
  readonly choosing: boolean | null;
  readonly error: string | null;
  readonly hostClient: HostClient;
  readonly plugin: InstalledPluginView;
  readonly retry: (version: number) => void;
  readonly view: AppShareView;
}) {
  const startTask = useStartTaskFor(hostClient, plugin.plugin.id, view.failure?.version);
  if (error)
    return (
      <p className="app-share__status app-share__status--bad" role="alert">
        {error}
      </p>
    );
  const status = choosing === true ? "starting" : choosing === false ? "private" : view.status;
  if (status === "private") return null;
  if (status === "pending")
    return (
      <p className="app-share__status" role="status">
        The link shows a different version
      </p>
    );
  if (status === "live")
    return (
      <p className="app-share__status" role="status">
        <span className="status-dot status-dot--ok" />
        Live
      </p>
    );
  if (status === "failed" && view.failure) {
    const { failure } = view;
    return (
      <p className="app-share__status app-share__status--bad" role="status">
        <Icon name="alert-circle" />
        <span className="app-share__words">
          {plugin.hosted?.live ? `Version ${failure.version} didn't publish` : "Didn't publish"}
        </span>
        {view.refused ? null : (
          <button
            className="app-share__action"
            disabled={busy}
            onClick={() => retry(failure.version)}
            type="button"
          >
            Try again
          </button>
        )}
        <button
          className="app-share__action"
          onClick={() => startTask(fixDraft(plugin.plugin.name, failure))}
          type="button"
        >
          Fix
        </button>
      </p>
    );
  }
  return (
    <p className="app-share__status" role="status">
      <span className="spinner spinner--tiny" />
      {status === "updating" ? "Updating to the latest version…" : "Getting your link ready…"}
    </p>
  );
}

function blockerWords(blocker: AppHostedBlocker): string {
  return blocker === "signed-out" ? "Sign in to share" : "Not available right now";
}

/** What the person sends an agent when a version didn't publish. */
function fixDraft(name: string, failure: NonNullable<AppShareView["failure"]>): string {
  return [
    `Version ${failure.version} of my app "${name}" didn't publish to its share link. Fix the app and publish a new version.`,
    "",
    "```",
    failure.message,
    "```",
  ].join("\n");
}
