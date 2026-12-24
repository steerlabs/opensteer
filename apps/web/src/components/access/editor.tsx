import { useId, useRef, useState, type ReactNode } from "react";
import { Link, useInRouterContext } from "react-router";
import {
  accessRead,
  picksNothing,
  previewAccessChange,
  saveAccess,
  accessCopy as words,
  type AccessChange,
  type AccessDecision,
  type AccessDestination,
  type AccessView,
  type ToolScope,
  type ToolPickerView,
} from "@opensteer/client/access";
import { useClientRead } from "@opensteer/client/react";
import type { HostClient } from "@opensteer/client/host";
import { deviceRoute } from "../devices/device-routes.js";
import { pluginPath, pluginsPath } from "../plugins/plugin-paths.js";
import { act, failureWords } from "../use-action.js";
import { SettingsUnreadable, SettingsError, SettingsSelect } from "../settings/primitives.js";
import { LoadingRows } from "../loading-rows.js";
import { OptionRow } from "../option-row.js";
import { restoreFocus } from "../restore-focus.js";
import { SegmentedControl } from "../segmented-control.js";
import { Icon } from "../icon.js";
import "./rules.css";

export function accessPath(to: AccessDestination) {
  switch (to.page) {
    case "device":
      return deviceRoute(to.deviceId) + (to.focus ? "#" + to.focus : "");
    case "apps":
      return (
        deviceRoute(to.deviceId) + "/apps" + (to.focus ? "#" + encodeURIComponent(to.focus) : "")
      );
    case "files":
      return deviceRoute(to.deviceId) + "/files";
    case "plugins":
      return pluginsPath + "?device=" + encodeURIComponent(to.deviceId);
    case "plugin":
      return (
        pluginPath(to.pluginId) +
        (to.source.kind === "device"
          ? "?device=" + encodeURIComponent(to.source.deviceId)
          : to.source.kind === "account"
            ? "?account=" + encodeURIComponent(to.source.accountId)
            : "")
      );
    case "agents":
      return "/settings/external-agents";
  }
}
export function RuleLink({ to, children }: { to: AccessDestination; children: ReactNode }) {
  const router = useInRouterContext();
  return router ? (
    <Link className="settings-link" to={accessPath(to)}>
      {children}
    </Link>
  ) : (
    <a className="settings-link" href={accessPath(to)} target="_blank" rel="noreferrer">
      {children}
    </a>
  );
}

export function useAccessRead(client: HostClient) {
  return useClientRead(accessRead(client));
}
/**
 * What to show in place of anything the access read decides, once refreshing it has failed and
 * until a refresh succeeds: what it last read may no longer hold. Null while it can be trusted.
 */
export function useAccessUnread(read: ReturnType<typeof useAccessRead>): ReactNode {
  const [failed, setFailed] = useState(false);
  const unread = !!read.issue || (failed && read.status === "ready" && read.stale);
  if (unread !== failed) setFailed(unread);
  if (!unread) return null;
  return read.issue ? (
    <SettingsUnreadable label={words.read} onRetry={read.refresh} />
  ) : (
    <LoadingRows label="Loading access settings" rows={2} />
  );
}
export interface Editor {
  view: AccessView;
  busy: boolean;
  error: string | null;
  save: (change: AccessChange) => Promise<boolean>;
}
/** Saves one change at a time against `view`, showing it at once and again as the Home holds it. */
export function useAccessSave(
  client: HostClient,
  view: AccessView | null,
  blocked: boolean,
  refresh: () => void,
): Editor | null {
  const [pending, setPending] = useState<AccessView | null>(null);
  const [error, setError] = useState<string | null>(null);
  if (!view) return null;
  async function save(change: AccessChange) {
    if (!view || pending || blocked) return false;
    setPending(previewAccessChange(view, change));
    setError(null);
    try {
      const result = await act(
        client,
        { label: "save access", done: "saved", happened: "access changed" },
        () => saveAccess(client, view, change),
      );
      setError(result.message);
      return !result.message;
    } catch (reason) {
      setError(failureWords(reason));
      return false;
    } finally {
      refresh();
      setPending(null);
    }
  }
  return { view: pending ?? view, busy: !!pending || blocked, error, save };
}

export function AccessEditor({
  client,
  children,
}: {
  client: HostClient;
  children: (editor: Editor) => ReactNode;
}) {
  const read = useAccessRead(client);
  const editor = useAccessSave(client, read.data ?? null, !!read.issue, read.refresh);
  if (!editor && !read.issue) return <LoadingRows rows={4} label="Loading access settings" />;
  return (
    <>
      {read.issue ? (
        <SettingsUnreadable label={words.read} held={!!editor} onRetry={read.refresh} />
      ) : null}
      <SettingsError message={editor?.error ?? null} />
      {editor ? children(editor) : null}
    </>
  );
}

