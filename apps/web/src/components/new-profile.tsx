import { useEffect, useRef, useState, type FormEvent } from "react";
import {
  browserProfileMark,
  type HostClient,
  type PlaceBrowserIdentity,
  type ProfileHomeChoice,
} from "@opensteer/client/host";
import {
  useBrowserUpdateConfirmation,
  type useBrowserSignInCopy,
  type useNewProfileSignIns,
} from "@opensteer/client/react";
import { act, failureWords } from "./use-action.js";
import { Icon } from "./icon.js";
import { InlineFailure } from "./notice.js";
import { Popover } from "./popover.js";
import { ProfileAvatar } from "./workspace/identity.js";

export function NewProfileForm({
  hostClient,
  draft,
  homes,
  signIns,
  noRoom,
  onDone,
}: {
  readonly hostClient: HostClient;
  readonly draft?: React.RefObject<string>;
  /** Null when the Home provides no eligible destination. */
  readonly homes: ProfileHomeChoice | null;
  readonly signIns: ReturnType<typeof useNewProfileSignIns>;
  /** Why none can be made, while there is room nowhere. */
  readonly noRoom: string | null;
  readonly onDone: (id?: string) => void;
}) {
  const [name, setName] = useState(draft?.current ?? "");
  const [chosenHome, setHome] = useState<string | null>(null);
  // The person's pick stands while it is still on offer; the default follows the list.
  const home = homes
    ? (homes.options.find(({ id }) => id === chosenHome)?.id ?? homes.initial)
    : null;
  const source = signIns.forHome(home);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  useEffect(() => inputRef.current?.focus(), []);
  const create = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const trimmed = name.trim();
    if (!trimmed || pending || noRoom || source.unavailable) return;
    setPending(true);
    setError(null);
    void act(
      hostClient,
      { label: "create this profile", done: "created", happened: "this profile was created" },
      (signal) => signIns.create(trimmed, home, signal),
    )
      .then((id) => {
        if (inputRef.current && id) onDone(id);
      })
      .catch((reason: unknown) => {
        setError(failureWords(reason));
        setPending(false);
      });
  };
  return (
    <form className="settings-item__rename browser-profile-settings__create" onSubmit={create}>
      <div className="browser-profile-settings__name">
        <ProfileAvatar identity={browserProfileMark(null, name)} size={26} />
        <input
          dir="auto"
          className="text-input"
          aria-label="New profile name"
          disabled={pending}
          maxLength={120}
          onChange={(event) => {
            setName(event.target.value);
            if (draft) draft.current = event.target.value;
            setError(null);
          }}
          onKeyDown={(event) => {
            if (event.key === "Escape") {
              event.preventDefault();
              onDone();
            }
          }}
          placeholder="Name"
          ref={inputRef}
          value={name}
        />
      </div>
      {error ? (
        <InlineFailure>{error}</InlineFailure>
      ) : (
        <span className="card__row-detail">{noRoom ?? "Has its own tabs and sign-ins."}</span>
      )}
      {homes?.options.length === 1 ? (
        <span className="card__row-detail">
          Create on <bdi>{homes.options[0]!.name}</bdi>
        </span>
      ) : homes && home ? (
        <div className="browser-profile-settings__copy-field">
          <span>Create on</span>
          <ProfileSelect
            ariaLabel="Create on"
            disabled={pending}
            onChoose={(id) => {
              setHome(id);
              signIns.choose(signIns.from, id);
            }}
            options={homes.options.map(({ id, name }) => ({ id, label: name }))}
            value={home}
          />
        </div>
      ) : null}
      {signIns.choices.length > 1 || source.unavailable ? (
        <div className="browser-profile-settings__copy-field">
          <span>With sign-ins from</span>
          <ProfileSelect
            ariaLabel="With sign-ins from"
            disabled={pending}
            onChoose={source.onChoose}
            options={signIns.choices}
            value={signIns.from}
          />
          {source.hint ? <span role="status">{source.hint}</span> : null}
        </div>
      ) : null}
      <div className="settings-item__confirm-actions">
        <button
          className="btn btn--small"
          disabled={pending}
          onClick={() => onDone()}
          type="button"
        >
          Cancel
        </button>
        <button
          className="btn btn--small btn--primary"
          disabled={pending || !name.trim() || !!noRoom || source.unavailable}
          type="submit"
        >
          {pending ? "Creating…" : "Create"}
        </button>
      </div>
    </form>
  );
}

