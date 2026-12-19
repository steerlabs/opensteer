import {
  accessCopy as words,
  appPickerView,
  filesView,
  readAppPage,
} from "@opensteer/client/access";
import { devicePermissionsOf, type HostClient } from "@opensteer/client/host";
import { useDebouncedValue, useHostSelector } from "@opensteer/client/react";
import { useNavigation, type StaticScreenProps } from "@react-navigation/native";
import { useLayoutEffect, useState } from "react";
import { readLine, settingsFooter, useScreenRead } from "../ui/client-feedback.js";
import {
  loadingAccess,
  missingAccess,
  note,
  useAccessSettings,
  useOpenAccess,
} from "./access-settings.js";
import { useHereDeviceId } from "../computers/here-device.js";
import { appMenu, computerSections, fileSections } from "./device-access-sections.js";
import { devicePluginSections } from "./plugin-access-sections.js";
import { DeploymentGate, useAttachedHost } from "./deployment-gate.js";
import { NativeSettingsPage } from "./native-settings-page.js";
import type {
  NativeSettingsRow as Row,
  NativeSettingsSection as Section,
} from "./native-settings-page.types.js";

export type AccessPageParams = {
  readonly deploymentId: string;
  readonly destination: {
    page: "apps" | "files";
    deviceId: string;
    focus?: string | null;
  };
};
export function AccessScreen({ route }: StaticScreenProps<AccessPageParams>) {
  const host = useAttachedHost(route.params.deploymentId);
  return host ? (
    <AccessPage host={host} {...route.params} />
  ) : (
    <DeploymentGate deploymentId={route.params.deploymentId} />
  );
}

function AccessPage({ host, destination, deploymentId }: AccessPageParams & { host: HostClient }) {
  const navigation = useNavigation();
  const { deviceId, page } = destination;
  const { editor, status, available } = useAccessSettings(host, page + ":" + deviceId);
  const device = editor?.view.devices.find((d) => d.deviceId === deviceId);
  const [path, setPath] = useState<string | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const close = () => {
    setPath(null);
    setProblem(null);
  };
  const title = page === "apps" ? words.computerUse : words.filesTitle;
  useLayoutEffect(() => {
    navigation.setOptions({ title });
  }, [navigation, title]);
  const sections = [...status];
  if (!available) sections.push(note("update", words.update));
  else if (editor && !device) sections.push(missingAccess());
  if (!editor || !device) return <NativeSettingsPage sections={sections} />;
  sections.push(note("device", device.name));
  if (page === "apps")
    sections.push(
      ...computerSections(editor, device, () =>
        navigation.navigate("SettingsChooseApps", { deploymentId, deviceId }),
      ),
    );
  if (page === "files") sections.push(...fileSections(editor, device, () => setPath("")));
  const add = path === null ? null : filesView(device, undefined)?.add;
  const submit = () => {
    if (!add || path === null || editor.disabled) return;
    const checked = add.check(path);
    setProblem(checked.problem);
    if (checked.change) editor.save(checked.change, close);
  };
  return (
    <>
      <NativeSettingsPage sections={sections} />
      {add && path !== null ? (
        <NativeSettingsPage
          sheet={{ title: add.title, onClose: close }}
          sections={[
            {
              key: "path",
              title: words.on(device.name),
              rows: [
                {
                  key: "path",
                  kind: "input",
                  label: words.folderPath,
                  verbatim: true,
                  value: path,
                  onChange: (value) => {
                    setPath(value);
                    setProblem(null);
                  },
                  onSubmit: submit,
                },
              ],
              footer: problem
                ? { text: problem, tone: "danger" }
                : { text: "Enter the full path on this computer." },
            },
            ...status,
            {
              key: "add",
              title: "",
              rows: [
                {
                  kind: "primary",
                  key: "add",
                  label: add.title,
                  disabled: editor.disabled || !path.trim(),
                  onPress: submit,
                },
              ],
            },
          ]}
        />
      ) : null}
    </>
  );
}

type DeviceParams = { readonly deploymentId: string; readonly deviceId: string };
export function DevicePluginsScreen({ route }: StaticScreenProps<DeviceParams>) {
  const host = useAttachedHost(route.params.deploymentId);
  return host ? (
    <DevicePlugins host={host} key={route.params.deviceId} {...route.params} />
  ) : (
    <DeploymentGate deploymentId={route.params.deploymentId} />
  );
}

