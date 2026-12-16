import { useCallback, useId, useLayoutEffect, useMemo, useRef, useState } from "react";
import { DeviceIdSchema } from "@opensteer/core";
import { accessChangeTarget, ComputerUseDataAppIdSchema } from "@opensteer/protocol";
import {
  accessCopy as words,
  accessRevision,
  catalogDevicePlugins,
  previewAccessChange,
  setupAccessDraft,
  setupAccessChanges,
  setupAccessView,
  setupEnrollmentAccess,
  saveAccess,
  type AccessDestination,
  type AccessView,
} from "@opensteer/client/access";
import { unwrapRpcResult, type HostClient } from "@opensteer/client/host";
import { createClientRead } from "@opensteer/client/reads";
import type { OpensteerDesktopBridge } from "@opensteer/protocol/desktop";
import { useClientRead, useConnectedAgents } from "@opensteer/client/react";
import { act, Refusal, useDisposedWithView } from "../use-action.js";
import { useShell } from "../app-shell.js";
import { SetupFrame, SetupFooter } from "../first-run/setup-frame.js";
import { SetupList, SetupRow } from "../first-run/setup-list.js";
import { LoadingRows } from "../loading-rows.js";
import { SettingsError, SettingsSwitch, SettingsUnreadable } from "../settings/primitives.js";
import { AddChrome } from "../chrome/add-chrome.js";
import { Dialog } from "../dialog.js";
import type { DeviceSetupChoice } from "../devices/this-device.js";
import { Choices, useAccessRead, type Editor } from "./editor.js";
import { DeviceRules, ComputerRules, FileRules } from "./device.js";
import { PluginRules, PluginRulesList } from "./plugins.js";

/** Save exceptions while a newly enrolled Mac is still off. A failed save stops the sequence. */
export async function applySetupRules(client: HostClient, draft: AccessView, runnerId: string) {
  const choice = draft.devices[0]!;
  const current = await client.getAccess();
  const target = current.devices.find((d) => d.deviceId === runnerId);
  if (!target) throw new Refusal("This Mac isn’t ready yet. Try again.");
  let latest = current;
  const id = target.deviceId;
  const changes = setupAccessChanges(draft, choice, id);
  // An unfinished enrollment may already have stored a few exceptions. A retry
  // must also remove any exceptions since deleted from the draft.
  if (!target.main && target.access === "none" && target.changed)
    changes.unshift({ kind: "device", deviceId: id, access: "none", reset: true });
  for (const change of changes) {
    const result = await act(
      client,
      { label: "save access", done: "saved", happened: "access changed" },
      () => saveAccess(client, latest, change),
    );
    if (result.message) throw new Refusal(result.message);
    if (change !== changes.at(-1)) {
      latest = await client.getAccess();
      if (result.revision !== accessRevision(latest, accessChangeTarget(change)))
        throw new Refusal(words.conflict);
    }
  }
}

