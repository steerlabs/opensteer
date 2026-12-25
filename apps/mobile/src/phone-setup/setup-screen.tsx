import {
  accessCopy as words,
  deviceFeatureView,
  previewAccessChange,
  setupAccessDraft,
  setupAccessView,
  type AccessDeviceView,
  type AccessView,
} from "@opensteer/client/access";
import { aiCompanies, aiCompanyNames, genericAiCompany } from "@opensteer/client/ai-sharing";
import type { HostClient, HostSnapshot } from "@opensteer/client/host";
import { useConnectedAgents } from "@opensteer/client/react";
import { createId, deviceFeatures, DeviceIdSchema } from "@opensteer/core";
import { useNavigation, usePreventRemove, type StaticScreenProps } from "@react-navigation/native";
import {
  useEffect,
  useEffectEvent,
  useLayoutEffect,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { Platform } from "react-native";
import { thisPhoneNoun } from "../computers/phone-noun.js";
import { useIphoneApps, useIphoneAppsState } from "../iphone-apps/context.js";
import { phoneNeedsUpdate } from "../iphone-apps/model.js";
import { usePhoneRemedy, withPhonePermissions } from "../iphone-apps/phone-features.js";
import { resetToDeployment } from "../navigation-ref.js";
import {
  choices,
  loadingAccess,
  note,
  useAccessRead,
  type AccessEditor,
} from "../screens/access-settings.js";
import { DeploymentGate, useAttachedHost } from "../screens/deployment-gate.js";
import { deviceSections, remedyRow } from "../screens/device-access-sections.js";
import { HostSettingsPage } from "../screens/host-settings-page.js";
import { NativeSettingsPage } from "../screens/native-settings-page.js";
import type {
  NativeSettingsRow as Row,
  NativeSettingsSection as Section,
} from "../screens/native-settings-page.types.js";
import { failureWords } from "../ui/client-feedback.js";
import { RowMarkIcon } from "../ui/integration-icon.js";
import { useHostValue } from "../ui/mobile-client-context.js";
import { useUpdateAction } from "../updates/use-app-updates.js";
import { enrollPhone } from "./enroll-phone.js";
import type { PhoneSetupProgress } from "./setup-file.js";
import { dismissPhoneSetup } from "./use-phone-setup.js";

export function SetUpPhoneScreen({
  route,
}: StaticScreenProps<{ readonly deploymentId: string }>): ReactNode {
  const { deploymentId } = route.params;
  const host = useAttachedHost(deploymentId);
  return host === null ? (
    <DeploymentGate deploymentId={deploymentId} />
  ) : (
    <SetUpPhone deploymentId={deploymentId} host={host} key={deploymentId} />
  );
}

interface Props {
  readonly deploymentId: string;
  readonly host: HostClient;
}

/** Its screen is set up from a computer, so setup offers what the phone's own app shares. */
const shared = Platform.OS === "ios" ? deviceFeatures.filter((kind) => kind !== "screen") : [];

const selectAiCompanies = (snapshot: HostSnapshot) => aiCompanyNames(aiCompanies(snapshot));

function SetUpPhone({ deploymentId, host }: Props): ReactNode {
  const controller = useIphoneApps();
  const { snapshot, phoneSetups } = useIphoneAppsState(controller);
  const navigation = useNavigation();
  const [deviceId] = useState(() => DeviceIdSchema.parse(createId("device")));
  const access = useAccessRead(host);
  const agents = useConnectedAgents(host);
  const [failure, setFailure] = useState<string | null>(null);
  const [added, setAdded] = useState<AccessDeviceView | null>(null);
  // Once it is added, the page is about the device it is.
  const title = added?.name ?? words.setupConfirm(false, thisPhoneNoun);
  useLayoutEffect(
    () => navigation.setOptions({ title, headerShown: true, headerBackVisible: false }),
    [navigation, title],
  );
  if (added)
    return <TurnOnFeatures device={added} onDone={() => resetToDeployment(deploymentId)} />;
  const status = [...access.status];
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
  const later: Section = {
    key: "later",
    title: "",
    rows: [
      {
        key: "later",
        kind: "button",
        label: "Not now",
        onPress: () =>
          void dismissPhoneSetup(controller, deploymentId)
            .then(() => navigation.goBack())
            .catch(() => setFailure("Couldn’t save setup. Try again.")),
      },
    ],
    ...(failure ? { footer: { text: failure, tone: "danger" } } : {}),
  };
  if (!phoneSetups || !access.view || !agents.connections)
    return (
      <HostSettingsPage
        deploymentId={deploymentId}
        host={host}
        read={false}
        sections={[...(status.length ? status : [loadingAccess()]), later]}
      />
    );
  const saved = phoneSetups[deploymentId];
  return (
    <SetupForm
      agents={agents.connections}
      deploymentId={deploymentId}
      draft={setupAccessDraft({
        deviceId,
        name: saved?.name ?? snapshot.deviceName,
        main: false,
        platform: Platform.OS === "android" ? "android" : "ios",
        features: shared,
      })}
      home={access.view.devices.find((device) => device.main)?.name ?? "your computer"}
      host={host}
      later={later}
      onAdded={(device) =>
        device.access !== "none" && device.features.some(({ decision }) => decision !== "refuse")
          ? setAdded(device)
          : resetToDeployment(deploymentId)
      }
      saved={saved?.rules ?? []}
      status={status}
    />
  );
}

function SetupForm({
  agents,
  deploymentId,
  draft,
  home,
  host,
  later,
  onAdded,
  saved,
  status,
}: Props & {
  readonly agents: Parameters<typeof setupAccessView>[2];
  readonly draft: AccessView;
  readonly home: string;
  readonly later: Section;
  readonly onAdded: (device: AccessDeviceView) => void;
  readonly saved: PhoneSetupProgress["rules"];
  readonly status: readonly Section[];
}): ReactNode {
  const controller = useIphoneApps();
  const outdated = phoneNeedsUpdate(useIphoneAppsState(controller).snapshot);
  const update = useUpdateAction();
  const companies = useHostValue(host, selectAiCompanies, genericAiCompany);
  const [view, setView] = useState(() => {
    const { deviceId } = draft.devices[0]!;
    // What was chosen before an interruption, on the device this draft names.
    return saved.reduce(
      (current, change) =>
        change.kind === "plugin" ? current : previewAccessChange(current, { ...change, deviceId }),
      draft,
    );
  });
  const [customizing, setCustomizing] = useState(false);
  const [failure, setFailure] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const running = useRef(false);
  usePreventRemove(busy, () => undefined);
  // Leaving is prevented until the screen has drawn that it is no longer busy, so it leaves after.
  const [enrolled, setEnrolled] = useState<AccessDeviceView | null>(null);
  const leave = useEffectEvent(onAdded);
  useEffect(() => {
    if (enrolled) leave(enrolled);
  }, [enrolled]);
  const device = view.devices[0]!;
  const setup = setupAccessView(device, home, agents);
  const editor: AccessEditor = {
    view,
    disabled: busy,
    save: (change) => setView((current) => previewAccessChange(current, change)),
  };
  const confirm = async (): Promise<void> => {
    if (running.current) return;
    running.current = true;
    setBusy(true);
    setFailure(null);
    const chosen = { ...device, name: device.name.trim() };
    let issue: string | null;
    try {
      issue = await enrollPhone({
        deploymentId,
        host,
        controller,
        home,
        noun: thisPhoneNoun,
        device: chosen,
      });
    } catch (error) {
      issue = failureWords(error, { label: "save setup", done: "saved" });
    }
    running.current = false;
    setBusy(false);
    if (issue === null) setEnrolled(chosen);
    else setFailure(issue);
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
            if (!busy)
              setView((current) => ({
                ...current,
                devices: [{ ...current.devices[0]!, name: name.slice(0, 120) }],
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
        ...choices(setup.choices, setup.value, busy, (choice) => editor.save(choice.change)),
        ...(setup.customize && device.features.length
          ? [
              {
                key: "customize",
                kind: "button" as const,
                label: setup.customize,
                opens: true,
                disabled: busy,
                onPress: () => setCustomizing(true),
              },
            ]
          : []),
      ],
      ...(setup.value === "none"
        ? {}
        : {
            footer: {
              text: [setup.agents, `What agents see is sent to ${home} and to ${companies}.`]
                .filter(Boolean)
                .join(" "),
            },
          }),
    },
    ...(failure ? [note("failure", failure, true)] : []),
    {
      key: "add",
      title: "",
      rows: [
        // Adding it again would only be refused again.
        outdated
          ? {
              key: "update",
              kind: "primary",
              label: update.label,
              disabled: update.busy,
              onPress: update.onPress,
            }
          : {
              key: "add",
              kind: "primary",
              label: busy ? "Adding…" : setup.confirm,
              disabled: busy || !!status.length || !device.name.trim(),
              onPress: () => void confirm(),
            },
      ],
    },
    ...(busy ? [] : [later]),
  ];
  const done = () => setCustomizing(false);
  return (
    <>
      <NativeSettingsPage sections={sections} />
      {customizing ? (
        <NativeSettingsPage
          sheet={{ title: device.name, onClose: done }}
          sections={[
            ...deviceSections(
              editor,
              device,
              () => undefined,
              {
                expanded: null,
                expand: () => undefined,
                cleared: { key: null, set: () => undefined },
              },
              { setup: true },
            ),
            {
              key: "done",
              title: "",
              rows: [{ key: "done", kind: "primary", label: words.done, onPress: done }],
            },
          ]}
        />
      ) : null}
    </>
  );
}

/** iOS asks about each on its own, from the person's tap, once the phone is added. */
function TurnOnFeatures(props: {
  readonly device: AccessDeviceView;
  readonly onDone: () => void;
}): ReactNode {
  const { snapshot } = useIphoneAppsState(useIphoneApps());
  const { failure, remedy } = usePhoneRemedy();
  const device = withPhonePermissions(props.device, snapshot.permissions);
  const rows = device.features.flatMap((feature): Row[] => {
    const row = deviceFeatureView(device, feature, { here: true });
    const { kind, icon, title, remedy: act } = row;
    if (row.decision === "refuse") return [];
    if (act) return [remedyRow(row, act, () => remedy(kind, act))];
    const lead = <RowMarkIcon mark={{ definitionId: icon, name: title }} size={28} />;
    return [{ key: kind, kind: "text", label: title, detail: row.detail ?? "On", lead }];
  });
  return (
    <NativeSettingsPage
      sections={[
        {
          key: "turn-on",
          title: words.deviceHeading,
          rows,
          footer: failure
            ? { text: failure, tone: "danger" }
            : { text: "Your iPhone asks you about each one. You can do this later in Devices." },
        },
        {
          key: "done",
          title: "",
          rows: [{ key: "done", kind: "primary", label: words.done, onPress: props.onDone }],
        },
      ]}
    />
  );
}
