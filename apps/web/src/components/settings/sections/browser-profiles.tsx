import { NewProfileForm, useNewProfile, ProfileSelect, CopyResult } from "../../new-profile.js";
import { BrowserExitChoice } from "../browser-exit.js";
import {
  useBrowserSignInCopy,
  useNewProfileSignIns,
  useProfileCopyNotices,
  useProfileSignIns,
  useUnreadableResources,
} from "@opensteer/client/react";
import { agentUseWords } from "@opensteer/client/access";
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
import { usePopUps } from "../../pop-up.js";
import { useShell } from "../../app-shell.js";
import { DeviceLabel } from "../../computers/device-label.js";
import { useHereId } from "../../computers/here.js";
import { Popover } from "../../popover.js";
import { Icon } from "../../icon.js";
import { ProfileAvatar } from "../../workspace/identity.js";
import { InlineFailure } from "../../notice.js";

/**
 * Settings → Browser profiles. Each profile is its own browser with its own
 * sign-ins and sharing rules.
 */
const profileKinds = ["browser-profile"] as const;

export function BrowserProfilesSection() {
  const { hostClient, snapshot } = useShell();
  useProfileCopyNotices(hostClient, usePopUps());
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
  const creation = useNewProfile(hostClient, signIns, () => setCreating(false));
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
                  creatingWithSignIns={signIns.pendingTo === row.profile.id}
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
              {!creating && <InlineFailure>{creation.error}</InlineFailure>}
              {creating ? (
                <NewProfileForm
                  creation={creation}
                  homes={profileHomeChoice(snapshot, hereId)}
                  noRoom={noRoom}
                  onClose={() => {
                    creation.cancel();
                    setCreating(false);
                  }}
                />
              ) : noRoom && !creation.pending && !signIns.pending ? (
                <span className="card__row-detail" role="status">
                  {noRoom}
                </span>
              ) : (
                <button
                  className="btn btn--small browser-profile-settings__new"
                  disabled={signIns.pending || signIns.result?.update?.pending}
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
  creatingWithSignIns = false,
  engineSignIn = false,
  sharedDevice = false,
  row,
}: {
  readonly allRows: readonly BrowserProfileSettingsRow[];
  readonly creatingWithSignIns?: boolean;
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
  const signIns = useProfileSignIns(
    hostClient,
    allRows,
    row,
    menuOpen && canCopy,
    mode === "copy" && canCopy,
    copied,
  );
  const receipt = signIns.result;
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
    if (next === "copy") signIns.choose("");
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
              {profile.keptFromAgents ? (
                <span className="card__row-detail">{agentUseWords.keptFromAgents}</span>
              ) : null}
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
                disabled={creatingWithSignIns || signIns.pending || receipt?.update?.pending}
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
            {canCopy && signIns.offered ? (
              <button
                className="picker__row"
                onClick={() => choose("copy")}
                role="menuitem"
                type="button"
              >
                <span className="picker__check picker__check--icon">
                  <Icon name="copy" />
                </span>
                <span className="picker__label">Copy sign-ins here…</span>
              </button>
            ) : canCopy && signIns.notice ? (
              <span className="picker__heading" role="status">
                {signIns.notice}
              </span>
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
      {signIns.pending ? (
        <div className="browser-profile-settings__copy">
          <span role="status">{signIns.pendingWords}</span>
          {mode === "copy" && (
            <button className="btn btn--small" onClick={close} type="button">
              Close
            </button>
          )}
        </div>
      ) : receipt && (mode === "copy" || mode === "view") ? (
        <div className="browser-profile-settings__copy">
          <CopyResult result={receipt} />
          {signIns.dismissError && <InlineFailure>Couldn’t dismiss this result.</InlineFailure>}
          {signIns.details && (
            <button className="btn btn--small" type="button" onClick={signIns.details.toggle}>
              {signIns.details.label}
            </button>
          )}
          {(mode === "copy" || signIns.saved) && (
            <button
              className="btn btn--small"
              disabled={receipt.update?.pending}
              onClick={() => {
                signIns.dismiss();
                close();
              }}
              type="button"
            >
              Done
            </button>
          )}
        </div>
      ) : mode === "copy" && canCopy ? (
        <CopySignInsForm signIns={signIns} onClose={close} />
      ) : null}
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
  signIns,
  onClose,
}: {
  readonly signIns: ReturnType<typeof useProfileSignIns>;
  readonly onClose: () => void;
}) {
  const fromRef = useRef<HTMLButtonElement>(null);
  useEffect(() => fromRef.current?.focus(), []);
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
      onSubmit={(event) => {
        event.preventDefault();
        signIns.submit();
      }}
    >
      <div className="browser-profile-settings__copy-field">
        <span>Copy sign-ins from</span>
        <ProfileSelect
          ariaLabel="Copy sign-ins from"
          buttonRef={fromRef}
          disabled={!signIns.options.length}
          onChoose={signIns.choose}
          options={signIns.options}
          value={signIns.from}
        />
        <span className="browser-profile-settings__replace card__row-detail" role="status">
          {signIns.hint}
        </span>
      </div>
      <div className="settings-item__confirm-actions">
        <button className="btn btn--small" onClick={onClose} type="button">
          Cancel
        </button>
        <button className="btn btn--small btn--primary" disabled={!signIns.ready} type="submit">
          Copy
        </button>
      </div>
    </form>
  );
}
