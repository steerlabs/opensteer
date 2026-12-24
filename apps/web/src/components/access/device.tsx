import { useId, useMemo, useRef, useState } from "react";
import { Link, useParams } from "react-router";
import {
  accessCopy as words,
  appPickerView,
  computerUseView,
  deviceAccessView,
  filesView,
  readAppPage,
  type AccessDeviceView,
  type DeviceFeatureRow,
  type InstalledAppPage,
} from "@opensteer/client/access";
import { createClientRead } from "@opensteer/client/reads";
import { useClientRead, useDebouncedValue } from "@opensteer/client/react";
import { canRespondToRequests } from "@opensteer/client/host";
import { useShell } from "../app-shell.js";
import { AppMark } from "../computer-apps/app-icons.js";
import { ComputerUseSessionRow } from "../computer-apps/computer-use-session.js";
import {
  TurnOnButton,
  useDesktopPermissions,
  useIsHere,
  usePermissionsOf,
} from "../devices/device-permissions.js";
import { deviceRoute } from "../devices/device-routes.js";
import { ConfirmDialog, Dialog } from "../dialog.js";
import { Icon } from "../icon.js";
import { IntegrationIcon } from "../integration-icon.js";
import { LoadingRows } from "../loading-rows.js";
import { restoreFocus } from "../restore-focus.js";
import { MachineActivity } from "../machine-access/machine-activity.js";
import { SegmentedControl } from "../segmented-control.js";
import {
  SectionHeader,
  SettingsError,
  SettingsRow,
  SettingsSelect,
  SettingsSwitchRow,
  SettingsUnreadable,
} from "../settings/primitives.js";
import { act, failureWords, useDisposedWithView } from "../use-action.js";
import {
  AccessEditor,
  Choices,
  Decision,
  RuleLink,
  RuleRow,
  ToolPicker,
  accessPath,
  type Editor,
} from "./editor.js";

type DeviceProps = { editor: Editor; device: AccessDeviceView };

export function DeviceRules({ editor, device }: DeviceProps) {
  const here = useIsHere();
  const { snapshot } = useShell();
  const desktop = useDesktopPermissions();
  const permissionsOf = usePermissionsOf();
  const policy = snapshot.machines.find((m) => m.id === device.deviceId)?.access?.policy;
  const page = deviceAccessView(editor.view, device, {
    here: here(device.deviceId) ? device.deviceId : null,
    browser: policy?.browser !== false,
    computerUseOff: desktop?.computerUseOff,
    permissions: permissionsOf(device.deviceId),
  });
  const p = page.preset;
  const [resetting, setResetting] = useState(false);
  const presets = useRef<HTMLElement>(null);
  return (
    <>
      {p ? (
        <section className="rule-stack" ref={presets}>
          <div className="rule-heading">
            <h2 className="settings-group__title">{words.deviceHeading}</h2>
            {p.reset ? (
              <button
                className="settings-link"
                type="button"
                disabled={editor.busy}
                onClick={() => setResetting(true)}
              >
                {p.reset.label}
              </button>
            ) : null}
          </div>
          <SegmentedControl
            ariaLabel={words.deviceHeading}
            options={p.choices}
            value={p.value}
            disabled={editor.busy}
            onChange={(value) => {
              const choice = p.choices.find((c) => c.value === value);
              if (choice && value !== p.value) void editor.save(choice.change);
            }}
          />
          <p className="settings-footnote">{p.note}</p>
          {resetting && p.reset ? (
            <ConfirmDialog
              confirm={p.reset.confirm}
              lines={p.reset.lines}
              onClose={() => setResetting(false)}
              onConfirm={() => {
                setResetting(false);
                void editor.save(p.reset!.change);
                // Reset goes once nothing is changed, so the keyboard goes to what now holds.
                restoreFocus(null, () =>
                  presets.current?.querySelector<HTMLElement>('[aria-checked="true"]'),
                );
              }}
              title={p.reset.title}
            />
          ) : null}
        </section>
      ) : null}
      {page.features.length ? (
        <div className="card">
          {page.features.map((feature) => (
            <FeatureRule key={feature.kind} feature={feature} editor={editor} />
          ))}
        </div>
      ) : null}
      {page.featuresNote ? <p className="settings-footnote">{page.featuresNote}</p> : null}
      {page.rows.length ? (
        <div className="card">
          {page.rows.map((row) => (
            <RuleRow
              key={row.id}
              title={row.title}
              detail={row.detail}
              summary={row.summary}
              mark={<Icon name={rowIcons[row.id]} />}
              {...(row.destination ? { to: accessPath(row.destination) } : {})}
            >
              {row.turnOn ? <TurnOnButton name={row.title} permissions={row.turnOn} /> : null}
            </RuleRow>
          ))}
        </div>
      ) : null}
      {page.browser ? <p className="settings-footnote">{page.browser}</p> : null}
      {page.who ? (
        <p className="settings-footnote">
          {page.who.note} <RuleLink to={page.who.destination}>{page.who.label}</RuleLink>
        </p>
      ) : null}
    </>
  );
}

