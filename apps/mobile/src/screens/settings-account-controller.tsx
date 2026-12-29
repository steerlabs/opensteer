import { unwrapRpcResult, type MessageOutboxReview } from "@opensteer/client/host";
import { useClientRead, usePersonalRemoteAccess, useRemoteAccess } from "@opensteer/client/react";
import { createClientRead } from "@opensteer/client/reads";
import { sessionActivityLine, settingsSessionRows } from "@opensteer/client/settings";
import type { AuthSessionSummary } from "@opensteer/core";
import {
  cloudComputerEntryDetail,
  cloudWords,
  isSeparateSignIn,
  hostsDeployment,
} from "@opensteer/client/computers";
import { useNavigation } from "@react-navigation/native";
import { useCallback, useMemo, useRef, useState, type ReactNode } from "react";
import { Alert, Linking } from "react-native";
import { phoneOffersCloudComputer } from "../computers/cloud-computer-offer.js";
import { mobileRemoteAccessPort } from "../client/remote-access-port.js";
import {
  notDone,
  readLine,
  settingsFooter,
  useScreenAction,
  failureWords,
} from "../ui/client-feedback.js";
import { useMobileClient, useMobileState } from "../ui/mobile-client-context.js";
import { exportSection } from "./main-computer-model.js";
import { useMobileNotifications } from "../ui/notifications-context.js";
import { NativeSettingsPage } from "./native-settings-page.js";
import type { NativeSettingsRow, NativeSettingsSection } from "./native-settings-page.types.js";
import { useOptionalIphoneApps } from "../iphone-apps/context.js";
import { useCloudComputerIds } from "./cloud-computer-ids.js";
import {
  confirmPhoneLeaves,
  signOutOfAccount,
  thisPhoneThere,
  type PhoneAgents,
} from "./phone-sign-out.js";
import { accountSettingsModel } from "./settings-model.js";
import { remoteAccessSections, type RemoteAccessRowAction } from "./settings-remote-access.js";
import { homeAccountLinkSections, useHomeAccountLink } from "./settings-home-account-link.js";
import { useSettingsHost } from "./use-settings-host.js";
import { usePhoneHome } from "../computers/home-kind.js";
import { thisPhoneNoun } from "../computers/phone-noun.js";
import { isAddress } from "../ui/address-words.js";

/** Account: who you are, using this computer from anywhere, and where you're signed in. */
export function AccountSettingsController(props: { readonly sessionId?: string } = {}): ReactNode {
  const [revision, setRevision] = useState(0);
  return (
    <AccountSettingsContent
      key={revision}
      {...props}
      onReload={() => setRevision((value) => value + 1)}
    />
  );
}

