import { NewProfileForm, ProfileSelect, CopyResult } from "../../new-profile.js";
import { BrowserExitChoice } from "../browser-exit.js";
import {
  useBrowserSignInCopy,
  useNewProfileSignIns,
  useSignInSources,
  useUnreadableResources,
} from "@opensteer/client/react";
import { useEffect, useRef, useState, type FormEvent } from "react";
import { useSearchParams } from "react-router";
import {
  profileHomeChoice,
  profileRoomRefusal,
  browserProfileDeleteConsequence,
  browserProfileDeletionRows,
  browserProfileSettingsRows,
  engineSignInSettingsRows,
  mutationIdempotencyKey,
  type BrowserProfileSettingsRow,
  browserProfileAccount,
  commonProfileDevice,
  browserProfileMark,
} from "@opensteer/client/host";
import { act, failureWords } from "../../use-action.js";
import { SettingsUnreadable } from "../primitives.js";
import { useShell } from "../../app-shell.js";
import { DeviceLabel } from "../../computers/device-label.js";
import { useHereId } from "../../computers/here.js";
import { Popover } from "../../popover.js";
import { Icon } from "../../icon.js";
import { ProfileAvatar } from "../../workspace/identity.js";
import { InlineFailure } from "../../notice.js";

/**
 * Settings → Browser profiles. Each profile is its own browser with its own
 * sign-ins; your agent may browse as any of them.
 */
const profileKinds = ["browser-profile"] as const;

export function BrowserProfilesSection() {
  const { hostClient, snapshot } = useShell();
  // A profile list that could not be read says so, rather than showing none or an old list.
  const profilesRead = useUnreadableResources(hostClient, profileKinds);
  const hereId = useHereId();
  const rows = browserProfileSettingsRows(snapshot, hereId);
  const copyRows = rows.filter((row) => !row.missing);
  const engineRows = engineSignInSettingsRows(snapshot, hereId);
  const deletions = browserProfileDeletionRows({
    browserProfileDeletions: snapshot.browserProfileDeletions,
    machines: snapshot.machines,
  });
  const account = browserProfileAccount(snapshot);
  const common = engineRows.length ? null : commonProfileDevice(rows);
  const noRoom = profileRoomRefusal(snapshot);
  const [params] = useSearchParams();
  const [creating, setCreating] = useState(() => params.has("new"));
  const signIns = useNewProfileSignIns(
    hostClient,
    copyRows,
    creating && snapshot.browserSignInCopyAvailable === true,
  );
  return (
    <>
      <BrowserExitChoice client={hostClient} machines={snapshot.machines} />
      <section aria-labelledby="browser-profiles-title" className="settings-group">
        <h2 className="settings-group__title" id="browser-profiles-title">
          {common?.name ?? "Opensteer browsers"}
        </h2>
        {account && <div className="card__row-detail browser-profile-account">{account}</div>}
        {/* With profiles held they stay, with their controls, under the error. */}
        {profilesRead.unreadable && profilesRead.held ? (
          <SettingsUnreadable held label="your browser profiles" onRetry={profilesRead.retry} />
        ) : null}
        {profilesRead.unreadable && !profilesRead.held ? (
          <SettingsUnreadable label="your browser profiles" onRetry={profilesRead.retry} />
        ) : (
          <div className="card">
            {rows.length === 0 && deletions.length === 0 ? (
              <div className="card__form">
                <p className="browser-profile-settings__empty">No profiles yet.</p>
              </div>
            ) : (
              rows.map((row) => (
                <BrowserProfileRow
                  allRows={copyRows}
                  sharedDevice={!!common}
                  key={row.profile.id}
                  row={row}
                  copied={signIns.result?.to === row.profile.id ? signIns.result : null}
                />
              ))
            )}
            {engineRows.map((row) => (
              <BrowserProfileRow allRows={copyRows} engineSignIn key={row.profile.id} row={row} />
            ))}
            {deletions.map((deletion) => (
              <div className="settings-item" key={deletion.profileId}>
                <div className="card__row">
                  <span className="card__row-body">
                    <span className="card__row-title">Deleted profile</span>
                    <span className="card__row-detail" role="status">
                      {deletion.status}
                    </span>
                  </span>
                </div>
              </div>
            ))}
            <div className="card__form">
              {creating ? (
                <NewProfileForm
                  hostClient={hostClient}
                  homes={profileHomeChoice(snapshot, hereId)}
                  noRoom={noRoom}
                  signIns={signIns}
                  onDone={() => {
                    signIns.choose("");
                    setCreating(false);
                  }}
                />
              ) : noRoom && !signIns.pending ? (
                <span className="card__row-detail" role="status">
                  {noRoom}
                </span>
              ) : (
                <button
                  className="btn btn--small browser-profile-settings__new"
                  disabled={signIns.pending}
                  onClick={() => setCreating(true)}
                  type="button"
                >
                  <Icon name="plus" />
                  {signIns.pending ? "Copying sign-ins…" : "New profile"}
                </button>
              )}
            </div>
          </div>
        )}
      </section>
    </>
  );
}

