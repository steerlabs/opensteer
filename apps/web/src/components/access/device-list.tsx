import { Fragment, useId, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { Link } from "react-router";
import type { MachineSummary } from "@opensteer/protocol";
import {
  accessCopy,
  agentAccessView,
  agentUseRows,
  browserSharing,
  agentUseWords,
  type UseAppearance,
  type AccessView,
  type AgentGrantDraft,
  type AgentThingRow,
} from "@opensteer/client/access";
import {
  computerGlyph,
  computerStatus,
  deviceChoice,
  deviceStoppedLabel,
  deviceWords,
  devicesView,
  hostsDeployment,
  isTemporaryComputer,
  type MainComputerView,
} from "@opensteer/client/computers";
import {
  machineSelfRunnerId,
  type BrowserOptions,
  type ConnectedAgentRosterLine,
  type HostClient,
  type ProfileOption,
  type SharedBrowserRow,
  type SharedListRow,
} from "@opensteer/client/host";
import { useSharedList } from "@opensteer/client/react";
import { OutsideName, SentenceText } from "../../ui/address-text.js";
import { AgentControl } from "../agent-control.js";
import { computerIcon } from "../computers/device-art.js";
import { useHereId } from "../computers/here.js";
import { deviceRoute } from "../devices/device-routes.js";
import { toneDots } from "../devices/device-row-contents.js";
import { Icon } from "../icon.js";
import { SettingsSelect, SettingsSwitch } from "../settings/primitives.js";
import { ProfileAvatar } from "../workspace/identity.js";
import { useOptionalWorkspace } from "../workspace/workspace-context.js";

type Page = ReturnType<typeof agentAccessView>;
type Editor = {
  connectionId?: string | undefined;
  cloudProfiles: ReadonlySet<string>;
  agents: readonly ConnectedAgentRosterLine[] | null;
  newBrowserSharing: (runner: string | null) => ReactNode;
  page: Page;
  view: AccessView;
  draft: AgentGrantDraft;
  busy: boolean;
  connected: boolean;
  appearance: UseAppearance;
  onChange: (draft: AgentGrantDraft) => void;
};

export function alsoUses(...args: Parameters<typeof browserSharing>) {
  const parts = browserSharing(...args);
  return parts ? <SentenceText parts={parts} quoteNames={false} /> : null;
}

/** Chosen browsers and places in use always stay in sight. Keep a pressed row in place. */
function Fold<T extends { id: string; keep: boolean }>({
  rows,
  limit,
  label,
  children,
}: {
  rows: readonly T[];
  limit: number;
  label: string;
  children: (row: T) => ReactNode;
}) {
  const [all, setAll] = useState(false);
  const pinned = useRef(new Set<string>());
  const first = rows.filter((row, i) => i < limit || row.keep || pinned.current.has(row.id));
  const more = rows.length - first.length;
  const list = useId();
  const displayed = all || !more ? rows : first;
  useLayoutEffect(() => {
    for (const row of first) pinned.current.add(row.id);
  }, [first]);
  return (
    <>
      <div id={list}>
        {displayed.map((row) => (
          <Fragment key={row.id}>{children(row)}</Fragment>
        ))}
      </div>
      {more > 0 && (
        <button
          type="button"
          className="settings-link device-tree__more"
          aria-expanded={all}
          aria-controls={list}
          onClick={() => setAll(!all)}
        >
          <Icon name={all ? "chevron-down" : "chevron-right"} />
          {all ? "Show fewer " + label : "More " + label + " (" + more + ")"}
        </button>
      )}
    </>
  );
}

function Operators({
  client,
  roster,
  row,
}: {
  client: HostClient;
  roster: readonly ConnectedAgentRosterLine[] | null;
  row: SharedListRow | undefined;
}) {
  if (!row?.operators?.length) return null;
  return (
    <div className="device-tree__operators">
      {row.operators.map((id) => {
        const line = roster?.find((agent) => agent.connectionId === id);
        if (!line) return id === "own" ? <span key={id}>Opensteer</span> : null;
        return (
          <div key={id} className="rule-actions">
            <Link
              className="settings-link"
              to={"/settings/external-agents/" + encodeURIComponent(id)}
            >
              <OutsideName value={line.name} />
              {line.distinction ? " · " + line.distinction : null}
            </Link>
            <AgentControl client={client} line={line} />
          </div>
        );
      })}
    </div>
  );
}

/** Open the actual last tab, including after Stop releases it. With no tab, start one as this profile. */
function BrowserName({
  client,
  row,
  children,
}: {
  client: HostClient;
  row: SharedBrowserRow;
  children: ReactNode;
}) {
  const workspace = useOptionalWorkspace();
  if (!workspace || (!row.here && !row.tabId))
    return (
      <Link className="device-tree__open" to="/settings/sign-ins/browsers">
        {children}
      </Link>
    );
  return (
    <button
      type="button"
      className="device-tree__open"
      aria-label={"Open " + row.name}
      onClick={() => {
        if (row.tabId)
          workspace.nav.showPlace({ kind: "tab", tabId: row.tabId }, { byPerson: true });
        else {
          client.browserPreferences.pickBrowser({ kind: "profile", profileId: row.id });
          workspace.nav.showLauncher();
        }
      }}
    >
      {children}
    </button>
  );
}

function Row({
  name,
  icon,
  offline,
  detail,
  children,
  edit,
  title,
  menu,
}: {
  name: string;
  icon: ReactNode;
  offline?: boolean;
  detail?: ReactNode;
  children?: ReactNode;
  edit?: { row: AgentThingRow; editor: Editor; covered?: boolean } | undefined;
  title?: (content: ReactNode) => ReactNode;
  menu?: ReactNode;
}) {
  const id = useId();
  const text = (
    <>
      <OutsideName value={name} />
      {offline ? <span className="device-tree__offline"> · Offline</span> : null}
    </>
  );
  return (
    <div className="card__row device-tree__row" data-rule={edit?.row.key}>
      <span aria-hidden className="device-tree__mark">
        {icon}
      </span>
      <span className="card__row-body">
        <span className="card__row-title">{title ? title(text) : text}</span>
        {detail ? (
          <span id={id} className="card__row-detail">
            {detail}
          </span>
        ) : null}
      </span>
      {menu}
      {edit && !edit.covered ? (
        <SettingsSwitch
          label={name}
          checked={edit.row.on}
          {...(detail ? { describedBy: id } : {})}
          busy={edit.editor.busy}
          disabled={edit.row.disabled}
          onChange={(on) => edit.editor.onChange(edit.row.set(on))}
        />
      ) : (
        children
      )}
    </div>
  );
}

function NewBrowser({
  row,
  editor,
  setPlace,
}: {
  row: ReturnType<typeof agentUseRows>["newBrowser"];
  editor: Editor;
  setPlace: (runnerId: string) => void;
}) {
  const { draft, busy, onChange } = editor;
  if (!row) return null;
  const { home, homes, runner, title: name } = row;
  return (
    <Row
      name={name}
      icon={<Icon name="globe" />}
      offline={!!home && !home.online}
      detail={
        <>
          <SentenceText parts={row.location} quoteNames={false} />
          {row.detail}
          {editor.newBrowserSharing(runner)}
        </>
      }
      menu={
        homes.length > 1 ? (
          <SettingsSelect
            label={agentUseWords.keepOn}
            options={homes.map((h) => ({ value: h.runnerId, label: h.name }))}
            value={runner ?? ""}
            busy={busy}
            onChange={(runnerId) => {
              setPlace(runnerId);
              if (draft.newProfile) onChange(row.setHome(runnerId));
            }}
          />
        ) : null
      }
      edit={row.noComputer ? undefined : { editor, row }}
    />
  );
}

/** One tree for Devices, a connected agent and its Allow page. */
export function DeviceList({
  client,
  browser,
  editor,
  machines,
  cloud,
  main,
  roster = null,
}: {
  machines: readonly MachineSummary[];
  cloud: boolean;
  main?: MainComputerView;
  client: HostClient;
  browser: BrowserOptions;
  editor?: Editor;
  roster?: readonly ConnectedAgentRosterLine[] | null;
}) {
  const tree = useRef<HTMLDivElement>(null);
  const making = useRef(false);
  const own = editor?.page.ownProfile;
  useLayoutEffect(() => {
    if (making.current && own && !editor?.busy) {
      const row = Array.from(tree.current?.querySelectorAll<HTMLElement>("[data-rule]") ?? []).find(
        (element) => element.dataset.rule === own.key,
      );
      const target =
        row?.querySelector<HTMLElement>('input[role="switch"]') ??
        row?.querySelector<HTMLElement>(".device-tree__open");
      target?.focus({ preventScroll: true });
    }
    if (!editor?.busy || editor.draft.newProfile)
      making.current = !!editor?.connected && !!editor.draft.newProfile;
  }, [editor, own]);
  const hereId = useHereId();
  const live = useSharedList(client, roster, hereId);
  const [place, setPlace] = useState<string | null>(null);
  const accessRows = editor && agentUseRows({ ...editor, browser, machines, place });
  const inventory = devicesView({ machines, sessions: [], hereId }).devices;
  const devices: { id: string; name: string; machine: (typeof machines)[number] | undefined }[] =
    inventory.map(({ machine }) => ({
      id: machine.id as string,
      name: cloud && hostsDeployment(machine) ? "Cloud Computer" : machine.name,
      machine,
    }));
  // A Home can answer access.get before its machines arrive.
  for (const d of editor?.page.devices ?? []) {
    if (!devices.some(({ id }) => id === d.deviceId))
      devices.push({
        id: d.deviceId,
        name: d.title,
        machine: machines.find((m) => m.id === d.deviceId),
      });
  }
  function profileItem(profile: ProfileOption, index: number) {
    const row = live?.browsers.find((p) => p.id === profile.id);
    const item = accessRows?.profiles[index];
    const device = devices.find(
      ({ machine }) =>
        machine && profile.homeRunnerId && machineSelfRunnerId(machine) === profile.homeRunnerId,
    );
    return {
      id: profile.id,
      profile,
      row,
      device,
      item,
      keep: !!(
        row?.inUse ||
        item?.on ||
        (item?.rule && item.rule.key === editor?.page.ownProfile?.key)
      ),
    };
  }
  const profiles = browser.profiles.map(profileItem);
  function profileRow({ profile, row, device, item }: ReturnType<typeof profileItem>) {
    const open = !editor || editor.connected;
    return (
      <Row
        name={profile.name}
        offline={!device && row?.here === false}
        icon={row ? <ProfileAvatar identity={row.mark} size={18} /> : <Icon name="globe" />}
        title={(text) =>
          open && row ? (
            <BrowserName client={client} row={row}>
              {text}
              <Icon name="chevron-right" />
            </BrowserName>
          ) : (
            text
          )
        }
        detail={
          editor
            ? item &&
              (item.on || item.detail) && (
                <>
                  {item.detail}
                  {item.direct &&
                    !item.includedWithFiles &&
                    alsoUses(editor.view, editor.agents, editor.connectionId, {
                      profileId: profile.id,
                    })}
                </>
              )
            : [
                !device && (row?.cloud ? "In the cloud." : "No computer listed."),
                profile.keptFromAgents && agentUseWords.keptFromAgents,
              ]
                .filter(Boolean)
                .join(" ") || null
        }
        edit={editor && item?.rule ? { editor, row: item.rule, covered: item.covered } : undefined}
      >
        {!editor && <Operators client={client} row={row} roster={roster} />}
      </Row>
    );
  }
  const groups = devices.map((device) => {
    const row = live?.devices.find((d) => d.id === device.id);
    const model = accessRows?.devices.find((d) => d.device.deviceId === device.id);
    const rule = model?.device;
    const access = editor?.view.devices.find((d) => d.deviceId === device.id);
    const children = profiles.filter((p) => p.device === device);
    const machine = device.machine;
    const current = main?.machineId === device.id ? main : undefined;
    const status =
      machine &&
      (machine.refused ||
        deviceStoppedLabel(machine) ||
        (isTemporaryComputer(machine) ? deviceWords("devices.temporary.badge") : null));
    const noAccess = !editor && machine && deviceChoice(machine) === "none";
    const notice =
      current && current.tone !== "online" ? (
        <span className="devices-row__status">
          <span aria-hidden className={`status-dot status-dot--${toneDots[current.tone]}`} />
          {noAccess ? `${current.detail} · ${accessCopy.preset.none}` : current.detail}
        </span>
      ) : noAccess ? (
        [status, accessCopy.preset.none].filter(Boolean).join(" · ")
      ) : (
        status
      );
    const keep = !!(
      notice ||
      row?.working ||
      model?.keep ||
      rule?.rows.some((r) => r.on) ||
      children.some((p) => p.keep)
    );
    const control = model?.control;
    const other = rule?.rows.filter((r) => r.key !== "files" && r.key !== control?.key && r.on);
    return { ...device, row, rule, model, access, children, keep, notice, control, other, current };
  });
  return (
    <div ref={tree} className="card device-tree">
      {editor && accessRows ? (
        <NewBrowser editor={editor} row={accessRows.newBrowser} setPlace={setPlace} />
      ) : null}
      <Fold rows={groups} limit={3} label="devices">
        {({
          id,
          name,
          machine,
          row,
          rule,
          model,
          access,
          children,
          notice,
          control,
          other,
          current,
        }) => (
          <div className="device-tree__device" data-device-id={id}>
            <Row
              name={name}
              offline={
                !current &&
                !!machine &&
                !machine.refused &&
                !deviceStoppedLabel(machine) &&
                (row ? !row.here : computerStatus(machine).tone !== "online")
              }
              icon={
                <Icon
                  name={
                    machine
                      ? computerIcon(computerGlyph(machine))
                      : access?.features.length
                        ? "phone"
                        : "laptop"
                  }
                />
              }
              title={(text) =>
                editor ? (
                  text
                ) : (
                  <Link to={deviceRoute(id)} className="device-tree__open">
                    {text}
                    <Icon name="chevron-right" />
                  </Link>
                )
              }
              detail={
                editor ? (
                  access && rule ? (
                    <>
                      {notice && <>{notice} </>}
                      {model && <SentenceText parts={model.detail} quoteNames={false} />}
                      {!control?.on && other?.length
                        ? " Shared separately · " +
                          other.map((r) => r.less ?? r.title).join(", ") +
                          "."
                        : null}
                    </>
                  ) : (
                    "Unavailable for this agent."
                  )
                ) : (
                  notice
                )
              }
              edit={
                editor && control
                  ? {
                      editor,
                      row:
                        machine?.refused && !control.on ? { ...control, disabled: true } : control,
                    }
                  : undefined
              }
            >
              {!editor ? <Operators client={client} row={row} roster={roster} /> : null}
            </Row>
            {(children.length > 0 || (editor && rule)) && (
              <div className="device-tree__browsers">
                {editor && model?.files && (
                  <Row
                    name={model.files.title}
                    icon={<Icon name="folder" />}
                    detail={model.files.detail}
                    edit={{ editor, row: model.files }}
                  />
                )}
                <Fold rows={children} limit={editor?.connected ? 4 : 2} label="browsers">
                  {profileRow}
                </Fold>
              </div>
            )}
          </div>
        )}
      </Fold>
      <Fold rows={profiles.filter((p) => !p.device)} limit={2} label="browsers">
        {profileRow}
      </Fold>
    </div>
  );
}
