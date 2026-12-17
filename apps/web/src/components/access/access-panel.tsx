import { useId, useMemo, useRef, useState, type KeyboardEvent } from "react";
import {
  accessCopy as words,
  type AccessChange,
  type AccessDecision,
  type AccessDeviceView,
  type InstalledAppPage,
} from "@opensteer/client/access";
import type { ClientSession } from "@opensteer/client/connections";
import { createClientRead } from "@opensteer/client/reads";
import { useClientRead, useDebouncedValue } from "@opensteer/client/react";
import { desktopAppKey, type DesktopAppIdentity } from "@opensteer/core";
import type { MachineAccessShare } from "@opensteer/protocol";
import { computerUseMaxInstalledApps } from "@opensteer/protocol";
import { AppMark } from "../computer-apps/app-icons.js";
import { Icon } from "../icon.js";
import { LoadingRows } from "../loading-rows.js";
import { SettingsError, SettingsUnreadable } from "../settings/primitives.js";
import { act, failureWords, useDisposedWithView } from "../use-action.js";
import {
  appChoice,
  changedParts,
  decisionLabels,
  fileChoices,
  folderModeLabels,
  otherApps,
  presetChoices,
} from "./access-panel-model.js";

/** Where a computer's installed apps are listed from, a page at a time. */
export interface AppSource {
  readonly session: ClientSession;
  readonly read: (query: string, offset: number, signal: AbortSignal) => Promise<InstalledAppPage>;
}

/** The most a listing returns at once; the panel pages through the rest. */
const pageSize = computerUseMaxInstalledApps;

/**
 * What agents can use on one computer: a preset on the left, and on the right the apps and files
 * it stands for, each of which can be set on its own. It edits a draft: every change is handed to
 * `onChange` in the order it must be applied, and nothing is saved here.
 */
export function AccessPanel({
  apps,
  device,
  disabled = false,
  keepsPlugins = false,
  onChange,
  pickFolder,
}: {
  /** Null where the computer can't list its apps yet; Other apps still applies. */
  readonly apps: AppSource | null;
  readonly device: AccessDeviceView;
  readonly disabled?: boolean;
  /** Its plugins have choices of their own: nothing here changes them, so the panel says so. */
  readonly keepsPlugins?: boolean;
  readonly onChange: (changes: readonly AccessChange[]) => void;
  /** The system's folder picker, on the computer being set up. */
  readonly pickFolder: () => Promise<string | null>;
}) {
  const id = useId();
  const changed = changedParts(device);
  const files = fileChoices(device);
  const [tab, setTab] = useState<"apps" | "files">("apps");
  const tabs = device.apps && files;
  const shown = !device.apps ? "files" : !files ? "apps" : tab;
  const off = device.access === "none";
  return (
    <div className="access-panel">
      <fieldset className="access-presets" disabled={disabled}>
        <legend className="visually-hidden">{words.deviceHeading}</legend>
        {presetChoices(device).map((choice) => {
          const key = `${id}-${choice.value}`;
          return (
            <label
              className={choice.checked ? "access-preset access-preset--checked" : "access-preset"}
              key={choice.value}
            >
              <input
                aria-describedby={choice.recommended ? `${key}-tag ${key}-note` : `${key}-note`}
                aria-labelledby={`${key}-label`}
                checked={choice.checked}
                className="access-radio"
                name={`${id}-preset`}
                onChange={() => {
                  if (choice.change) onChange([choice.change]);
                }}
                // Custom is already chosen; pressing it again shows what was changed.
                onClick={
                  choice.value === "custom"
                    ? () => setTab(changed.apps || !changed.files ? "apps" : "files")
                    : undefined
                }
                type="radio"
                value={choice.value}
              />
              <span className="access-preset__text">
                <span className="access-preset__title">
                  <span id={`${key}-label`}>{choice.label}</span>
                  {choice.recommended ? (
                    <span className="access-preset__tag" id={`${key}-tag`}>
                      Recommended
                    </span>
                  ) : null}
                </span>
                <span className="access-preset__note" id={`${key}-note`}>
                  {choice.note}
                </span>
              </span>
            </label>
          );
        })}
      </fieldset>
      <div className="access-detail">
        {off ? (
          <section aria-label="Apps and files" className="access-box access-box--quiet">
            <p className="access-empty">
              Pick Full access or Ask first to choose{" "}
              {device.apps && files ? "apps and folders" : files ? "folders" : "apps"}.
            </p>
          </section>
        ) : !device.apps && !files ? (
          <section aria-label="Apps and files" className="access-box access-box--quiet">
            <p className="access-empty">There’s nothing else to choose on this computer.</p>
          </section>
        ) : (
          <section
            aria-label={tabs ? "Apps and files" : shown === "apps" ? "Apps" : words.filesTitle}
            className="access-box"
          >
            {tabs ? <Tabs changed={changed} id={id} onSelect={setTab} selected={shown} /> : null}
            {device.apps ? (
              <div
                aria-labelledby={tabs ? `${id}-tab-apps` : undefined}
                className="access-pane"
                hidden={shown !== "apps"}
                id={`${id}-pane-apps`}
                role={tabs ? "tabpanel" : undefined}
              >
                {apps ? (
                  <AppList device={device} disabled={disabled} onChange={onChange} source={apps} />
                ) : (
                  <p className="access-empty access-list">
                    Apps show up here once this computer is added.
                  </p>
                )}
                <OtherApps device={device} disabled={disabled} onChange={onChange} />
              </div>
            ) : null}
            {files ? (
              <div
                aria-labelledby={tabs ? `${id}-tab-files` : undefined}
                className="access-pane"
                hidden={shown !== "files"}
                id={`${id}-pane-files`}
                role={tabs ? "tabpanel" : undefined}
              >
                <FileRules
                  device={device}
                  disabled={disabled}
                  onChange={onChange}
                  pickFolder={pickFolder}
                />
              </div>
            ) : null}
          </section>
        )}
        {device.files?.alwaysOn ? (
          <p className="access-panel__note">
            Files and commands are always on here, because your tasks run here.
          </p>
        ) : null}
        {keepsPlugins ? (
          <p className="access-panel__note">
            What you chose for this computer’s plugins stays as it is. Change it in Plugins.
          </p>
        ) : null}
      </div>
    </div>
  );
}

