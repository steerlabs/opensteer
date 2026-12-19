import { useId, useState, type ReactNode } from "react";
import { Link, useInRouterContext } from "react-router";
import {
  accessRead,
  previewAccessChange,
  saveAccess,
  accessCopy as words,
  type AccessChange,
  type AccessDecision,
  type AccessDestination,
  type AccessView,
  type ToolScope,
  type toolPickerView,
} from "@opensteer/client/access";
import { useClientRead } from "@opensteer/client/react";
import type { HostClient } from "@opensteer/client/host";
import { deviceRoute } from "../devices/device-routes.js";
import { pluginPath } from "../plugins/plugin-paths.js";
import { act, failureWords } from "../use-action.js";
import { SettingsUnreadable, SettingsError, SettingsSelect } from "../settings/primitives.js";
import { LoadingRows } from "../loading-rows.js";
import { OptionRow } from "../option-row.js";
import { SegmentedControl } from "../segmented-control.js";
import { Icon } from "../icon.js";
import "./rules.css";

export function accessPath(to: AccessDestination) {
  switch (to.page) {
    case "device":
      return deviceRoute(to.deviceId);
    case "apps":
      return (
        deviceRoute(to.deviceId) + "/apps" + (to.focus ? "#" + encodeURIComponent(to.focus) : "")
      );
    case "files":
      return deviceRoute(to.deviceId) + "/files";
    case "plugins":
      return deviceRoute(to.deviceId) + "/plugins";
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
    case "agent":
      return (
        "/settings/external-agents/" +
        encodeURIComponent(to.connectionId) +
        (to.pluginId ? "?plugin=" + encodeURIComponent(to.pluginId) : "")
      );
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
  return useClientRead(client.accessRulesAvailable?.() ? accessRead(client) : null);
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
export function AccessEditor({
  client,
  children,
}: {
  client: HostClient;
  children: (editor: Editor) => ReactNode;
}) {
  const read = useAccessRead(client);
  const [pending, setPending] = useState<AccessView | null>(null);
  const [error, setError] = useState<string | null>(null);
  const data = read.data;
  if (!data && !read.issue) return <LoadingRows rows={4} label="Loading access settings" />;
  async function save(change: AccessChange) {
    if (!data || pending || read.issue) return false;
    setPending(previewAccessChange(data, change));
    setError(null);
    try {
      const result = await act(
        client,
        { label: "save access", done: "saved", happened: "access changed" },
        () => saveAccess(client, data, change),
      );
      setError(result.message);
      return !result.message;
    } catch (reason) {
      setError(failureWords(reason));
      read.refresh();
      return false;
    } finally {
      setPending(null);
    }
  }
  return (
    <>
      {read.issue ? (
        <SettingsUnreadable label={words.read} held={!!data} onRetry={read.refresh} />
      ) : null}
      <SettingsError message={error} />
      {data
        ? children({ view: pending ?? data, busy: !!pending || !!read.issue, error, save })
        : null}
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
      disabled={editor.busy}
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
  picker,
  busy,
  onChange,
}: {
  picker: ReturnType<typeof toolPickerView>;
  busy: boolean;
  onChange: (tools: ToolScope) => void;
}) {
  return (
    <div className="rule-stack">
      {picker.choices.length ? (
        <>
          <h3 className="settings-group__title">{picker.title}</h3>
          <SegmentedControl
            ariaLabel={picker.title}
            options={picker.choices}
            disabled={busy}
            value={picker.scope.kind}
            onChange={(value) => {
              const next = picker.choices.find((c) => c.value === value);
              if (next && value !== picker.scope.kind) onChange(next.scope);
            }}
          />
        </>
      ) : null}
      {picker.rows.map((row) => (
        <label className="rule-check" key={row.name}>
          <input
            type="checkbox"
            checked={row.checked}
            disabled={row.disabled}
            aria-disabled={busy || row.disabled}
            onChange={() => {
              if (!busy) onChange(row.toggle);
            }}
          />
          <span>{row.title || row.name}</span>
          <small>{row.detail}</small>
        </label>
      ))}
      <p className="settings-footnote">
        {picker.note} {picker.limit}
      </p>
    </div>
  );
}
