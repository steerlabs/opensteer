import type { HostSnapshot } from "@opensteer/client/host";
import { deviceWords } from "@opensteer/client/computers";
import { StackActions, useNavigation, type StaticScreenProps } from "@react-navigation/native";
import { useCallback, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { Alert } from "react-native";
import { PersonAvatar } from "../account/person-avatar.js";
import { shellPerson, type ShellPerson } from "../account/shell-person.js";
import { thisPhoneNoun } from "../computers/phone-noun.js";
import { failureWords } from "../ui/client-feedback.js";
import { useHostValue, useMobileClient, useMobileState } from "../ui/mobile-client-context.js";
import { useOptionalMobileNotifications } from "../ui/notifications-context.js";
import { useAttachedHost } from "./deployment-gate.js";
import { deploymentsTitle } from "./deployments-title.js";
import { NativeSettingsPage } from "./native-settings-page.js";
import type { NativeSettingsRow, NativeSettingsSection } from "./native-settings-page.types.js";
import { signOutAccountInOrder } from "./settings-model.js";

export type DeploymentScreenProps = StaticScreenProps<{ readonly deploymentId: string }>;

/** Where a row of the Account screen leads; every row pushes a page. */
export type AccountDestination =
  | { readonly name: "Deployments" }
  | { readonly name: "Settings"; readonly deploymentId: string }
  | { readonly name: "SettingsDevices"; readonly deploymentId: string };

/**
 * The Account screen opened from the drawer footer: avatar, name, email, Devices, Settings,
 * the legacy chooser only when this phone has more than one entry, and Sign out.
 *
 * Renders without waiting for the main computer to be reachable so signing out or switching
 * still works while the main computer is asleep or offline.
 */
export function DeploymentScreen(props: DeploymentScreenProps): ReactNode {
  const { deploymentId } = props.route.params;
  const navigation = useNavigation();
  const client = useMobileClient();
  const notifications = useOptionalMobileNotifications();
  const { account, rows } = useMobileState();
  const host = useAttachedHost(deploymentId);
  const ownerProfile = useHostValue(host, selectOwnerProfile, null);
  const user = useHostValue(host, selectUser, null);
  const [working, setWorking] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const inFlight = useRef(false);

  useLayoutEffect(() => {
    navigation.setOptions({ title: "Account" });
  }, [navigation]);

  const person = shellPerson({
    account: account.account,
    ownerProfile,
    user,
  });
  const accountSignedIn =
    account.account.status === "signed-in" && account.account.identity !== null;
  const currentRow = rows.find((candidate) => candidate.deploymentId === deploymentId) ?? null;
  const canSignOut =
    accountSignedIn ||
    (currentRow !== null &&
      currentRow.status !== "needs-sign-in" &&
      currentRow.status !== "unverified" &&
      currentRow.status !== "update-required");

  const run = useCallback((operation: () => Promise<void>, fallback: string) => {
    if (inFlight.current) return;
    inFlight.current = true;
    setError(null);
    setWorking(true);
    void operation()
      .catch((reason: unknown) =>
        setError(failureWords(reason, { label: "finish that" }, fallback)),
      )
      .finally(() => {
        inFlight.current = false;
        setWorking(false);
      });
  }, []);

  const signIn = useCallback(() => {
    run(async () => {
      await client.signInAccount();
      await client.refreshDirectory();
    }, "Couldn't sign in to your Opensteer account.");
  }, [client, run]);

  const signOut = useCallback(() => {
    Alert.alert("Sign out?", `This ${thisPhoneNoun} will be removed from Opensteer’s devices.`, [
      { style: "cancel", text: "Cancel" },
      {
        style: "destructive",
        text: "Sign out",
        onPress: () => {
          if (accountSignedIn) {
            run(
              () =>
                signOutAccountInOrder(
                  async () => {
                    await client.clearAccountSavedViews();
                    if (notifications) await notifications.registration.signOut();
                  },
                  () => client.signOutAccount(),
                ),
              "Sign-out didn’t finish. Try again while this phone is online.",
            );
          } else {
            run(
              () => client.signOut(deploymentId),
              "Sign-out didn’t finish. Try again while this computer is reachable.",
            );
          }
        },
      },
    ]);
  }, [accountSignedIn, client, deploymentId, notifications, run]);

  const open = (to: AccountDestination): void => {
    switch (to.name) {
      case "Deployments":
        navigation.dispatch(StackActions.push("Deployments"));
        return;
      case "Settings":
        navigation.dispatch(StackActions.push("Settings", { deploymentId: to.deploymentId }));
        return;
      case "SettingsDevices":
        navigation.dispatch(
          StackActions.push("SettingsDevices", { deploymentId: to.deploymentId }),
        );
    }
  };

  return (
    <NativeSettingsPage
      sections={accountScreenSections({
        canSignIn: !accountSignedIn && account.account.available,
        canSignOut,
        deploymentId,
        error,
        hasSeveral: rows.length > 1,
        onOpen: open,
        onSignIn: signIn,
        onSignOut: signOut,
        person,
        working,
      })}
    />
  );
}

/** The Account screen's sections, pure so every state can be tested without a device. */
export function accountScreenSections(input: {
  readonly canSignIn: boolean;
  readonly canSignOut: boolean;
  readonly deploymentId: string;
  readonly error: string | null;
  readonly hasSeveral: boolean;
  readonly onOpen: (to: AccountDestination) => void;
  readonly onSignIn: () => void;
  readonly onSignOut: () => void;
  readonly person: ShellPerson | null;
  readonly working: boolean;
}): readonly NativeSettingsSection[] {
  const { person } = input;
  const email = person?.email ?? null;
  const identityRow: NativeSettingsRow =
    person !== null
      ? {
          key: "identity",
          kind: "text",
          label: person.name,
          ...(email !== null ? { addressIn: "detail" as const, detail: email } : {}),
          ...(person.image !== null
            ? { lead: <PersonAvatar person={person} size={36} /> }
            : { initial: person.initials }),
        }
      : {
          key: "identity",
          kind: "text",
          label: "Not signed in",
        };

  const sections: NativeSettingsSection[] = [
    {
      key: "person",
      title: "",
      rows: [
        identityRow,
        ...(input.canSignIn
          ? [
              {
                key: "sign-in",
                kind: "button" as const,
                label: input.working ? "Signing in…" : "Sign in",
                disabled: input.working,
                onPress: input.onSignIn,
              },
            ]
          : []),
      ],
    },
    {
      key: "navigation",
      title: "",
      rows: [
        {
          key: "devices",
          kind: "button",
          label: deviceWords("devices.title"),
          symbol: "laptopcomputer.and.iphone",
          opens: true,
          onPress: () =>
            input.onOpen({ name: "SettingsDevices", deploymentId: input.deploymentId }),
        },
        {
          key: "settings",
          kind: "button",
          label: "Settings",
          symbol: "gearshape",
          opens: true,
          onPress: () => input.onOpen({ name: "Settings", deploymentId: input.deploymentId }),
        },
        ...(input.hasSeveral
          ? [
              {
                key: "chooser",
                kind: "button" as const,
                label: deploymentsTitle,
                symbol: "list.bullet" as const,
                opens: true,
                onPress: () => input.onOpen({ name: "Deployments" }),
              },
            ]
          : []),
      ],
    },
  ];

  if (input.canSignOut) {
    sections.push({
      key: "sign-out",
      title: "",
      rows: [
        {
          key: "sign-out",
          kind: "button",
          label: input.working ? "Signing out…" : "Sign out",
          destructive: true,
          disabled: input.working,
          onPress: input.onSignOut,
        },
      ],
      ...(input.error !== null ? { footer: { text: input.error, tone: "danger" as const } } : {}),
    });
  } else if (input.error !== null) {
    sections[0] = {
      ...sections[0]!,
      footer: { text: input.error, tone: "danger" },
    };
  }

  return sections;
}

const selectOwnerProfile = (snapshot: HostSnapshot) => snapshot.ownerProfile;
const selectUser = (snapshot: HostSnapshot) => snapshot.user;