const tabOrder = ["apps", "files"] as const;

/** Two tabs, as the ARIA tabs pattern has them: arrows move between them and choose. */
function Tabs({
  changed,
  id,
  onSelect,
  selected,
}: {
  readonly changed: { readonly apps: boolean; readonly files: boolean };
  readonly id: string;
  readonly onSelect: (tab: "apps" | "files") => void;
  readonly selected: "apps" | "files";
}) {
  const move = (event: KeyboardEvent<HTMLDivElement>) => {
    const at = tabOrder.indexOf(selected);
    const next =
      event.key === "ArrowRight"
        ? tabOrder[(at + 1) % tabOrder.length]
        : event.key === "ArrowLeft"
          ? tabOrder[(at + tabOrder.length - 1) % tabOrder.length]
          : event.key === "Home"
            ? tabOrder[0]
            : event.key === "End"
              ? tabOrder.at(-1)
              : undefined;
    if (!next) return;
    event.preventDefault();
    onSelect(next);
    document.getElementById(`${id}-tab-${next}`)?.focus();
  };
  return (
    <div aria-label="Apps and files" className="access-tabs" onKeyDown={move} role="tablist">
      {tabOrder.map((tab) => (
        <button
          aria-controls={`${id}-pane-${tab}`}
          aria-selected={selected === tab}
          className="access-tab"
          id={`${id}-tab-${tab}`}
          key={tab}
          onClick={() => onSelect(tab)}
          role="tab"
          tabIndex={selected === tab ? 0 : -1}
          type="button"
        >
          {tab === "apps" ? "Apps" : words.filesTitle}
          {changed[tab] ? (
            <>
              <span aria-hidden className="access-tab__dot" />
              <span className="visually-hidden">, changed</span>
            </>
          ) : null}
        </button>
      ))}
    </div>
  );
}

/**
 * Installed apps, searched and paged as the listing returns them, after the apps set on their own:
 * every choice a preset would replace comes first, installed or not, and its row stays to show
 * what it became.
 */