function AccountSettingsContent(props: {
  readonly sessionId?: string;
  readonly onReload: () => void;
}): ReactNode {
  const navigation = useNavigation();
  const client = useMobileClient();
  const notifications = useMobileNotifications();
  const { account, rows, selection } = useMobileState();
  const host = selection.hostClient;
  const snapshot = useSettingsHost(host);
  // A Home on its own server has no Remote access: its Account link has its own card.
  const networked = snapshot?.identityConfig?.exposure === "networked";
  const home = usePhoneHome({
    exposure: snapshot?.identityConfig?.exposure,
    homeKind: snapshot?.identityConfig?.homeKind,
    deploymentId: selection.deploymentId,
  });
  const iphoneApps = useOptionalIphoneApps();
  const cloudIds = useCloudComputerIds();
  const homeLink = useHomeAccountLink(snapshot !== null ? host : null, networked);
  const remote = usePersonalRemoteAccess(snapshot !== null && !networked ? host : null);
  const sessionsRead = useMemo(
    () =>
      host === null
        ? null
        : createClientRead(host, {
            key: "auth-sessions",
            label: "where you're signed in",
            read: async () => unwrapRpcResult(await host.rpc["sessions.list"]({})).sessions,
          }),
    [host],
  );
  const sessionsState = useClientRead(sessionsRead);
  // Ending the main computer's login leaves the computer in place.
  const mainId = snapshot?.machines.find(hostsDeployment)?.id;
  const sessions =
    sessionsState.data === null
      ? null
      : settingsSessionRows(
          sessionsState.data.filter((session) => isSeparateSignIn(session, mainId)),
        );
  const addedDevice = (session: AuthSessionSummary) =>
    !session.leftBehind && !isSeparateSignIn(session, mainId);
  const hasDevices = sessionsState.data?.some(addedDevice);
  const manageDevices: NativeSettingsRow = {
    key: "devices",
    kind: "button",
    label: "Manage devices",
    opens: true,
    onPress: () => {
      if (selection.deploymentId)
        navigation.navigate("SettingsDevices", { deploymentId: selection.deploymentId });
    },
  };
  const sessionsLine = settingsFooter(readLine(sessionsState, sessionsState.refresh));
  const signOutDevice = useScreenAction(host, `session-sign-out:${props.sessionId ?? "list"}`, {
    label: "sign out that device",
    done: "signed out",
    happened: "that device was signed out",
    execute: ({
      session,
      review,
    }: {
      session: AuthSessionSummary;
      review?: MessageOutboxReview | null;
    }) => client.removeHostSession(session, review),
    reconcile: async ({ session }) => {
      await sessionsRead?.refresh();
      const listed = sessionsRead?.getSnapshot().data;
      if (!listed) return null;
      return listed.some((row) => row.id === session.id)
        ? notDone("signed out")
        : { kind: "confirmed", value: undefined };
    },
  });
  const removing = signOutDevice.running;
  const sessionsFooter = settingsFooter(signOutDevice.line) ?? sessionsLine;
  const [accountError, setAccountError] = useState<string | null>(null);
  const [accountWorking, setAccountWorking] = useState(false);
  const accountInFlight = useRef(false);
  const computerName = snapshot?.identityConfig?.deployment.name ?? null;
  const computer = computerName ?? "This computer";
  const port = useMemo(() => mobileRemoteAccessPort(client), [client]);
  const remoteAccess = useRemoteAccess({
    computerName,
    hostClient: snapshot !== null ? host : null,
    link: null,
    port,
    remote,
    signedIn: account.account.identity !== null,
  });

  const runAccount = useCallback((operation: () => Promise<void>, fallback: string) => {
    if (accountInFlight.current) return;
    accountInFlight.current = true;
    setAccountError(null);
    setAccountWorking(true);
    void operation()
      .catch((error: unknown) =>
        setAccountError(failureWords(error, { label: "finish that" }, fallback)),
      )
      .finally(() => {
        accountInFlight.current = false;
        setAccountWorking(false);
      });
  }, []);

  const selectedRow = rows.find((row) => row.deploymentId === selection.deploymentId) ?? null;
  const opensteerName = computerName ?? selectedRow?.name ?? null;
  // The agents are on the computer this Opensteer runs on: running while this phone is connected
  // to it, and waiting there otherwise.
  const agents: PhoneAgents =
    opensteerName === null
      ? null
      : {
          computer: opensteerName,
          cloud: home.kind.kind === "cloud",
          running: selectedRow?.status === "connected",
        };

  const signOutAccount = () =>
    signOutOfAccount({ client, notifications, cloudIds }, (signOut) =>
      runAccount(signOut, "Sign-out didn’t finish. Try again while this phone is online."),
    );

  const sessionEffect = (session: AuthSessionSummary) =>
    session.deviceId && session.deviceId === mainId
      ? "This ends only the selected sign-in. The computer stays in Devices."
      : `This ends the sign-in to ${computer}.`;

  const signOutSession = (session: AuthSessionSummary) => {
    const signOut = (review: MessageOutboxReview | null = null) => {
      if (removing) return;
      void signOutDevice.run({ session, review }).then((outcome) => {
        if (outcome.kind !== "confirmed") return;
        sessionsRead?.invalidate();
        if (props.sessionId !== undefined) navigation.goBack();
      });
    };
    // This phone's own session: it leaves this Opensteer, in the words every such place uses.
    if (session.current) {
      confirmPhoneLeaves(
        {
          name: opensteerName ?? "Opensteer",
          phone:
            selection.deploymentId === null
              ? null
              : thisPhoneThere(
                  iphoneApps?.getState().snapshot.enrollment,
                  selection.deploymentId,
                  host?.getSnapshot(),
                ),
          agents,
          client,
          deploymentId: selection.deploymentId,
        },
        signOut,
      );
      return;
    }
    Alert.alert(`Sign out ${session.deviceLabel}?`, sessionEffect(session), [
      { text: "Cancel", style: "cancel" },
      { text: "Sign out", style: "destructive", onPress: signOut },
    ]);
  };

  const confirm = (title: string, detail: string, label: string, run: () => void) =>
    Alert.alert(title, detail, [
      { text: "Cancel", style: "cancel" },
      { text: label, style: "destructive", onPress: run },
    ]);

  const act = (row: RemoteAccessRowAction) => {
    if (row.kind === "reload") {
      props.onReload();
      return;
    }
    const { action } = row;
    if (action.confirm === null) remoteAccess.act(action.id);
    else
      confirm(`${action.label}?`, action.confirm, action.label, () => remoteAccess.act(action.id));
  };

  const accountModel = accountSettingsModel(account.account, accountWorking);
  const sessionRow = (session: AuthSessionSummary): NativeSettingsRow => ({
    key: session.id,
    kind: "button",
    label: session.deviceLabel,
    detail: sessionActivityLine(session, new Date()),
    opens: true,
    disabled: removing,
    onPress: () => {
      if (selection.deploymentId)
        navigation.navigate("SettingsSessionDetail", {
          deploymentId: selection.deploymentId,
          sessionId: session.id,
        });
    },
    actions: [{ label: "Sign out", destructive: true, onPress: () => signOutSession(session) }],
  });

  const sections: NativeSettingsSection[] = [];
  if (props.sessionId !== undefined) {
    const session = sessions?.find((row) => row.id === props.sessionId);
    const device = sessionsState.data?.find(
      (item) => item.id === props.sessionId && addedDevice(item),
    );
    sections.push(
      session === undefined
        ? {
            key: "session",
            title: "",
            rows: [
              sessions === null
                ? { key: "missing", kind: "placeholder", label: "Not loaded yet" }
                : device
                  ? { ...manageDevices, detail: `${device.deviceLabel} is signed in as a device.` }
                  : { key: "missing", kind: "text", label: "This sign-in is no longer listed." },
            ],
            ...(sessionsLine ? { footer: sessionsLine } : {}),
          }
        : {
            key: "session",
            title: "",
            rows: [
              {
                key: "device",
                kind: "text",
                label: session.deviceLabel,
                detail: sessionActivityLine(session, new Date()),
              },
              {
                key: "sign-out",
                kind: "button",
                label: "Sign out",
                destructive: true,
                disabled: removing,
                onPress: () => signOutSession(session),
              },
            ],
            footer: sessionsFooter ?? {
              text: session.current
                ? // It stays listed with Sign in, as the sign-out words say.
                  `Signing out here signs this ${thisPhoneNoun} out of ${computerName ?? "this computer"}. ${computer} stays in your list to sign in again.`
                : sessionEffect(session),
            },
          },
    );
    return <NativeSettingsPage sections={sections} />;
  }

  // The person's name first: what their agent calls them.
  const owner = host?.getSnapshot().ownerProfile ?? null;
  if (owner !== null)
    sections.push({
      key: "name",
      title: "",
      rows: [
        {
          key: "name",
          kind: "button",
          label: owner.name ?? "Add your name",
          detail: owner.accountBacked
            ? "Your name · kept with your Opensteer account"
            : "Your name · stays on your computer",
          opens: true,
          onPress: () => navigation.navigate("YourName", { target: "owner" }),
        },
      ],
    });
  if (accountModel !== null) {
    const signedIn = accountModel.action?.kind === "sign-out";
    sections.push({
      key: "account",
      title: "",
      rows: [
        {
          key: "identity",
          kind: "text",
          label: signedIn ? accountModel.title : "Not signed in",
          detail: signedIn ? "Opensteer account" : "Sign in to reach your computers",
          // The account's email, the same value the welcome draws: never hyphenated.
          ...(signedIn && isAddress(accountModel.title) ? { addressIn: "label" as const } : {}),
          ...(accountModel.initial === null ? {} : { initial: accountModel.initial }),
        },
        ...(!signedIn && accountModel.action
          ? [
              {
                key: "sign-in",
                kind: "button" as const,
                label: accountModel.action.label,
                disabled: accountModel.action.disabled,
                onPress: () =>
                  runAccount(
                    () => client.signInAccount(),
                    "Sign-in wasn’t finished. Try again and approve it in your browser.",
                  ),
              },
            ]
          : []),
      ],
      ...(accountError ? { footer: { text: accountError, tone: "danger" as const } } : {}),
    });
  }
  if (host) sections.push(exportSection());
  if (homeLink)
    sections.push(
      ...homeAccountLinkSections(homeLink.state, {
        link: () => void homeLink.client.link(() => client.linkSelectedPersonalAccount()),
        unlink: () => void homeLink.client.unlink(),
        confirm: (question, proceed) =>
          Alert.alert(question, undefined, [
            { style: "cancel", text: "Cancel" },
            { style: "destructive", text: "Remove", onPress: proceed },
          ]),
      }),
    );
  else if (host && snapshot !== null)
    sections.push(
      ...remoteAccessSections(
        {
          view: remoteAccess.view,
          computer,
        },
        act,
      ),
    );
  if (phoneOffersCloudComputer || home.kind.kind === "cloud")
    sections.push({
      key: "cloud-computer",
      title: "",
      rows: [
        {
          key: "cloud-computer",
          kind: "button",
          label: cloudWords("cloud.entry.title"),
          detail: cloudComputerEntryDetail(home.kind.kind),
          symbol: "cloud",
          opens: true,
          onPress: () => navigation.navigate("CloudComputer"),
        },
      ],
    });
  if (host && (sessions === null || sessions.length > 0 || hasDevices))
    sections.push({
      key: "sessions",
      title: "Where you’re signed in",
      rows:
        sessions === null
          ? sessionsLine
            ? []
            : [0, 1, 2].map((index) => ({
                key: `placeholder:${index}`,
                kind: "placeholder" as const,
                label: "Not loaded yet",
              }))
          : [...sessions.map(sessionRow), ...(hasDevices ? [manageDevices] : [])],
      ...(sessionsFooter ? { footer: sessionsFooter } : {}),
    });
  if (accountModel?.action?.kind === "sign-out")
    sections.push({
      key: "account-actions",
      title: "",
      rows: [
        {
          // Signing out deletes nothing: only Delete Account is red.
          key: "account-sign-out",
          kind: "button",
          label: accountWorking ? "Signing out…" : "Sign out",
          disabled: accountModel.action.disabled,
          onPress: signOutAccount,
        },
        ...(client.portalOrigin
          ? [
              {
                key: "account-delete",
                kind: "button" as const,
                label: "Delete Account…",
                destructive: true,
                onPress: () => void Linking.openURL(`${client.portalOrigin}/account/delete`),
              },
            ]
          : []),
      ],
    });

  return <NativeSettingsPage sections={sections} />;
}