interface ProfileOption {
  readonly chrome?: boolean;
  readonly identity?: PlaceBrowserIdentity;
  readonly disabled?: boolean;
  readonly id: string;
  readonly label: string;
}

export function ProfileSelect({
  ariaLabel,
  buttonRef,
  disabled,
  onChoose,
  options,
  value,
}: {
  readonly ariaLabel: string;
  readonly buttonRef?: React.RefObject<HTMLButtonElement | null>;
  readonly disabled: boolean;
  readonly onChoose: (id: string) => void;
  readonly options: readonly ProfileOption[];
  readonly value: string;
}) {
  const [open, setOpen] = useState(false);
  const localRef = useRef<HTMLButtonElement>(null);
  const anchorRef = buttonRef ?? localRef;
  const selected = options.find((option) => option.id === value);
  return (
    <>
      <button
        aria-expanded={open}
        aria-haspopup="menu"
        aria-label={ariaLabel}
        className={`btn btn--small browser-profile-settings__copy-select${open ? " is-open" : ""}`}
        disabled={disabled}
        onClick={() => setOpen((was) => !was)}
        ref={anchorRef}
        title={selected?.label}
        type="button"
      >
        <span className="browser-profile-settings__copy-select-value">
          {selected?.label ?? (value ? "Unavailable" : "Choose…")}
        </span>
        <Icon className="browser-profile-settings__copy-select-chevron" name="chevron-down" />
      </button>
      {open && anchorRef.current ? (
        <Popover
          anchor={anchorRef.current}
          parent={anchorRef.current.closest<HTMLElement>(".popover")}
          below
          className="popover--surface popover--copy-select"
          label={ariaLabel}
          onClose={() => setOpen(false)}
          returnFocusTo={anchorRef.current}
        >
          <div className="picker__section">
            {options.map((option) => (
              <button
                aria-checked={option.id === value}
                className="picker__row"
                disabled={option.disabled}
                key={option.id}
                onClick={() => {
                  setOpen(false);
                  onChoose(option.id);
                }}
                role="menuitemradio"
                title={option.label}
                type="button"
              >
                <span className="picker__check">
                  {option.id === value ? <Icon name="check" /> : null}
                </span>
                {option.chrome && (
                  <Icon name="globe" className="browser-profile-settings__chrome" />
                )}
                {option.identity && <ProfileAvatar identity={option.identity} size={18} />}
                <span className="picker__label" dir="auto">
                  {option.label}
                </span>
              </button>
            ))}
          </div>
        </Popover>
      ) : null}
    </>
  );
}

export function CopyResult({
  result,
}: {
  readonly result: NonNullable<ReturnType<typeof useBrowserSignInCopy>["result"]>;
}) {
  const update = useBrowserUpdateConfirmation(result);
  if (update) {
    return (
      <div className="browser-profile-settings__copy-status">
        <p role="status">{update.message}</p>
        <div className="settings-item__confirm-actions">
          {update.cancel && (
            <button className="btn btn--small" type="button" onClick={update.cancel}>
              Cancel
            </button>
          )}
          <button
            type="button"
            className="btn btn--small btn--primary"
            disabled={update.pending}
            onClick={update.press}
          >
            {update.label}
          </button>
        </div>
      </div>
    );
  }
  return result.outcome ? (
    <div className="browser-profile-settings__copy-status" role="status">
      <p>{result.outcome.summary}</p>
      {result.outcome.note ? <p className="card__row-detail">{result.outcome.note}</p> : null}
    </div>
  ) : (
    <InlineFailure>{result.error}</InlineFailure>
  );
}