const rowIcons = { apps: "cursor", files: "folder", plugins: "puzzle" } as const;

/** One thing a phone has of its own: what agents may do with it, chosen where it is listed. */
export function FeatureRule({ feature, editor }: { feature: DeviceFeatureRow; editor: Editor }) {
  const { busy, save } = editor;
  const [open, setOpen] = useState(false);
  const { change, choices, decision, picker, title } = feature;
  return (
    <div className="rule-fold" id={feature.kind}>
      <RuleRow
        title={title}
        detail={feature.detail}
        summary={feature.summary}
        mark={<IntegrationIcon id={feature.icon} name={title} />}
      >
        {choices.length ? (
          <span className="rule-actions">
            {picker ? (
              <button
                aria-expanded={open}
                aria-label={`${picker.title} for ${title}`}
                className="settings-link"
                onClick={() => setOpen(!open)}
                type="button"
              >
                {picker.summary}
              </button>
            ) : null}
            <Decision title={title} value={decision} editor={editor} change={change} />
          </span>
        ) : null}
      </RuleRow>
      {open && picker ? (
        <div className="rule-fold-body">
          <ToolPicker
            busy={busy}
            picker={picker}
            onChange={(tools) => void save(feature.changeTools(tools))}
          />
        </div>
      ) : null}
    </div>
  );
}

export function DeviceRulePage({ page }: { page: "apps" | "files" }) {
  const { deviceId } = useParams();
  const { hostClient, snapshot } = useShell();
  const isHere = useIsHere();
  const machine = snapshot.machines.find((m) => m.id === deviceId);
  return (
    <div className="device-page">
      <div className="device-page__content">
        <Link className="plugins-back" to={deviceRoute(deviceId ?? "")}>
          <Icon name="arrow-left" />
          {machine?.name ?? "Device"}
        </Link>
        <AccessEditor client={hostClient}>
          {(editor) => {
            const device = editor.view.devices.find((d) => d.deviceId === deviceId);
            if (!device) return <p className="settings-footnote">{words.missing}</p>;
            return (
              <>
                <SectionHeader
                  title={page === "apps" ? words.computerUse : words.filesTitle}
                  lead={device.name}
                />
                {page === "apps" ? (
                  <ComputerRules editor={editor} device={device} />
                ) : (
                  <>
                    <FileRules editor={editor} device={device} local={isHere(deviceId)} />
                    {machine ? (
                      <MachineActivity
                        client={hostClient}
                        machine={machine}
                        machineRevision={snapshot.machineRevision}
                      />
                    ) : null}
                  </>
                )}
              </>
            );
          }}
        </AccessEditor>
      </div>
    </div>
  );
}

export type LocalApps = (query: string, offset: number) => Promise<InstalledAppPage>;
export function ComputerRules({
  device,
  editor,
  localApps,
}: { localApps?: LocalApps | undefined } & DeviceProps) {
  const { hostClient, snapshot } = useShell();
  const machine = snapshot.machines.find((m) => m.id === device.deviceId);
  const page = computerUseView(device);
  const [picking, setPicking] = useState(false);
  const { busy, save } = editor;
  return (
    <>
      <PageNote {...page} />
      {page.choices.length ? (
        <Choices
          title={words.appQuestion}
          choices={page.choices}
          value={page.rule}
          busy={busy}
          onPick={(c) => void save(c.change)}
        />
      ) : null}
      {page.choose ? (
        <section className="settings-group">
          <h2 className="settings-group__title">{page.heading}</h2>
          <div className="card">
            {page.rows.map((row) => (
              <RuleRow
                key={row.key}
                id={encodeURIComponent(row.key)}
                title={row.title}
                mark={
                  <AppMark
                    identity={row.target.app}
                    machineId={machine?.selfRunnerId ?? machine?.id}
                  />
                }
              >
                <span className="rule-actions">
                  <Decision
                    title={row.title}
                    value={row.decision}
                    editor={editor}
                    change={row.change}
                  />
                  <Remove
                    title={row.title}
                    disabled={busy}
                    onRemove={() => void save(row.change(null))}
                  />
                </span>
              </RuleRow>
            ))}
            <RuleRow
              {...page.choose}
              mark={<Icon name="plus" />}
              onClick={() => setPicking(true)}
            />
          </div>
        </section>
      ) : null}
      {picking && page.choose ? (
        <AppPicker
          device={device}
          editor={editor}
          localApps={localApps}
          close={() => setPicking(false)}
        />
      ) : null}
      {machine?.status === "online" && canRespondToRequests(snapshot)
        ? machine.computerUse?.sessions.map((session) => (
            <ComputerUseSessionRow
              key={session.sessionId}
              session={session}
              hostClient={hostClient}
              machineName={machine.name}
              owned={machine.ownership === "mine" || machine.kind === "home"}
            />
          ))
        : null}
    </>
  );
}
/** What a page says of itself, and the way to the setting that decides it. */
function PageNote({ link, note }: Pick<ReturnType<typeof computerUseView>, "note" | "link">) {
  return note ? (
    <p className="settings-footnote">
      {note} {link ? <RuleLink to={link.destination}>{link.label}</RuleLink> : null}
    </p>
  ) : null;
}