function AppList({
  device,
  disabled,
  onChange,
  source,
}: {
  readonly device: AccessDeviceView;
  readonly disabled: boolean;
  readonly onChange: (changes: readonly AccessChange[]) => void;
  readonly source: AppSource;
}) {
  const [text, setText] = useState("");
  const [offset, setOffset] = useState(0);
  const query = useDebouncedValue(text.trim());
  const resource = useMemo(
    () =>
      createClientRead(source.session, {
        key: JSON.stringify(["access-panel-apps", device.deviceId, query, offset]),
        label: "apps",
        read: (signal) => source.read(query, offset, signal),
      }),
    [source, device.deviceId, query, offset],
  );
  useDisposedWithView(resource);
  const read = useClientRead(resource);
  const list = useRef<HTMLDivElement>(null);
  const page = read.data;
  const loading = query !== text.trim() || (!page && !read.issue);
  const listed = page ? [...page.apps, ...(page.desktopApps ?? [])] : [];
  const installed = loading || read.issue || page?.unavailableReason ? [] : listed;
  const first = useChosenApps(device);
  const search = text.trim().toLowerCase();
  const found = new Map(installed.map((app) => [desktopAppKey(app.identity), app]));
  const chosen: InstalledAppPage["apps"] = offset
    ? []
    : first(found)
        .filter((app) => app.displayName.toLowerCase().includes(search))
        .map((identity) => found.get(desktopAppKey(identity)) ?? { identity, running: false });
  const rows = [...chosen, ...installed.filter((app) => !chosen.includes(app))];
  const next =
    page && listed.length && offset + listed.length < page.total ? offset + listed.length : null;
  const turn = (to: number) => {
    setOffset(to);
    if (list.current) {
      list.current.scrollTop = 0;
      list.current.focus();
    }
  };
  return (
    <>
      <div className="access-search">
        <Icon name="search" />
        <input
          aria-label="Search apps"
          className="text-input"
          maxLength={200}
          onChange={(event) => {
            setText(event.currentTarget.value);
            setOffset(0);
            if (list.current) list.current.scrollTop = 0;
          }}
          placeholder="Search apps"
          type="search"
          value={text}
        />
      </div>
      <div aria-busy={loading} className="access-list" ref={list} tabIndex={-1}>
        {rows.length ? (
          <ul aria-label="Apps" className="access-rows">
            {rows.map((app) => {
              const choice = appChoice(device, app.identity);
              return (
                <li className="access-row" key={choice.key}>
                  <AppMark iconPng={app.iconPng} identity={app.identity} />
                  <span className="access-row__name">{choice.title}</span>
                  <DecisionSelect
                    disabled={disabled}
                    label={choice.title}
                    onChange={(value) => onChange(choice.changes(value))}
                    options={["allow", "ask", "refuse"]}
                    value={choice.value}
                  />
                </li>
              );
            })}
          </ul>
        ) : null}
        {loading ? (
          <LoadingRows label="Loading apps" rows={5} />
        ) : read.issue ? (
          <div className="access-empty">
            <SettingsUnreadable label="apps" onRetry={read.refresh} />
          </div>
        ) : page?.unavailableReason ? (
          <div className="access-empty">
            <p role="status">This computer isn’t ready to list its apps yet.</p>
            <button className="btn btn--small" onClick={read.refresh} type="button">
              Try again
            </button>
          </div>
        ) : rows.length ? null : (
          <p className="access-empty" role="status">
            {query ? `No app called “${query}” on this computer.` : "No apps found."}
          </p>
        )}
        {page && !loading && (offset || next !== null) ? (
          <div className="access-pager">
            <button
              className="btn btn--ghost btn--small"
              disabled={!offset}
              onClick={() => turn(Math.max(0, offset - pageSize))}
              type="button"
            >
              Previous
            </button>
            <span role="status">
              {offset + 1}–{offset + listed.length} of {page.total}
            </span>
            <button
              className="btn btn--ghost btn--small"
              disabled={next === null}
              onClick={() => turn(next ?? 0)}
              type="button"
            >
              Next
            </button>
          </div>
        ) : null}
      </div>
    </>
  );
}

/**
 * Which apps lead the list: those with a choice of their own when the panel opened, and any set
 * since that the listing on screen doesn't have. One set on screen stays where it is.
 */
function useChosenApps(device: AccessDeviceView) {
  const own = (device.apps?.set ?? []).map(({ app }) => app);
  const [opened] = useState(() => new Set(own.map(desktopAppKey)));
  const [chosen, setChosen] = useState<readonly DesktopAppIdentity[]>(own);
  const known = new Set(chosen.map(desktopAppKey));
  const added = own.filter((app) => !known.has(desktopAppKey(app)));
  if (added.length) setChosen([...chosen, ...added]);
  return (found: ReadonlyMap<string, unknown>) =>
    chosen
      .filter((app) => opened.has(desktopAppKey(app)) || !found.has(desktopAppKey(app)))
      .sort((a, b) => a.displayName.localeCompare(b.displayName));
}

function OtherApps({
  device,
  disabled,
  onChange,
}: {
  readonly device: AccessDeviceView;
  readonly disabled: boolean;
  readonly onChange: (changes: readonly AccessChange[]) => void;
}) {
  const other = otherApps(device);
  if (!other) return null;
  return (
    <div className="access-row access-row--default">
      <span aria-hidden className="access-row__tile access-row__tile--dashed">
        <Icon name="plus" />
      </span>
      <span className="access-row__name">Other apps</span>
      <DecisionSelect
        disabled={disabled}
        label="Other apps"
        onChange={(value) => onChange(other.changes(value))}
        options={other.options}
        value={other.value}
      />
    </div>
  );
}