/* ---- One profile ---- */

function BrowserProfileRow({
  allRows,
  copied,
  engineSignIn = false,
  sharedDevice = false,
  row,
}: {
  readonly allRows: readonly BrowserProfileSettingsRow[];
  readonly copied?: ReturnType<typeof useBrowserSignInCopy>["result"];
  /** What a device keeps from signing its AI engines in: erased here, never browsed with or named. */
  readonly engineSignIn?: boolean;
  readonly sharedDevice?: boolean;
  readonly row: BrowserProfileSettingsRow;
}) {
  const { hostClient, snapshot } = useShell();
  const { profile } = row;
  const title = engineSignIn ? "AI engine sign-in" : profile.name;
  const subject = engineSignIn && row.device ? `${title} on ${row.device.name}` : title;
  const removal = engineSignIn ? "Erase sign-in" : "Delete";
  const canCopy = !engineSignIn && !row.missing && snapshot.browserSignInCopyAvailable === true;
  const [mode, setMode] = useState<"view" | "rename" | "delete" | "copy">("view");
  const [menuOpen, setMenuOpen] = useState(false);
  const [draft, setDraft] = useState(profile.name);
  const [pending, setPending] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const menuRef = useRef<HTMLButtonElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const confirmRef = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    if (mode === "rename") inputRef.current?.select();
    if (mode === "delete") confirmRef.current?.focus();
  }, [mode]);

  const close = () => {
    setMode("view");
    setError(null);
    window.requestAnimationFrame(() => menuRef.current?.focus());
  };
  const run = (key: string, action: () => Promise<unknown>, then?: () => void) => {
    setPending(key);
    setError(null);
    void act(
      hostClient,
      { label: "change this profile", done: "changed", happened: "this profile changed" },
      action,
    )
      .then(then)
      .catch((reason: unknown) => setError(failureWords(reason)))
      .finally(() => setPending(null));
  };
  const choose = (next: typeof mode) => {
    setMenuOpen(false);
    setError(null);
    setDraft(profile.name);
    setMode(next);
  };

  const rename = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const name = draft.trim();
    if (!name || pending) return;
    if (name === profile.name) {
      close();
      return;
    }
    run(
      "rename",
      () =>
        hostClient.dispatch({
          idempotencyKey: mutationIdempotencyKey(`browser-profile-rename:${profile.id}`),
          name,
          profileId: profile.id,
          type: "browser.profile.rename",
        }),
      close,
    );
  };

  const remove = () =>
    run("delete", async () => {
      await hostClient.dispatch({
        idempotencyKey: mutationIdempotencyKey(`browser-profile-delete:${profile.id}`),
        profileId: profile.id,
        type: "browser.profile.delete",
      });
      // New tabs and links here stop asking for a profile that is gone.
      hostClient.browserPreferences.forgetBrowser(profile.id);
    });

  return (
    <div className="settings-item">
      <div className="card__row">
        <span className="card__row-glyph browser-profile-settings__avatar">
          {engineSignIn ? (
            <Icon name="key" />
          ) : (
            <ProfileAvatar
              identity={
                mode === "rename"
                  ? browserProfileMark(profile.id, draft, profile.colour)
                  : row.identity
              }
              size={26}
            />
          )}
        </span>
        {mode === "rename" ? (
          <form className="settings-item__rename" onSubmit={rename}>
            <input
              dir="auto"
              aria-label={`New name for ${profile.name}`}
              className="text-input"
              disabled={pending !== null}
              maxLength={120}
              onChange={(event) => setDraft(event.target.value)}
              onKeyDown={(event) => {
                if (event.key === "Escape") {
                  event.preventDefault();
                  close();
                }
              }}
              ref={inputRef}
              value={draft}
            />
            <button className="btn btn--small" onClick={close} type="button">
              Cancel
            </button>
            <button
              className="btn btn--small btn--primary"
              disabled={pending !== null || !draft.trim()}
              type="submit"
            >
              {pending === "rename" ? "Saving…" : "Save"}
            </button>
          </form>
        ) : (
          <>
            <span className="card__row-body">
              <span className="card__row-title" dir="auto">
                {title}
              </span>
              {row.missing ? <span className="card__row-detail">{row.missing}</span> : null}
            </span>
            {row.device && !sharedDevice ? (
              <DeviceLabel className="browser-profile-settings__device" device={row.device} />
            ) : row.unopened ? (
              <span className="browser-profile-settings__device">Not opened yet</span>
            ) : null}
            <span className="card__row-actions">
              <button
                {...(engineSignIn
                  ? { "aria-label": `Erase ${subject}`, title: "Erase" }
                  : {
                      "aria-expanded": menuOpen,
                      "aria-haspopup": "menu" as const,
                      "aria-label": `Manage ${profile.name}`,
                      title: "Manage",
                    })}
                className="icon-btn icon-btn--small"
                onClick={() => (engineSignIn ? choose("delete") : setMenuOpen((open) => !open))}
                ref={menuRef}
                type="button"
              >
                <Icon name={engineSignIn ? "trash" : "more"} />
              </button>
            </span>
          </>
        )}
      </div>
      {menuOpen && menuRef.current ? (
        <Popover
          anchor={menuRef.current}
          label={`Manage ${profile.name}`}
          onClose={() => setMenuOpen(false)}
          returnFocusTo={menuRef.current}
        >
          <div className="picker__section">
            <button
              className="picker__row"
              onClick={() => choose("rename")}
              role="menuitem"
              type="button"
            >
              <span className="picker__check picker__check--icon">
                <Icon name="pencil" />
              </span>
              <span className="picker__label">Rename</span>
            </button>
            {canCopy ? (
              <button
                className="picker__row"
                onClick={() => choose("copy")}
                role="menuitem"
                type="button"
              >
                <span className="picker__check picker__check--icon">
                  <Icon name="copy" />
                </span>
                <span className="picker__label">Copy sign-ins…</span>
              </button>
            ) : null}
          </div>
          {!row.main && (
            <div className="picker__section">
              <button
                className="picker__row picker__row--danger"
                onClick={() => choose("delete")}
                role="menuitem"
                type="button"
              >
                <span className="picker__check picker__check--icon">
                  <Icon name="trash" />
                </span>
                <span className="picker__label">Delete…</span>
              </button>
            </div>
          )}
        </Popover>
      ) : null}
      {copied && mode === "view" ? (
        <div className="browser-profile-settings__copy">
          <CopyResult result={copied} />
          {copied.retry && canCopy ? (
            <button className="btn btn--small" type="button" onClick={copied.retry}>
              Retry copy
            </button>
          ) : null}
        </div>
      ) : null}
      {mode === "copy" && canCopy ? <CopySignInsForm allRows={allRows} onClose={close} /> : null}
      {mode === "delete" && !row.main ? (
        <div
          aria-label={engineSignIn ? `Erase ${subject}` : `Delete ${profile.name}`}
          className="settings-item__confirm"
          role="group"
        >
          <p>{browserProfileDeleteConsequence(row)}</p>
          <div className="settings-item__confirm-actions">
            <button className="btn btn--small" onClick={close} type="button">
              Cancel
            </button>
            <button
              className="btn btn--small btn--danger"
              disabled={pending !== null}
              onClick={remove}
              ref={confirmRef}
              type="button"
            >
              {pending === "delete" ? (engineSignIn ? "Erasing…" : "Deleting…") : removal}
            </button>
          </div>
        </div>
      ) : null}
      {error ? <InlineFailure>{error}</InlineFailure> : null}
    </div>
  );
}