function Remove({
  title,
  disabled,
  onRemove,
}: {
  title: string;
  disabled: boolean;
  onRemove: () => void;
}) {
  return (
    <button
      className="btn btn--ghost btn--small"
      aria-label={"Remove " + title}
      type="button"
      disabled={disabled}
      onClick={onRemove}
    >
      <Icon name="close" />
    </button>
  );
}
function AppPicker({
  device,
  editor,
  close,
  localApps,
}: { close: () => void; localApps?: LocalApps | undefined } & DeviceProps) {
  const { hostClient } = useShell();
  const [text, setText] = useState("");
  const [offset, setOffset] = useState(0);
  const query = useDebouncedValue(text.trim());
  const first = useRef(device);
  const id = useId();
  const resource = useMemo(
    () =>
      createClientRead(hostClient, {
        key: JSON.stringify(["choose-apps", device.deviceId, query, offset]),
        label: "apps",
        read: (signal) =>
          localApps
            ? localApps(query, offset)
            : readAppPage(hostClient, first.current, query, offset, signal),
      }),
    [hostClient, device.deviceId, query, offset, localApps],
  );
  useDisposedWithView(resource);
  const read = useClientRead(resource);
  const page = read.data ? appPickerView(device, read.data, query, offset) : null;
  const loading = query !== text.trim() || (!page && !read.issue);
  const list = useRef<HTMLDivElement>(null);
  const move = (next: number) => {
    setOffset(next);
    list.current?.focus();
    if (list.current) list.current.scrollTop = 0;
  };
  return (
    <Dialog
      title={<span id={id}>{words.chooseApps}</span>}
      labelledBy={id}
      onClose={close}
      footer={
        <button className="btn btn--primary" type="button" onClick={close}>
          {words.done}
        </button>
      }
    >
      <div className="rule-stack">
        <p className="settings-footnote">
          {words.pickApps(device.name, device.apps?.rule === "selected")}
        </p>
        <input
          type="search"
          autoFocus
          maxLength={200}
          className="text-input"
          aria-label={"Search apps on " + device.name}
          placeholder={page?.placeholder ?? "Search apps"}
          value={text}
          onChange={(e) => {
            setText(e.currentTarget.value);
            setOffset(0);
            if (list.current) list.current.scrollTop = 0;
          }}
        />
        <SettingsError message={editor.error} />
        <div className="rule-picker" ref={list} tabIndex={-1} aria-busy={loading}>
          {loading ? (
            <LoadingRows label="Loading apps" rows={5} />
          ) : read.issue ? (
            <SettingsUnreadable label="apps" onRetry={read.refresh} />
          ) : page?.unavailable ? (
            <>
              <p role="status">
                {page.unavailable === "offline"
                  ? device.name + " is offline."
                  : device.name + " isn’t ready to list apps yet."}
              </p>
              <button className="btn" type="button" onClick={read.refresh}>
                Try again
              </button>
            </>
          ) : page?.empty ? (
            <p role="status">{query ? page.empty : "No apps yet."}</p>
          ) : (
            <div className="card">
              {page?.rows.map((row) => {
                const mark = (
                  <AppMark iconPng={row.iconPng ?? undefined} identity={row.target.app} />
                );
                return page.selected ? (
                  <label className="card__row rule-row" key={row.key}>
                    {mark}
                    <span className="card__row-body">{row.title}</span>
                    <input
                      type="checkbox"
                      checked={row.checked}
                      aria-disabled={editor.busy}
                      onChange={(e) => {
                        if (!editor.busy)
                          void editor.save(row.change(e.currentTarget.checked ? "allow" : null));
                      }}
                    />
                  </label>
                ) : (
                  <RuleRow key={row.key} mark={mark} title={row.title}>
                    <Decision
                      title={row.title}
                      value={row.decision}
                      editor={editor}
                      change={row.change}
                    />
                  </RuleRow>
                );
              })}
            </div>
          )}
        </div>
        {page && (offset || page.nextOffset) ? (
          <div className="rule-heading">
            <button
              className="btn btn--small"
              type="button"
              disabled={!offset || loading}
              onClick={() => move(Math.max(0, offset - 50))}
            >
              Previous
            </button>
            <span role="status">
              {offset + 1}–{offset + page.rows.length} of {page.total}
            </span>
            <button
              className="btn btn--small"
              type="button"
              disabled={!page.nextOffset || loading}
              onClick={() => move(page.nextOffset ?? 0)}
            >
              Next
            </button>
          </div>
        ) : null}
      </div>
    </Dialog>
  );
}