interface Props {
  bridge: OpensteerDesktopBridge;
  mainId?: string;
  mainName: string;
  initialName: string;
  notifications: boolean;
  busy: boolean;
  error: string | null;
  progress: { count: number; index: number };
  onBack?: (() => void) | undefined;
  onConfirm: (choice: DeviceSetupChoice) => void;
  initialDraft?: AccessView | undefined;
}
export function MacSetup(props: Props) {
  const { hostClient } = useShell();
  const read = useAccessRead(hostClient);
  // What a Mac brings is the Home's to say, also before it has met one.
  const source = useMemo(
    () =>
      createClientRead(hostClient, {
        key: "mac-setup-plugins",
        label: "plugins",
        read: async (signal) =>
          unwrapRpcResult(await hostClient.rpc["integration.platform.get"]({}, { signal })).catalog,
      }),
    [hostClient],
  );
  useDisposedWithView(source);
  const catalog = useClientRead(source);
  if (!read.data || !catalog.data)
    return (
      <SetupFrame title="Set up this Mac">
        {catalog.issue ? (
          <SettingsUnreadable label="plugins" onRetry={catalog.refresh} />
        ) : read.issue ? (
          <SettingsUnreadable label={words.read} onRetry={read.refresh} />
        ) : (
          <LoadingRows label="Loading access settings" rows={4} />
        )}
      </SetupFrame>
    );
  return (
    <MacDraft
      {...props}
      plugins={catalogDevicePlugins(catalog.data, ComputerUseDataAppIdSchema.options, read.data)}
      busy={props.busy || !!read.issue}
      notice={
        read.issue ? <SettingsUnreadable held label={words.read} onRetry={read.refresh} /> : null
      }
    />
  );
}
function MacDraft({
  bridge,
  plugins,
  notice,
  initialDraft,
  mainName,
  mainId,
  initialName,
  busy,
  notifications,
  error,
  onConfirm,
  onBack,
  progress,
}: Props & {
  plugins: ReturnType<typeof catalogDevicePlugins>;
  notice: React.ReactNode;
}) {
  const { hostClient } = useShell();
  const agents = useConnectedAgents(hostClient);
  const [name, setName] = useState(initialName);
  const [notify, setNotify] = useState(notifications);
  const [chrome, setChrome] = useState(false);
  const [draft, setDraft] = useState(
    () =>
      initialDraft ??
      setupAccessDraft({
        deviceId: DeviceIdSchema.parse(mainId ?? "rnr_" + crypto.randomUUID()),
        main: !!mainId,
        name: initialName,
        platform: "macos",
        plugins,
      }),
  );
  const [pages, setPages] = useState<AccessDestination[]>([]);
  const [device] = draft.devices;
  const current = { ...device!, name: name.trim() || initialName };
  const page = setupAccessView(current, mainName, agents.connections ?? []);
  const editor: Editor = {
    view: draft,
    busy,
    error: null,
    save: async (change) => {
      setDraft((prior) => previewAccessChange(prior, change));
      return true;
    },
  };
  const route = pages.at(-1);
  const go = (to: AccessDestination) => setPages((prev) => [...prev, to]);
  const back = () => setPages((prev) => prev.slice(0, -1));
  const plugin =
    route?.page === "plugin" ? draft.plugins.find((p) => p.pluginId === route.pluginId) : null;
  const title =
    route?.page === "apps"
      ? words.computerUse
      : route?.page === "files"
        ? words.filesTitle
        : route?.page === "plugins"
          ? words.plugins
          : (plugin?.name ?? current.name);
  const heading = useRef<HTMLSpanElement>(null);
  useLayoutEffect(() => {
    if (heading.current) heading.current.focus();
  }, [route]);
  const localApps = useCallback(
    (query: string, offset: number) =>
      bridge.computerUseSetupApps!({ query, offset, limit: 50, icons: true }),
    [bridge],
  );
  const id = useId();
  if (route)
    return (
      <SetupFrame
        stepKey={route.page}
        title={
          <span tabIndex={-1} ref={heading}>
            {title}
          </span>
        }
        description={route.page === "device" ? null : current.name}
        progress={progress}
        footer={
          <SetupFooter
            action={
              <button type="button" className="btn btn--primary" onClick={back}>
                {words.done}
              </button>
            }
          />
        }
      >
        {route.page === "device" ? (
          <DeviceRules editor={editor} device={current} setup={go} />
        ) : route.page === "apps" ? (
          <ComputerRules
            editor={editor}
            device={current}
            localApps={bridge.computerUseSetupApps ? localApps : undefined}
          />
        ) : route.page === "files" ? (
          <FileRules editor={editor} device={current} local mainName={mainName} />
        ) : route.page === "plugins" ? (
          <PluginRulesList setup={go} view={draft} deviceId={current.deviceId} />
        ) : plugin ? (
          <PluginRules plugin={plugin} editor={editor} setupDeviceId={current.deviceId} />
        ) : null}
      </SetupFrame>
    );
  return (
    <SetupFrame
      title={
        <span tabIndex={-1} ref={heading}>
          {page.title}
        </span>
      }
      description={page.note}
      progress={progress}
      stepKey="access"
      footer={
        <SetupFooter
          onBack={busy ? undefined : onBack}
          action={
            <button
              className="btn btn--primary"
              type="button"
              disabled={busy || !name.trim()}
              onClick={() =>
                onConfirm({
                  name: name.trim(),
                  access: setupEnrollmentAccess(current),
                  rules: draft,
                  notifications: notify,
                })
              }
            >
              {busy ? "Saving…" : page.confirm}
            </button>
          }
        />
      }
    >
      <label className="field">
        <span className="field__label">Name</span>
        <input
          className="text-input"
          value={name}
          maxLength={120}
          disabled={busy}
          onChange={(e) => setName(e.currentTarget.value)}
        />
      </label>
      <Choices
        title={words.deviceHeading}
        value={page.value}
        choices={page.choices}
        busy={busy}
        onPick={(c) => void editor.save(c.change)}
      />
      {page.customize ? (
        <button
          type="button"
          className="settings-link"
          disabled={busy}
          onClick={() => go({ page: "device", deviceId: current.deviceId })}
        >
          {page.customize}
        </button>
      ) : null}
      {page.agents ? <p className="setup-frame__note">{page.agents}</p> : null}
      <SetupList label="On this Mac">
        <SetupRow
          title="Notifications"
          detail="Tell you when your agent asks something or finishes"
          trailing={
            <SettingsSwitch
              label="Notifications"
              checked={notify}
              disabled={busy}
              onChange={setNotify}
            />
          }
        />
        <SetupRow
          title="Connect your Chrome"
          detail="Use sign-ins from the Chrome you already use."
          trailing={
            <button
              type="button"
              className="btn btn--small"
              disabled={busy}
              onClick={() => setChrome(true)}
            >
              Connect
            </button>
          }
        />
      </SetupList>
      {chrome ? (
        <Dialog
          labelledBy={id}
          title={<span id={id}>Connect your Chrome</span>}
          onClose={() => setChrome(false)}
          footer={
            <button className="btn" type="button" onClick={() => setChrome(false)}>
              Done
            </button>
          }
        >
          <AddChrome />
        </Dialog>
      ) : null}
      {notice}
      <SettingsError message={error} />
    </SetupFrame>
  );
}