function CopySignInsForm({
  allRows,
  onClose,
}: {
  readonly allRows: readonly BrowserProfileSettingsRow[];
  readonly onClose: () => void;
}) {
  const { hostClient } = useShell();
  const { available, profiles, options } = useSignInSources(hostClient, allRows, true);
  const { copy, clear, pending, result } = useBrowserSignInCopy(hostClient);
  // The list cannot tell us which profile is signed in. Never guess either end.
  const [from, setFrom] = useState("");
  const [to, setTo] = useState("");
  const fromRef = useRef<HTMLButtonElement>(null);
  useEffect(() => fromRef.current?.focus(), []);

  const target = allRows.find((entry) => entry.profile.id === to)?.profile;
  const canSubmit = !pending && !!target && from !== to && available.some(({ id }) => id === from);
  const submit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (canSubmit && target) void copy(from, target);
  };

  if (available.length < 2 && !from && !to) {
    return (
      <div aria-label="Copy sign-ins" className="browser-profile-settings__copy" role="group">
        <p className="card__row-detail">
          Connect Chrome or create another browser profile to copy sign-ins.
        </p>
        <div className="settings-item__confirm-actions">
          <button className="btn btn--small" onClick={onClose} type="button">
            Close
          </button>
        </div>
      </div>
    );
  }

  return (
    <form
      aria-label="Copy sign-ins"
      className="browser-profile-settings__copy"
      onKeyDown={(event) => {
        if (event.key === "Escape") {
          event.preventDefault();
          onClose();
        }
      }}
      onSubmit={submit}
    >
      <div className="browser-profile-settings__copy-fields">
        <div className="browser-profile-settings__copy-field">
          <span>From</span>
          <ProfileSelect
            ariaLabel="Copy sign-ins from"
            buttonRef={fromRef}
            disabled={pending}
            onChoose={(nextFrom) => {
              setFrom(nextFrom);
              if (nextFrom === to) setTo("");
              clear();
            }}
            options={options}
            value={from}
          />
        </div>
        <div className="browser-profile-settings__copy-field">
          <span>To</span>
          <ProfileSelect
            ariaLabel="Copy sign-ins to"
            disabled={pending}
            onChoose={(nextTo) => {
              setTo(nextTo);
              clear();
            }}
            options={profiles.map((option) => ({ ...option, disabled: option.id === from }))}
            value={to}
          />
        </div>
      </div>
      {target ? (
        <span className="browser-profile-settings__replace card__row-detail" role="status">
          This replaces sign-ins in {target.name} for the sites you copy.
        </span>
      ) : null}
      <div className="settings-item__confirm-actions">
        <button className="btn btn--small" onClick={onClose} type="button">
          {result?.outcome ? "Done" : pending ? "Close" : "Cancel"}
        </button>
        <button className="btn btn--small btn--primary" disabled={!canSubmit} type="submit">
          {pending ? "Copying…" : "Copy"}
        </button>
      </div>
      {result ? <CopyResult result={result} /> : null}
    </form>
  );
}
