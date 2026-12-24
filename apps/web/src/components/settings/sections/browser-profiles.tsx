import { BrowserExitChoice } from "../browser-exit.js";
import { useUnreadableResources } from "@opensteer/client/react";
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
  type ProfileHomeChoice,
} from "@opensteer/client/host";
import { act, failureWords } from "../../use-action.js";
import { SettingsUnreadable } from "../primitives.js";
import { useShell } from "../../app-shell.js";
import { DeviceLabel } from "../../computers/device-label.js";
import { useHereId } from "../../computers/here.js";
import { Popover } from "../../popover.js";
import { ProfileHomeControl } from "../../profile-home-control.js";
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
  const engineRows = engineSignInSettingsRows(snapshot, hereId);
  const deletions = browserProfileDeletionRows({
    browserProfileDeletions: snapshot.browserProfileDeletions,
    machines: snapshot.machines,
  });
  // "Add profile…" elsewhere lands here with the name field open.
  const [params] = useSearchParams();
  const [creating, setCreating] = useState(() => params.has("new"));
  return (
    <>
      <BrowserExitChoice client={hostClient} machines={snapshot.machines} />
      <section aria-labelledby="browser-profiles-title" className="settings-group">
        <h2 className="settings-group__title" id="browser-profiles-title">
          Opensteer browsers
        </h2>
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
                <p className="browser-profile-settings__empty">
                  No profiles yet. Create one, then open it to sign in to your sites.
                </p>
              </div>
            ) : (
              rows.map((row) => <BrowserProfileRow key={row.profile.id} row={row} />)
            )}
            {engineRows.map((row) => (
              <BrowserProfileRow engineSignIn key={row.profile.id} row={row} />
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
                  homes={profileHomeChoice(snapshot, hereId)}
                  noRoom={profileRoomRefusal(snapshot)}
                  onDone={() => setCreating(false)}
                />
              ) : (
                <button
                  className="btn btn--small browser-profile-settings__new"
                  onClick={() => setCreating(true)}
                  type="button"
                >
                  <Icon name="plus" />
                  New profile
                </button>
              )}
            </div>
          </div>
        )}
      </section>
    </>
  );
}

function NewProfileForm({
  homes,
  noRoom,
  onDone,
}: {
  /** Null when there is nothing to choose, and the Host keeps it where it can. */
  readonly homes: ProfileHomeChoice | null;
  /** Why none can be made, while there is room nowhere. */
  readonly noRoom: string | null;
  readonly onDone: () => void;
}) {
  const { hostClient } = useShell();
  const [name, setName] = useState("");
  const [chosenHome, setHome] = useState<string | null>(null);
  // The person's pick stands while it is still on offer; the default follows the list.
  const home = homes
    ? (homes.options.find(({ id }) => id === chosenHome)?.id ?? homes.initial)
    : null;
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  useEffect(() => inputRef.current?.focus(), []);
  const create = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const trimmed = name.trim();
    if (!trimmed || pending || noRoom) return;
    setPending(true);
    setError(null);
    void act(
      hostClient,
      { label: "create this profile", done: "created", happened: "this profile was created" },
      () =>
        hostClient.dispatch({
          idempotencyKey: mutationIdempotencyKey("browser-profile"),
          input: { name: trimmed, ...(home ? { homeRunnerId: home } : {}) },
          type: "browser.profile.create",
        }),
    )
      .then(onDone)
      .catch((reason: unknown) => {
        setError(failureWords(reason));
        setPending(false);
      });
  };
  return (
    <>
      <form className="settings-item__rename" onSubmit={create}>
        <span className="text-input profile-name-field">
          <input
            aria-label="New profile name"
            disabled={pending}
            maxLength={120}
            onChange={(event) => setName(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === "Escape") {
                event.preventDefault();
                onDone();
              }
            }}
            placeholder="Work, Personal, Shopping…"
            ref={inputRef}
            value={name}
          />
          {homes && home ? (
            <ProfileHomeControl
              disabled={pending}
              home={home}
              homes={homes}
              onChoose={(id) => {
                setHome(id);
                inputRef.current?.focus();
              }}
            />
          ) : null}
        </span>
        <button className="btn btn--small" onClick={onDone} type="button">
          Cancel
        </button>
        <button
          className="btn btn--small btn--primary"
          disabled={pending || !name.trim() || !!noRoom}
          type="submit"
        >
          {pending ? "Creating…" : "Create profile"}
        </button>
      </form>
      {noRoom ? (
        <p className="card__row-detail" role="status">
          {noRoom}
        </p>
      ) : null}
      {error ? <InlineFailure>{error}</InlineFailure> : null}
    </>
  );
}

/* ---- One profile ---- */

function BrowserProfileRow({
  engineSignIn = false,
  row,
}: {
  /** What a device keeps from signing its AI engines in: erased here, never browsed with or named. */
  readonly engineSignIn?: boolean;
  readonly row: BrowserProfileSettingsRow;
}) {
  const { hostClient, snapshot } = useShell();
  const { profile } = row;
  const title = engineSignIn ? "AI engine sign-in" : profile.name;
  const subject = engineSignIn && row.device ? `${title} on ${row.device.name}` : title;
  const removal = engineSignIn ? "Erase sign-in" : "Delete profile";
  // An older Host can list, create and share profiles but not rename or delete them.
  const manageable = snapshot.browserProfileManageAvailable === true;
  const [mode, setMode] = useState<"view" | "rename" | "delete">("view");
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
          {engineSignIn ? <Icon name="key" /> : <ProfileAvatar identity={row.identity} size={26} />}
        </span>
        {mode === "rename" ? (
          <form className="settings-item__rename" onSubmit={rename}>
            <input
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
              <span className="card__row-title">{title}</span>
              {row.missing ? <span className="card__row-detail">{row.missing}</span> : null}
            </span>
            {row.device ? (
              <DeviceLabel className="browser-profile-settings__device" device={row.device} />
            ) : row.unopened ? (
              <span className="browser-profile-settings__device">Not opened yet</span>
            ) : null}
            {manageable ? (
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
            ) : null}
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
          </div>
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
              <span className="picker__label">Delete profile</span>
            </button>
          </div>
        </Popover>
      ) : null}
      {mode === "delete" ? (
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