function DevicePlugins({ host, deploymentId, deviceId }: DeviceParams & { host: HostClient }) {
  const navigation = useNavigation();
  const open = useOpenAccess(deploymentId);
  const { editor, status, available } = useAccessSettings(host, "plugins:" + deviceId);
  const device = editor?.view.devices.find((d) => d.deviceId === deviceId);
  const here = useHereDeviceId(deploymentId);
  const machine = useHostSelector(host, (snapshot) =>
    snapshot.machines.find((entry) => entry.id === deviceId),
  );
  const [query, setQuery] = useState("");
  const sections = [...status];
  if (!available) sections.push(note("update", words.update));
  else if (editor && !device) sections.push(missingAccess());
  if (editor && device)
    sections.push(
      ...devicePluginSections(editor, device, open, query, {
        here,
        permissions: machine && devicePermissionsOf(machine),
      }),
      {
        key: "all",
        title: "",
        rows: [
          {
            kind: "button",
            key: "all",
            label: words.seePlugins,
            opens: true,
            onPress: () => navigation.navigate("SettingsPlugins", { deploymentId }),
          },
        ],
      },
    );
  return (
    <NativeSettingsPage
      search={{
        value: query,
        onChange: setQuery,
        prompt: "Search plugins",
        title: words.plugins,
        returnsTo: device?.name ?? "Device",
      }}
      sections={sections}
    />
  );
}

export function ChooseAppsScreen({ route }: StaticScreenProps<DeviceParams>) {
  const host = useAttachedHost(route.params.deploymentId);
  return host ? (
    <ChooseApps host={host} key={route.params.deviceId} {...route.params} />
  ) : (
    <DeploymentGate deploymentId={route.params.deploymentId} />
  );
}

function ChooseApps({ host, deviceId }: DeviceParams & { host: HostClient }) {
  const navigation = useNavigation();
  const { editor, status, available } = useAccessSettings(host, "choose:" + deviceId);
  const device = editor?.view.devices.find((d) => d.deviceId === deviceId);
  const [query, setQuery] = useState("");
  const search = useDebouncedValue(query.trim());
  // One page at a time keeps even very large app libraries bounded in native memory.
  const [offsets, setOffsets] = useState([0]);
  const offset = offsets.at(-1)!;
  const enabled = !!device?.apps && device.apps.rule !== "refuse" && device.access !== "none";
  const read = useScreenRead(host, {
    key: JSON.stringify(["apps", deviceId, search, offset]),
    label: "installed apps",
    read: enabled ? (signal) => readAppPage(host, device, search, offset, signal) : null,
  });
  const page = device && read.data ? appPickerView(device, read.data, search, offset) : null;
  const sections: Section[] = [...status];
  const footer = settingsFooter(readLine(read, read.refresh));
  if (!available) sections.push(note("update", words.update));
  else if (editor && !enabled)
    sections.push(
      device?.access === "none" ? note("off", words.disabled(device.name)) : missingAccess(),
    );
  else if (enabled) {
    if (footer) sections.push({ key: "read", title: "", rows: [], footer });
    if (page && editor && search === query.trim()) {
      const { nextOffset, unavailable } = page;
      const disabled = editor.disabled || !!read.issue;
      sections.push({
        key: "list",
        title: page.note,
        rows: [
          ...(unavailable
            ? [
                {
                  key: "unavailable",
                  kind: "text" as const,
                  label:
                    unavailable === "offline"
                      ? device.name + " is offline."
                      : "Apps aren’t available on " + device.name + " yet.",
                },
                {
                  key: "retry",
                  kind: "button" as const,
                  label: "Try again",
                  onPress: read.refresh,
                },
              ]
            : []),
          ...(page.empty ? [{ key: "empty", kind: "text" as const, label: page.empty }] : []),
          ...page.rows.map((row): Row =>
            page.selected
              ? {
                  key: row.key,
                  kind: "choice",
                  multiple: true,
                  label: row.title,
                  selected: row.checked,
                  disabled,
                  onPress: () => editor.save(row.change(row.checked ? null : "allow")),
                }
              : appMenu({ ...editor, disabled }, row),
          ),
        ],
      });
      if (offset || nextOffset !== null)
        sections.push({
          key: "pages",
          title: `${offset + 1}–${offset + page.rows.length} of ${page.total}`,
          rows: [
            ...(offset
              ? [
                  {
                    key: "previous",
                    kind: "button" as const,
                    label: "Previous apps",
                    onPress: () => setOffsets(offsets.slice(0, -1)),
                  },
                ]
              : []),
            ...(nextOffset !== null
              ? [
                  {
                    key: "next",
                    kind: "button" as const,
                    label: "Next apps",
                    onPress: () => setOffsets([...offsets, nextOffset]),
                  },
                ]
              : []),
          ],
        });
    } else if (!footer) sections.push(loadingAccess());
  }
  sections.push({
    key: "done",
    title: "",
    rows: [{ key: "done", kind: "primary", label: words.done, onPress: () => navigation.goBack() }],
  });
  return (
    <NativeSettingsPage
      search={{
        value: query,
        onChange: (value) => {
          setQuery(value);
          setOffsets([0]);
        },
        prompt: page?.total && !query ? page.placeholder : "Search apps",
        title: words.chooseApps,
        returnsTo: words.computerUse,
      }}
      sections={sections}
    />
  );
}
