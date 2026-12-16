import {
  accessCopy as words,
  previewAccessChange,
  setupAccessDraft,
  setupAccessView,
  type AccessChange,
  type AccessDestination,
  type AccessView,
} from "@opensteer/client/access";
import { unwrapRpcResult, type HostClient } from "@opensteer/client/host";
import { useConnectedAgents } from "@opensteer/client/react";
import { createId, DeviceIdSchema } from "@opensteer/core";
import { useNavigation, usePreventRemove } from "@react-navigation/native";
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { Platform } from "react-native";
import { thisPhoneNoun } from "../computers/phone-noun.js";
import { useIphoneApps, useIphoneAppsState } from "../iphone-apps/context.js";
import { iphonePermissionOf } from "../iphone-apps/controller.js";
import { iphoneAppIds, iphoneDisclosure } from "../iphone-apps/model.js";
import { resetToDeployment } from "../navigation-ref.js";
import {
  choices,
  loadingAccess,
  note,
  useAccessRead,
  type AccessEditor,
} from "../screens/access-settings.js";
import { deviceSections } from "../screens/device-access-sections.js";
import { NativeSettingsPage } from "../screens/native-settings-page.js";
import type { NativeSettingsSection as Section } from "../screens/native-settings-page.types.js";
import { pluginListSection, pluginSections } from "../screens/plugin-access-sections.js";
import { failureWords, readLine, settingsFooter, useScreenRead } from "../ui/client-feedback.js";
import { dismissPhoneSetup } from "./use-phone-setup.js";
import { enrollPhone } from "./enroll-phone.js";

type Props = { deploymentId: string; host: HostClient };
export function AccessPhoneSetup(props: Props) {
  const { host, deploymentId } = props;
  const controller = useIphoneApps();
  const { snapshot, phoneSetups } = useIphoneAppsState(controller);
  const navigation = useNavigation();
  const [id] = useState(() => DeviceIdSchema.parse(createId("device")));
  const access = useAccessRead(host);
  const agents = useConnectedAgents(host);
  const platform = Platform.OS === "android" ? "android" : "ios";
  const catalog = useScreenRead(host, {
    key: "phone-setup-plugins",
    label: "plugins",
    read:
      platform === "ios"
        ? async (signal) =>
            unwrapRpcResult(await host.rpc["integration.platform.get"]({}, { signal })).catalog
        : null,
  });
  const status = [...access.status];
  const footer = settingsFooter(readLine(catalog, catalog.refresh));
  if (footer) status.push({ key: "plugins", title: "", rows: [], footer });
  if (agents.readFailed)
    status.push({
      key: "agents",
      title: "",
      rows: [],
      footer: {
        text: "Couldn’t read your connected agents.",
        link: { label: "Try again", onPress: () => void agents.refresh?.() },
      },
    });
  const [failure, setFailure] = useState<string | null>(null);
  const defer = () =>
    void dismissPhoneSetup(controller, deploymentId)
      .then(() => navigation.goBack())
      .catch(() => setFailure("Couldn’t save setup. Try again."));
  const title = words.setupConfirm(false, thisPhoneNoun);
  useLayoutEffect(
    () => navigation.setOptions({ title, headerShown: true, headerBackVisible: false }),
    [navigation, title],
  );
  const later: Section = {
    key: "later",
    title: "",
    rows: [{ key: "later", kind: "button", label: "Not now", onPress: defer }],
    ...(failure ? { footer: { text: failure, tone: "danger" } } : {}),
  };
  if (!phoneSetups || !access.view || !agents.connections || (platform === "ios" && !catalog.data))
    return (
      <NativeSettingsPage sections={[...(status.length ? status : [loadingAccess()]), later]} />
    );
  const saved = phoneSetups[deploymentId];
  const home = access.view.devices.find((d) => d.main)?.name ?? "your main computer";
  const draft = setupAccessDraft({
    deviceId: id,
    name: saved?.draft.name ?? snapshot.deviceName,
    main: false,
    platform,
    plugins:
      platform === "android"
        ? []
        : iphoneAppIds.flatMap((pluginId) => {
            if (iphonePermissionOf(snapshot, pluginId) === null) return [];
            const definition = catalog.data?.find(
              (entry) => entry.definition.id === pluginId,
            )?.definition;
            if (!definition?.computerApp) return [];
            const listed = access.view?.plugins.find(
              (p) => p.fromDevice && p.pluginId === pluginId,
            );
            return [
              {
                pluginId,
                name: definition.name,
                icon: definition.icon ?? null,
                tools: definition.computerApp.operations.map((operation) => ({
                  name: operation.name,
                  readOnly: operation.effect === "read",
                  title:
                    listed?.tools?.find((t) => t.name === operation.name)?.title ??
                    operation.name.replaceAll("_", " ").replace(/^./u, (c) => c.toUpperCase()),
                })),
              },
            ];
          }),
  });
  return (
    <SetupForm
      {...props}
      home={home}
      draft={draft}
      saved={saved?.rules}
      status={status}
      agents={agents.connections}
      later={later}
    />
  );
}

