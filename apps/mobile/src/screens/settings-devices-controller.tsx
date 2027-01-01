import { useCloudComputer, useUnreadableResources } from "@opensteer/client/react";
import { Sheet } from "../ui/sheet.js";
import { HostSettingsPage } from "./host-settings-page.js";
import { AddDeviceGuide, addDeviceGuideSections } from "./add-device-guide.js";
import { addSection } from "./add-section.js";
import {
  companyRefuses,
  mutationIdempotencyKey,
  signInsAfterSwitch,
  unwrapRpcResult,
  type HostClient,
  type HostSnapshot,
} from "@opensteer/client/host";
import { useNavigation } from "@react-navigation/native";
import { useLayoutEffect, useMemo, useState, type ReactNode } from "react";
import {
  selectHomeDeploymentId,
  selectHomeExposure,
  selectHomeKind,
  usePhoneHome,
} from "../computers/home-kind.js";
import { thisPhoneNoun } from "../computers/phone-noun.js";
import { useIphoneApps, useIphoneAppsState } from "../iphone-apps/context.js";
import { iphoneStatusLine, opensteerOn } from "../iphone-apps/model.js";
import { movePhoneHere } from "../phone-setup/move-phone-here.js";
import { headerActions } from "../navigation-header.js";
import {
  notDone,
  readLine,
  settingsFooter,
  useScreenAction,
  useScreenRead,
  failureWords,
} from "../ui/client-feedback.js";
import { useShowsLive } from "../ui/connection-live.js";
import { useMobileClient, useHostValue, useMobileState } from "../ui/mobile-client-context.js";
import { confirmDestructive } from "./confirm.js";
import { phoneLeavesWords } from "./phone-sign-out.js";
import {
  deviceListSections,
  phoneHere,
  type DeviceListRow,
  type PhoneHere,
} from "./devices-model.js";
import type { NativeSettingsRow, NativeSettingsSection } from "./native-settings-page.types.js";
import { selectMachinesLoaded } from "./device-page-model.js";
import { mainComputerRows } from "./main-computer-model.js";
import {
  besideSwitch,
  cloudComputerDeployments,
  mainComputerChangeCommand,
  mainComputerStopCommand,
  shouldOfferDeviceApps,
  type MainComputerSwitchView,
} from "@opensteer/client/computers";
import { useSettingsHost } from "./use-settings-host.js";
import { shareMacLink } from "./welcome-model.js";

const machineKinds = ["machine"] as const;
/** For the Cloud Computer that waits. */
const selectSignInsAfterSwitch = (snapshot: HostSnapshot) => signInsAfterSwitch(snapshot, null);