function FileRules({
  device,
  disabled,
  onChange,
  pickFolder,
}: {
  readonly device: AccessDeviceView;
  readonly disabled: boolean;
  readonly onChange: (changes: readonly AccessChange[]) => void;
  readonly pickFolder: () => Promise<string | null>;
}) {
  const name = useId();
  const [problem, setProblem] = useState<string | null>(null);
  const files = fileChoices(device);
  if (!files) return null;
  const { runTasks } = files;
  const add = async () => {
    setProblem(null);
    try {
      const path = await act(null, { label: "choose a folder", done: "chosen" }, pickFolder);
      const checked = path ? files.add?.check(path) : null;
      if (!checked) return;
      if (checked.change) onChange([checked.change]);
      else setProblem(checked.problem);
    } catch (error) {
      setProblem(failureWords(error));
    }
  };
  return (
    <div className="access-files">
      <fieldset className="access-options" disabled={disabled}>
        <legend className="visually-hidden">{words.filesTitle}</legend>
        {files.options.map((option) => (
          <label className="access-option" key={option.value}>
            <input
              checked={files.value === option.value}
              className="access-radio"
              name={name}
              onChange={() => onChange([option.change])}
              type="radio"
              value={option.value}
            />
            <span className="access-option__label">{option.label}</span>
            {option.note ? <span className="access-option__note">{option.note}</span> : null}
          </label>
        ))}
      </fieldset>
      {files.value === "selected" ? (
        <div className="access-folders">
          {files.folders.length ? (
            <ul aria-label="Folders" className="access-rows">
              {files.folders.map((folder) => (
                <li className="access-row" key={folder.path}>
                  <span aria-hidden className="access-row__tile">
                    <Icon name="folder" />
                  </span>
                  <span className="access-row__text">
                    <span className="access-row__name">{folder.title}</span>
                    <span className="access-row__detail">{folder.path}</span>
                  </span>
                  <ChoiceSelect
                    disabled={disabled}
                    label={folder.title}
                    labels={folderModeLabels}
                    onChange={(mode) => onChange([folder.change(mode)])}
                    options={["read", "read-write"]}
                    value={folder.mode}
                  />
                  <button
                    aria-label={`Remove ${folder.title}`}
                    className="icon-btn access-row__remove"
                    disabled={disabled}
                    onClick={() => onChange([folder.change(null)])}
                    type="button"
                  >
                    <Icon name="close" />
                  </button>
                </li>
              ))}
            </ul>
          ) : (
            <p className="access-empty">{words.noFolders}.</p>
          )}
          <button
            className="access-add"
            disabled={disabled}
            onClick={() => void add()}
            type="button"
          >
            <Icon name="plus" />
            {words.addFolder}
          </button>
          <SettingsError message={problem} />
        </div>
      ) : null}
      {runTasks ? (
        <label className="access-tasks">
          {runTasks.title}
          <input
            checked={runTasks.on}
            className="switch"
            disabled={disabled}
            onChange={(event) => onChange([runTasks.change(event.currentTarget.checked)])}
            role="switch"
            type="checkbox"
          />
        </label>
      ) : null}
    </div>
  );
}

function DecisionSelect(props: {
  readonly disabled: boolean;
  readonly label: string;
  readonly onChange: (value: AccessDecision) => void;
  readonly options: readonly AccessDecision[];
  readonly value: AccessDecision;
}) {
  return <ChoiceSelect {...props} labels={decisionLabels} />;
}

/** A native select, coloured by what it lets agents do. */
function ChoiceSelect<T extends AccessDecision | MachineAccessShare["mode"]>({
  disabled,
  label,
  labels,
  onChange,
  options,
  value,
}: {
  readonly disabled: boolean;
  readonly label: string;
  readonly labels: Readonly<Record<T, string>>;
  readonly onChange: (value: T) => void;
  readonly options: readonly T[];
  readonly value: T;
}) {
  return (
    <span className="access-select" data-tone={value}>
      <select
        aria-label={label}
        disabled={disabled}
        onChange={(event) => onChange(event.currentTarget.value as T)}
        value={value}
      >
        {options.map((option) => (
          <option key={option} value={option}>
            {labels[option]}
          </option>
        ))}
      </select>
      <Icon name="chevron-down" />
    </span>
  );
}