function SetupForm({
  host,
  deploymentId,
  draft,
  saved,
  home,
  agents,
  later,
  status,
}: Props & {
  draft: AccessView;
  saved: AccessChange[] | undefined;
  home: string;
  agents: Parameters<typeof setupAccessView>[2];
  later: Section;
  status: Section[];
}) {
  const controller = useIphoneApps();
  // A capability that disappeared since a partial setup must not silently
  // lose its saved restriction when the rest of the draft is enabled.
  const missing = saved?.some(
    (change) =>
      change.kind === "plugin" && !draft.plugins.some((p) => p.pluginId === change.pluginId),
  );
  const [view, setView] = useState(() => {
    const deviceId = draft.devices[0]!.deviceId;
    return (saved ?? []).reduce(
      (current, change) =>
        previewAccessChange(
          current,
          change.kind === "plugin"
            ? { ...change, source: { kind: "device", deviceId } }
            : { ...change, deviceId },
        ),
      draft,
    );
  });
  const [stack, setStack] = useState<AccessDestination[]>([]);
  const [expanded, expand] = useState<string | null>();
  const [failure, setFailure] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const running = useRef(false);
  const [added, setAdded] = useState(false);
  const device = view.devices[0]!;
  const setup = setupAccessView(device, home, agents);
  const destination = stack.at(-1);
  const open = (next: AccessDestination) => {
    expand(undefined);
    setStack([...stack, next]);
  };
  const close = () => setStack([]);
  const back = () => setStack(stack.slice(0, -1));
  usePreventRemove(busy || !!destination, () => {
    if (!busy) back();
  });
  // Remove the navigation guard before resetting the stack.
  useEffect(() => {
    if (added) resetToDeployment(deploymentId);
  }, [added, deploymentId]);
  const editor: AccessEditor = {
    view,
    disabled: busy,
    save: (change) => setView((current) => previewAccessChange(current, change)),
  };
  const confirm = async () => {
    if (running.current || status.length || added || missing || !device.name.trim()) return;
    running.current = true;
    setBusy(true);
    setFailure(null);
    try {
      const issue = await enrollPhone({
        deploymentId,
        host,
        controller,
        home,
        noun: thisPhoneNoun,
        view: { ...view, devices: [{ ...device, name: device.name.trim() }] },
      });
      if (issue) setFailure(issue);
      else setAdded(true);
    } catch (error) {
      setFailure(failureWords(error, { label: "save setup", done: "saved" }));
    } finally {
      running.current = false;
      setBusy(false);
    }
  };
  const sections: Section[] = [
    ...status,
    {
      key: "name",
      title: "",
      rows: [
        {
          key: "name",
          kind: "input",
          label: "Name",
          value: device.name,
          onChange: (name) => {
            if (busy) return;
            setView((v) => ({
              ...v,
              devices: [{ ...v.devices[0]!, name: name.slice(0, 120) }],
              plugins: v.plugins.map((p) => ({
                ...p,
                sources: p.sources.map((s) => ({ ...s, name: name.slice(0, 120) })),
              })),
            }));
          },
        },
      ],
      footer: { text: setup.note },
    },
    {
      key: "preset",
      title: words.deviceHeading,
      rows: [
        ...choices(setup.choices, setup.value, busy, (c) => editor.save(c.change)),
        ...(setup.customize
          ? [
              {
                key: "customize",
                kind: "button" as const,
                label: setup.customize,
                opens: true,
                disabled: busy,
                onPress: () => open({ page: "device", deviceId: device.deviceId }),
              },
            ]
          : []),
      ],
      ...(setup.value === "none"
        ? {}
        : { footer: { text: [setup.agents, iphoneDisclosure(home)].filter(Boolean).join(" ") } }),
    },
    ...(missing
      ? [
          note(
            "missing",
            "A plugin from your saved setup is unavailable. Try again when it’s available.",
            true,
          ),
        ]
      : []),
    ...(failure ? [note("failure", failure, true)] : []),
    {
      key: "add",
      title: "",
      rows: [
        {
          key: "add",
          kind: "primary",
          label: busy ? "Adding…" : setup.confirm,
          disabled: busy || added || !!missing || !!status.length || !device.name.trim(),
          onPress: () => void confirm(),
        },
      ],
    },
    ...(busy ? [] : [later]),
  ];
  let title = device.name;
  let custom: Section[] = [];
  if (destination?.page === "device")
    custom = deviceSections(editor, device, open, { setup: true });
  if (destination?.page === "plugins") {
    title = words.plugins;
    custom = [pluginListSection(view, open, device.deviceId)];
  }
  if (destination?.page === "plugin") {
    const plugin = view.plugins.find((p) => p.pluginId === destination.pluginId);
    if (plugin) {
      title = plugin.name;
      custom = pluginSections(editor, plugin, open, {
        setupDeviceId: device.deviceId,
        expanded,
        expand,
      });
    }
  }
  return (
    <>
      <NativeSettingsPage sections={sections} />
      {destination ? (
        <NativeSettingsPage
          sheet={{ title, onClose: close }}
          sections={[
            ...custom,
            {
              key: "done",
              title: "",
              rows: [{ key: "done", kind: "primary", label: words.done, onPress: back }],
            },
          ]}
        />
      ) : null}
    </>
  );
}