export function DevicesSettingsController(): ReactNode {
  const [adding, setAdding] = useState(false);
  const [failure, setFailure] = useState<string | null>(null);
  const navigation = useNavigation();
  const client = useMobileClient();
  const { rows, selection } = useMobileState();
  const views = useCloudComputer(client.cloudComputers ?? null).views;
  const cloudIds = useMemo(() => cloudComputerDeployments(views), [views]);
  const snapshot = useSettingsHost(selection.hostClient);
  const iphoneApps = useIphoneApps();
  const iphone = useIphoneAppsState(iphoneApps);
  const host = selection.hostClient;
  const machinesRead = useUnreadableResources(host, machineKinds);
  const machinesLoaded = useHostValue(host, selectMachinesLoaded, false);
  const live = useShowsLive(host?.connection ?? null);
  const deploymentId = selection.deploymentId;
  const sessions = useScreenRead(host, {
    key: "devices-sessions",
    label: "where you're signed in",
    read: host === null ? null : () => host.rpc["sessions.list"]({}).then(unwrapRpcResult),
    subscribeInvalidation: (listener) =>
      host === null ? () => {} : onMachinesChanged(host, listener),
  });
  const signOutDevice = useScreenAction(host, "device-session-sign-out", {
    label: "sign out that device",
    done: "signed out",
    happened: "that device was signed out",
    execute: (session: Parameters<typeof client.removeHostSession>[0]) =>
      client.removeHostSession(session),
    reconcile: async (session) => {
      if (host === null) return null;
      const listed = unwrapRpcResult(await host.rpc["sessions.list"]({})).sessions;
      return listed.some((row) => row.id === session.id)
        ? notDone("signed out")
        : { kind: "confirmed", value: undefined };
    },
  });
  const home = usePhoneHome({
    exposure: useHostValue(host, selectHomeExposure, undefined),
    homeKind: useHostValue(host, selectHomeKind, undefined),
    deploymentId: useHostValue(host, selectHomeDeploymentId, null),
  });
  const homeKind = home.kind;
  const environments = useHostValue(host, selectEnvironments, undefined);
  const offerApps = useHostValue(host, shouldOfferDeviceApps, null);
  if (adding && !offerApps) setAdding(false);
  const mainComputer = useHostValue(host, selectMainComputer, undefined);
  const signIns = useHostValue(host, selectSignInsAfterSwitch, null);
  const resumeRestore = useScreenAction(host, "main-computer-restore-resume", {
    label: "resume Opensteer",
    done: "resumed",
    happened: "Opensteer resumed",
    execute: (restoreId: string) =>
      host === null
        ? Promise.reject(new Error("No Opensteer is open."))
        : host.dispatch({
            type: "mainComputer.restore.resume",
            restoreId,
            idempotencyKey: mutationIdempotencyKey("main-computer-restore-resume"),
          }),
  });
  const switchTo = useScreenAction(host, "main-computer-change", {
    label: "switch",
    done: "switched",
    happened: "Opensteer started switching",
    execute: (target: NonNullable<MainComputerSwitchView["target"]>) =>
      host === null
        ? Promise.reject(new Error("No Opensteer is open."))
        : host.dispatch(mainComputerChangeCommand(target)),
  });
  const stop = useScreenAction(host, "main-computer-change-cancel", {
    label: "stop",
    done: "stopped",
    happened: "it stopped",
    execute: (stops: NonNullable<MainComputerSwitchView["stops"]>) =>
      host === null
        ? Promise.reject(new Error("No Opensteer is open."))
        : host.dispatch(mainComputerStopCommand(stops)),
  });
  const deploymentName = rows.find((row) => row.deploymentId === deploymentId)?.name ?? "";

  // A Home that takes no computer may still take a phone, and the guide says which.
  const refused = companyRefuses(snapshot?.company, "phones");
  useLayoutEffect(() => {
    navigation.setOptions(
      offerApps && refused === null
        ? headerActions({
            right: { icon: "plus", label: "Add a device", onPress: () => setAdding(true) },
          })
        : { headerRight: undefined, unstable_headerRightItems: undefined },
    );
  }, [navigation, offerApps, refused]);

  const here = useMemo(
    (): PhoneHere =>
      deploymentId === null
        ? { state: "none" }
        : phoneHere({
            deploymentId,
            iphone,
            deploymentName: (id) => rows.find((row) => row.deploymentId === id)?.name,
          }),
    [deploymentId, iphone, rows],
  );

  const sections = useMemo(
    () =>
      deviceListSections({
        machines: snapshot?.machines ?? [],
        sessions: sessions.data?.sessions ?? [],
        here,
        hereStatus: iphoneStatusLine(
          iphone.snapshot,
          opensteerOn(deploymentName),
          thisPhoneNoun,
          live,
        ),
        live,
        noun: thisPhoneNoun,
        home: homeKind,
        offerApps,
        environments,
        deploymentName,
      }),
    [
      deploymentName,
      environments,
      here,
      homeKind,
      iphone.snapshot,
      live,
      offerApps,
      sessions.data,
      snapshot?.machines,
    ],
  );
  const open = (row: DeviceListRow): void => {
    const opens = row.opens;
    if (opens === null || deploymentId === null) return;
    switch (opens.kind) {
      case "device":
        navigation.navigate("SettingsDeviceDetail", { deploymentId, machineId: opens.machineId });
        return;
      case "set-up":
        navigation.navigate("SetUpPhone", { deploymentId });
        return;
      case "use-here": {
        const elsewhere = opens.elsewhereName;
        const there = rows.find((candidate) => candidate.deploymentId === opens.elsewhere);
        // It leaves that Opensteer as any sign-out from one does.
        const leaving = iphoneApps.owner.leaving?.() ?? null;
        const leaves = phoneLeavesWords({
          name: elsewhere,
          phone:
            leaving?.deploymentId === opens.elsewhere && leaving.screen !== undefined
              ? { screen: leaving.screen }
              : {},
          agents: {
            computer: there?.name ?? elsewhere,
            cloud: cloudIds.has(opens.elsewhere),
            running: there?.status === "connected",
          },
        });
        confirmDestructive({
          title: `Use this ${thisPhoneNoun} here instead?`,
          message: `${leaves.detail} Then you set it up here.`,
          confirm: "Use it here",
          onConfirm: () => {
            setFailure(null);
            void movePhoneHere(client, opens.elsewhere, () =>
              navigation.navigate("SetUpPhone", { deploymentId }),
            ).catch((error: unknown) =>
              setFailure(
                failureWords(
                  error,
                  { label: `move this ${thisPhoneNoun}`, done: "moved" },
                  `This ${thisPhoneNoun} couldn't leave ${elsewhere}.`,
                ),
              ),
            );
          },
        });
        return;
      }
      case "session":
        confirmDestructive({
          title: `Sign out ${row.title}?`,
          message: "It loses access to this Opensteer.",
          confirm: "Sign out",
          onConfirm: () => {
            setFailure(null);
            void signOutDevice.run(opens.session).then((outcome) => {
              if (outcome.kind === "confirmed") sessions.refresh();
            });
          },
        });
        return;
    }
  };

  const answer =
    failure === null
      ? settingsFooter(resumeRestore.line ?? signOutDevice.line ?? stop.line ?? switchTo.line)
      : { text: failure, tone: "danger" as const };
  const missing = settingsFooter(readLine(sessions, sessions.refresh));
  // Devices that could not be read are said so, with Try again, never listed empty or stale.
  const unreadableDevices: NativeSettingsSection[] = machinesRead.unreadable
    ? [
        {
          key: "devices-unreadable",
          title: "",
          rows: [],
          footer: {
            text: machinesRead.held
              ? "Couldn't refresh your devices. Showing what was last loaded."
              : "Couldn't load your devices.",
            tone: "danger",
            link: { label: "Try again", onPress: machinesRead.retry },
          },
        },
      ]
    : [];
  const nativeSections: NativeSettingsSection[] = [
    ...(answer === undefined ? [] : [{ key: "failure", title: "", rows: [], footer: answer }]),
    // The bar's plus has no room for a reason, so a row stands for it.
    ...(!offerApps || refused === null
      ? []
      : [
          addSection(
            {
              key: "add",
              title: "",
              rows: [{ key: "add", kind: "button", label: "Add a device", onPress: () => {} }],
            },
            refused,
          ),
        ]),
    ...unreadableDevices,
    // Held devices stay with their controls, under the error.
    ...(machinesRead.unreadable && !machinesRead.held ? [] : sections).map((section) => ({
      key: section.key,
      title: section.title,
      ...(section.footer === null ? {} : { footer: { text: section.footer } }),
      rows: section.rows.flatMap((row): NativeSettingsRow[] => [
        // The computer's name can come before its devices, when its row would open nothing yet.
        section.key === "main" && row.opens === null && !machinesLoaded
          ? { key: row.key, kind: "placeholder" as const, label: "Not loaded yet" }
          : {
              key: row.key,
              kind: "button" as const,
              label: row.title,
              ...(row.detail ? { detail: row.detail } : {}),
              symbol: row.symbol,
              ...(row.tone ? { tone: row.tone } : {}),
              opens:
                row.opens !== null && row.opens.kind !== "use-here" && row.opens.kind !== "session",
              onPress: () => open(row),
            },
        ...(row.opens?.kind === "use-here"
          ? [
              {
                key: `${row.key}:use-here`,
                kind: "button" as const,
                label: "Use it here instead",
                onPress: () => open(row),
              },
            ]
          : []),
      ]),
    })),
    ...(sessions.data === null
      ? [
          {
            key: "signed-in-waiting",
            title: "Also signed in",
            rows: missing
              ? []
              : [0, 1, 2].map((index) => ({
                  key: `placeholder:${index}`,
                  kind: "placeholder" as const,
                  label: "Not loaded yet",
                })),
            ...(missing ? { footer: missing } : {}),
          },
        ]
      : []),
  ];
  // The main computer's own rows, with the one Opensteer can switch to.
  const shownSections = nativeSections.map((section) =>
    section.key === "main" && section.rows[0]
      ? {
          ...section,
          rows: mainComputerRows({
            account: { deploymentId, computers: views?.computers, machines: snapshot?.machines },
            status: mainComputer,
            computer: section.rows[0],
            signIns,
            live,
            onSwitch: (target) => void switchTo.run(target),
            onStop: (stops) => void stop.run(stops),
            onResume: (id) => void resumeRestore.run(id),
          }),
        }
      : { ...section, rows: besideSwitch(mainComputer, section.rows, (row) => row.label) },
  );
  return (
    <>
      {/* Drawn only for an attached Home (`settings-home.tsx`). */}
      {host === null || deploymentId === null ? null : (
        <HostSettingsPage
          deploymentId={deploymentId}
          host={host}
          read={machinesLoaded}
          sections={shownSections}
        />
      )}
      {!offerApps ? null : (
        <Sheet open={adding} title="Add a device" onClose={() => setAdding(false)}>
          <AddDeviceGuide
            sections={addDeviceGuideSections({
              refused,
              mac: {
                refused: companyRefuses(snapshot?.company, "computers"),
                portalOrigin:
                  selection.hostClient?.getSnapshot().identityConfig?.portalOrigin ?? null,
                publicOrigin:
                  homeKind.kind === "server"
                    ? (selection.hostClient?.getSnapshot().identityConfig?.publicOrigin ?? null)
                    : null,
                onShareLink: shareMacLink,
              },
            })}
          />
        </Sheet>
      )}
    </>
  );
}

const selectMainComputer = (snapshot: HostSnapshot) => snapshot.mainComputer;
const selectEnvironments = (snapshot: HostSnapshot) => snapshot.environments;

/** Calls `listener` when the Host's list of computers moves; their sessions and plugins move with it. */
function onMachinesChanged(host: HostClient, listener: () => void): () => void {
  let revision = host.getSnapshot().machineRevision;
  return host.subscribe(() => {
    const next = host.getSnapshot().machineRevision;
    if (next === revision) return;
    revision = next;
    listener();
  });
}