export function Choices<T extends { value: string; label: string; note: string }>({
  title,
  choices,
  value,
  onPick,
  busy = false,
}: {
  title: string;
  choices: readonly T[];
  value: string;
  onPick: (choice: T) => void;
  busy?: boolean;
}) {
  const name = useId();
  return (
    <fieldset className="settings-group rule-choices" aria-busy={busy}>
      <legend className="settings-group__title">{title}</legend>
      <div className="card">
        {choices.map((c) => (
          <OptionRow
            key={c.value}
            as="radio"
            name={name}
            value={c.value}
            title={c.label}
            detail={c.note}
            checked={value === c.value}
            onSelect={() => {
              if (!busy) onPick(c);
            }}
          />
        ))}
      </div>
    </fieldset>
  );
}

/** What holds for one app or plugin, chosen in its row. */
export function Decision({
  title,
  value,
  editor,
  change,
}: {
  title: string;
  value: AccessDecision;
  editor: Editor;
  change: (value: AccessDecision) => AccessChange;
}) {
  return (
    <SettingsSelect
      label={title}
      options={words.decisions}
      value={value}
      quiet={value === "allow"}
      busy={editor.busy}
      onChange={(next) => void editor.save(change(next as AccessDecision))}
    />
  );
}

export function RuleRow({
  id,
  title,
  detail,
  summary,
  mark,
  open,
  onClick,
  to,
  children,
}: {
  id?: string;
  title: string;
  detail?: ReactNode;
  summary?: ReactNode;
  mark?: ReactNode;
  open?: boolean;
  onClick?: () => void;
  to?: string;
  children?: ReactNode;
}) {
  const lines = (
    <>
      <span className="card__row-title">{title}</span>
      {detail ? <span className="card__row-detail">{detail}</span> : null}
    </>
  );
  const content = (
    <>
      {mark}
      <span className="card__row-body">{lines}</span>
      {summary && !children ? <span className="rule-summary">{summary}</span> : null}
      {children}
      {onClick || to ? <Icon name={open ? "chevron-down" : "chevron-right"} /> : null}
    </>
  );
  const className = "card__row rule-row";
  // A control can't stand inside a link: the link is the lines, and covers the rest of the row.
  if (to && children)
    return (
      <div className={className} id={id}>
        {mark}
        <Link className="card__row-body rule-row__open" to={to}>
          {lines}
        </Link>
        {children}
        <Icon name="chevron-right" />
      </div>
    );
  return to ? (
    <Link className={className} to={to}>
      {content}
    </Link>
  ) : onClick ? (
    <button className={className} type="button" aria-expanded={open} onClick={onClick}>
      {content}
    </button>
  ) : (
    <div className={className} id={id}>
      {content}
    </div>
  );
}

export function ToolPicker({
  picker: saved,
  busy,
  onChange: save,
}: {
  picker: ToolPickerView;
  busy: boolean;
  onChange: (tools: ToolScope) => void;
}) {
  // No tools at all is not a rule to save: it stays here until one is picked.
  const [cleared, setCleared] = useState(false);
  const list = useRef<HTMLDivElement>(null);
  const picker = cleared && saved.cleared ? saved.cleared() : saved;
  const onChange = (tools: ToolScope) => {
    const nothing = saved.cleared !== null && picksNothing(tools);
    setCleared(nothing);
    if (!nothing) save(tools);
  };
  return (
    <div className="rule-stack" ref={list} tabIndex={-1}>
      {picker.choices.length || picker.rows.length ? (
        <div className="rule-heading">
          <h3 className="settings-group__title">{picker.title}</h3>
          {picker.every ? (
            <button
              aria-disabled={busy}
              className="settings-link"
              onClick={() => {
                if (!busy) onChange(picker.every!.scope);
              }}
              type="button"
            >
              {picker.every.label}
            </button>
          ) : null}
        </div>
      ) : null}
      {picker.choices.length ? (
        <SegmentedControl
          ariaLabel={picker.title}
          options={picker.choices}
          disabled={busy}
          value={picker.scope?.kind ?? null}
          onChange={(value) => {
            const next = picker.choices.find((c) => c.value === value);
            if (next && value !== picker.scope?.kind) onChange(next.scope);
          }}
        />
      ) : null}
      {picker.rows.map((row) => (
        <label className="rule-check" key={row.name}>
          <input
            type="checkbox"
            checked={row.checked}
            disabled={row.disabled}
            aria-disabled={busy || row.disabled}
            onChange={(event) => {
              if (busy) return;
              // A tool that isn't allowed leaves the list with its tick.
              restoreFocus(event.currentTarget, () => list.current);
              onChange(row.toggle);
            }}
          />
          <span>{row.title || row.name}</span>
          <small>{row.detail}</small>
        </label>
      ))}
      <p
        className="settings-footnote"
        role={picker.scope && picksNothing(picker.scope) ? "status" : undefined}
      >
        {picker.note} {picker.limit}
      </p>
    </div>
  );
}