export function FileRules({
  device,
  editor,
  local,
  mainName,
}: { local: boolean; mainName?: string } & DeviceProps) {
  const { desktopBridge } = useShell();
  const [adding, setAdding] = useState(false);
  const [path, setPath] = useState("");
  const [problem, setProblem] = useState<string | null>(null);
  const page = filesView(device, mainName ?? editor.view.devices.find((d) => d.main)?.name);
  if (!page) return <p className="settings-footnote">{words.missing}</p>;
  const { add, runTasks } = page;
  const { busy, save } = editor;
  async function submit(raw: string) {
    const result = add?.check(raw);
    if (!result) return;
    if (!result.change) {
      setProblem(result.problem);
      return;
    }
    setProblem(null);
    if (await save(result.change)) {
      setAdding(false);
      setPath("");
    }
  }
  async function pick() {
    setProblem(null);
    if (!local || !desktopBridge) {
      setAdding(true);
      return;
    }
    try {
      const chosen = await act(null, { label: "choose a folder", done: "chosen" }, () =>
        desktopBridge.pickFolder(),
      );
      if (chosen) await submit(chosen.path);
    } catch (error) {
      setProblem(failureWords(error));
    }
  }
  return (
    <>
      {page.choices.length ? (
        <Choices
          title={words.filesQuestion}
          choices={page.choices}
          value={page.rule}
          busy={busy}
          onPick={(c) => void save(c.change)}
        />
      ) : device.files?.alwaysOn ? (
        <SettingsRow title={words.alwaysOn} />
      ) : null}
      {add ? (
        <section className="settings-group">
          <h2 className="settings-group__title">{words.folders}</h2>
          <div className="card">
            {page.rows.map((row) => (
              <RuleRow
                key={row.path}
                title={row.title ?? row.path}
                detail={row.detail}
                mark={<Icon name="folder" />}
              >
                <span className="rule-actions">
                  <SettingsSelect
                    label={row.title ?? row.path}
                    options={Object.entries(words.folderMode).map(([value, label]) => ({
                      value,
                      label,
                    }))}
                    value={row.mode}
                    busy={busy}
                    onChange={(v) => void save(row.change(v === "read" ? "read" : "read-write"))}
                  />
                  <Remove
                    title={row.title ?? row.path}
                    disabled={busy}
                    onRemove={() => void save(row.change(null))}
                  />
                </span>
              </RuleRow>
            ))}
            <RuleRow
              title={add.title}
              detail={add.detail}
              mark={<Icon name="plus" />}
              onClick={() => {
                if (!busy) void pick();
              }}
            />
          </div>
          {adding ? (
            <Dialog
              title={add.title}
              onClose={() => {
                setAdding(false);
                setProblem(null);
              }}
              footer={
                <button
                  type="submit"
                  form="add-folder"
                  className="btn btn--primary"
                  disabled={busy}
                >
                  Add folder
                </button>
              }
            >
              <form
                className="rule-stack"
                id="add-folder"
                onSubmit={(e) => {
                  e.preventDefault();
                  void submit(path);
                }}
              >
                <label className="field">
                  Folder path on {device.name}
                  <input
                    className="text-input"
                    autoFocus
                    spellCheck={false}
                    placeholder="/Users/name/Documents"
                    value={path}
                    onChange={(e) => {
                      setPath(e.currentTarget.value);
                      setProblem(null);
                    }}
                  />
                </label>
                <SettingsError message={problem ?? editor.error} />
              </form>
            </Dialog>
          ) : (
            <SettingsError message={problem} />
          )}
        </section>
      ) : null}
      {runTasks ? (
        <SettingsSwitchRow
          label={runTasks.title}
          checked={runTasks.on}
          busy={busy}
          onChange={(on) => void save(runTasks.change(on))}
        />
      ) : null}
      <PageNote {...page} />
    </>
  );
}
