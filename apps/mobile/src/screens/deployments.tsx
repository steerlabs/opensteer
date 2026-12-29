import { useScreenShowing } from "../thread/screen-showing.js";
import { clientIssue, presentClientIssue } from "@opensteer/client/feedback";
import type { AccountSignInProvider } from "@opensteer/core";
import type { AccountSignInChoice } from "@opensteer/protocol/desktop";
import { useNavigation } from "@react-navigation/native";
import { hostsDeployment } from "@opensteer/client/computers";
import type { AccountDeploymentDirectoryUnavailable } from "@opensteer/client/connections";
import {
  memo,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";
import {
  AccessibilityInfo,
  Alert,
  Pressable,
  RefreshControl,
  ScrollView,
  StyleSheet,
  View,
} from "react-native";
import { thisPhoneNoun } from "../computers/phone-noun.js";
import { useStackedLayout } from "../ui/stacked-layout.js";
import { useIphoneApps, useIphoneAppsState } from "../iphone-apps/context.js";
import {
  deploymentStatusDetail,
  deploymentStatusLabel,
  listedKind,
  type DeploymentRow,
  type DeploymentStatus,
} from "../client/deployment-rows.js";
import { resetToDeployment, resetToDeployments } from "../navigation-ref.js";
import {
  color,
  controlFontScaleLimit,
  statusFontScaleLimit,
  radius,
  space,
  touchTarget,
  deploymentPaint,
} from "../theme.js";
import { type HostClient, type HostSnapshot } from "@opensteer/client/host";
import { useHostSelector } from "@opensteer/client/react";
import { homeLine, homeNameReads } from "./computer-signals.js";
import type { MobileClientState } from "../client/mobile-client.js";
import {
  useMobileClient,
  useMobileSelector,
  useSelectedHostClient,
} from "../ui/mobile-client-context.js";
import { useOptionalMobileNotifications } from "../ui/notifications-context.js";
import { ActionLine, type ActionLineValue } from "../ui/action-line.js";
import { AppText, Notice, RowGroup, StatusDot } from "../ui/primitives.js";
import { Screen, useListContentInsets } from "../ui/screen.js";
import { Symbol } from "../ui/symbol.js";
import {
  accountDirectoryUnavailablePresentation,
  accountSignInFailureText,
  accountIdentityLabel,
  accountFlowCanContinue,
  deploymentCanOpen,
  deploymentOpenLabel,
  deploymentsPresentation,
  eligibleSingletonDeployment,
  shownDeployments,
} from "./account-door.js";
import { deploymentInitial, deploymentTone, statusTone } from "./deployment-row.js";
import { deploymentRecoveryLabel, runDeploymentRecovery } from "./deployment-recovery.js";
import { DeploymentMenu } from "./deployment-menu.js";
import { accountBrowser, useAccountBrowser } from "../platform/account-browser.js";
import {
  confirmPhoneLeaves,
  phoneLeaves,
  signOutOfAccount,
  thisPhoneThere,
} from "./phone-sign-out.js";
import { Welcome } from "./welcome.js";
import { useCloudComputerIds } from "./cloud-computer-ids.js";
import { deploymentsBarTitle } from "./deployments-title.js";
import { headerActions } from "../navigation-header.js";
import { phoneOffersCloudComputer } from "../computers/cloud-computer-offer.js";
import type { NativeStackNavigationOptions } from "@react-navigation/native-stack";

const signedInStatuses: ReadonlySet<DeploymentStatus> = new Set<DeploymentStatus>([
  "connected",
  "connecting",
  "offline",
  "reconnecting",
  "signed-in",
]);

export const DeploymentListRow = memo(function DeploymentListRow(props: {
  /** The Mac it says it lives on, from one read when the chooser opened. */
  readonly home: string | null | undefined;
  readonly current: boolean;
  readonly onDetails: (row: DeploymentRow) => void;
  readonly onOpen: (row: DeploymentRow) => void;
  readonly onPair: (row: DeploymentRow) => void;
  readonly onRemove: (row: DeploymentRow) => void;
  readonly onSignOut: (row: DeploymentRow) => void;
  readonly row: DeploymentRow;
  /** The Account says this computer is an Opensteer Cloud Computer. */
  readonly cloud?: boolean;
}): ReactNode {
  const row = props.row;
  const kind = listedKind(row, props.cloud === true);
  const detail = deploymentStatusDetail(row);
  const tone = deploymentPaint[deploymentTone(row.deploymentId)];
  const open = useCallback(() => props.onOpen(row), [props.onOpen, row]);
  const recover = useCallback(() => props.onPair(row), [props.onPair, row]);
  const details = useCallback(() => props.onDetails(row), [props.onDetails, row]);
  const remove = useCallback(() => props.onRemove(row), [props.onRemove, row]);
  const signOut = useCallback(() => props.onSignOut(row), [props.onSignOut, row]);
  const openable = deploymentCanOpen(row);
  const stacked = useStackedLayout();

  const mark = (
    <View style={[styles.mark, { backgroundColor: tone.fill }]}>
      <AppText
        accessibilityLabel={`${row.name} mark`}
        maxFontSizeMultiplier={controlFontScaleLimit}
        role="title"
        style={{ color: tone.ink }}
      >
        {deploymentInitial(row.name)}
      </AppText>
    </View>
  );
  const copy = (
    <View style={styles.copy}>
      {/* A computer's name wraps: cut short at a large text size, two rows read alike. */}
      <AppText role="title">{row.name}</AppText>
      <View style={styles.statusLine}>
        <StatusDot
          live={row.status === "connecting" || row.status === "reconnecting"}
          tone={statusTone(row.status)}
        />
        <AppText maxFontSizeMultiplier={statusFontScaleLimit} role="caption" tone="muted">
          {deploymentStatusLabel(row.status)}
        </AppText>
        <AppText role="caption" tone="muted">
          ·
        </AppText>
        {kind.cloud ? (
          <View style={styles.cloudKind}>
            <Symbol name="cloud" size={11} tint={color.muted} />
            <KindText text={kind.label} />
          </View>
        ) : (
          <RowKind
            current={props.current}
            kindLabel={row.kindLabel}
            name={row.name}
            home={props.home}
          />
        )}
      </View>
      {detail === null ? null : (
        <AppText role="caption" tone="muted">
          {detail}
        </AppText>
      )}
    </View>
  );
  const opens = {
    accessibilityHint: openable
      ? "Opens Opensteer on this computer and signs in when needed"
      : "Explains what must be fixed before this computer can open",
    accessibilityLabel: deploymentOpenLabel(row),
    accessibilityRole: "button" as const,
    accessibilityState: { selected: props.current },
    onPress: open,
  };
  const trailing =
    row.signIn === "account-sign-in" ? (
      <Pressable
        accessibilityLabel={`${deploymentRecoveryLabel(row)} for ${row.name}`}
        accessibilityRole="button"
        onPress={recover}
        style={({ pressed }) => [styles.pair, pressed && styles.pressed]}
      >
        <AppText
          maxFontSizeMultiplier={controlFontScaleLimit}
          numberOfLines={2}
          role="caption"
          tone="ember"
        >
          {deploymentRecoveryLabel(row)}
        </AppText>
      </Pressable>
    ) : (
      <View style={styles.indicator}>
        <Symbol
          name={props.current ? "checkmark" : "chevron.right"}
          size={props.current ? 15 : 13}
          tint={props.current ? color.ember : color.mutedDim}
          weight="semibold"
        />
      </View>
    );
  const menu = (
    <DeploymentMenu
      canRemove={!row.accountManaged}
      canSignOut={signedInStatuses.has(row.status)}
      name={row.name}
      onDetails={details}
      onRemove={remove}
      onSignOut={signOut}
    />
  );

  // At an accessibility text size the mark and the controls take the top line and the words
  // the full width under them: beside them, a narrow column broke names.
  if (stacked)
    return (
      <View style={styles.stackedRow}>
        <View style={styles.stackedTop}>
          <Pressable
            accessible={false}
            importantForAccessibility="no-hide-descendants"
            onPress={open}
            style={styles.stackedMark}
          >
            {mark}
          </Pressable>
          {trailing}
          {menu}
        </View>
        <Pressable
          {...opens}
          style={({ pressed }) => [styles.stackedCopy, pressed && styles.pressed]}
        >
          {copy}
        </Pressable>
      </View>
    );

  return (
    <View style={styles.row}>
      <Pressable {...opens} style={({ pressed }) => [styles.primary, pressed && styles.pressed]}>
        {mark}
        {copy}
      </Pressable>
      {trailing}
      {menu}
    </View>
  );
});

function RowKind(props: {
  readonly current: boolean;
  readonly kindLabel: string;
  readonly name: string;
  readonly home: string | null | undefined;
}): ReactNode {
  const host = useSelectedHostClient();
  if (props.current && host !== null) return <ShownKind {...props} host={host} />;
  return <KindText text={homeLine(props.home, props.name) ?? props.kindLabel} />;
}

function ShownKind(props: {
  readonly host: HostClient;
  readonly kindLabel: string;
  readonly name: string;
}): ReactNode {
  const shown = useHostSelector(props.host, selectHomeName);
  return <KindText text={homeLine(shown, props.name) ?? props.kindLabel} />;
}

/** The computer's kind, or the Mac it lives on: wraps, and moves to its own line when it must. */
function KindText(props: { readonly text: string }): ReactNode {
  return (
    <AppText role="caption" style={styles.kind} tone="muted">
      {props.text}
    </AppText>
  );
}

const selectHomeName = (snapshot: HostSnapshot): string | null =>
  snapshot.machines.find(hostsDeployment)?.name ?? null;

/**
 * The Mac each other computer says it lives on, asked once when the chooser opens (and again
 * only if the set of computers changes): one request each, in parallel, with a
 * short deadline and no retry.
 */
function useOtherHomeNames(
  rows: readonly DeploymentRow[],
  shown: string | null,
): ReadonlyMap<string, string | null> {
  const client = useMobileClient();
  const [reads, setReads] = useState<ReadonlyMap<string, string | null>>(() => new Map());
  const asked = homeNameReads(rows, shown).join(" ");
  useEffect(() => {
    let current = true;
    for (const id of asked === "" ? [] : asked.split(" "))
      void client.readHomeName(id).then((name) => {
        if (current) setReads((held) => new Map(held).set(id, name));
      });
    return () => {
      current = false;
    };
  }, [asked, client]);
  return reads;
}

/**
 * The root screen's bar, before Opensteer is open: Settings (AI sharing & Contact support).
 * There is no manual Add button.
 */
export function deploymentsOptions({
  navigation,
}: {
  readonly navigation: {
    readonly navigate: (name: "Settings") => void;
  };
}): NativeStackNavigationOptions {
  return {
    ...headerActions({
      left: {
        icon: "gearshape",
        label: "Settings",
        onPress: () => navigation.navigate("Settings"),
      },
    }),
    headerLargeTitle: true,
    title: deploymentsBarTitle,
  };
}

/**
 * The root door before Opensteer is open, and a list when this phone still holds more than one
 * openable entry from before one Account had one Opensteer:
 * - Signed out: Welcome to Opensteer with Continue with Apple and Continue with Google; while the
 *   browser is open, Continue in your browser.
 * - Signed in, 1 openable entry (or directory loading): short "Opening…" state, then tasks.
 * - Signed in, 0 entries: "Opensteer isn't set up yet. It needs a computer." (or a Cloud Computer,
 *   where the phone offers one).
 * - Signed in, unreachable directory / computer: unreachable state, never offering to add/create.
 * - More than one openable entry: plain list named by computer.
 */
interface DeploymentsMobileSlice {
  readonly account: MobileClientState["account"];
  readonly accountSignIn: MobileClientState["accountSignIn"];
  readonly directory: MobileClientState["directory"];
  readonly rows: MobileClientState["rows"];
  readonly selectedDeploymentId: MobileClientState["selection"]["deploymentId"];
  readonly signInHint: MobileClientState["signInHint"];
}

const selectDeploymentsMobile = (state: MobileClientState): DeploymentsMobileSlice => ({
  account: state.account,
  accountSignIn: state.accountSignIn,
  directory: state.directory,
  rows: state.rows,
  selectedDeploymentId: state.selection.deploymentId,
  signInHint: state.signInHint,
});

const sameDeploymentsMobile = (
  left: DeploymentsMobileSlice,
  right: DeploymentsMobileSlice,
): boolean =>
  left.account === right.account &&
  left.accountSignIn === right.accountSignIn &&
  left.directory === right.directory &&
  left.rows === right.rows &&
  left.selectedDeploymentId === right.selectedDeploymentId &&
  left.signInHint === right.signInHint;

export function DeploymentsScreen(): ReactNode {
  const client = useMobileClient();
  const notifications = useOptionalMobileNotifications();
  const navigation = useNavigation();
  const {
    account,
    accountSignIn,
    directory,
    rows: everyRow,
    selectedDeploymentId,
    signInHint,
  } = useMobileSelector(selectDeploymentsMobile, sameDeploymentsMobile);
  const rows = useMemo(
    () => shownDeployments(everyRow, selectedDeploymentId),
    [everyRow, selectedDeploymentId],
  );
  const enrollment = useIphoneAppsState(useIphoneApps()).snapshot.enrollment;
  const homes = useOtherHomeNames(rows, selectedDeploymentId);
  const cloudIds = useCloudComputerIds();
  const listInsets = useListContentInsets(space[32]);
  const [refreshing, setRefreshing] = useState(false);
  const browser = useAccountBrowser();
  const [signingOut, setSigningOut] = useState(false);
  const [failure, setFailure] = useState<ActionLineValue | null>(null);
  const accountFlowGeneration = useRef(0);
  const mounted = useRef(true);
  const pendingOpen = useRef<{ cancel: () => void } | null>(null);
  const autoOpenedId = useRef<string | null>(null);

  const refresh = useCallback(async () => {
    setRefreshing(true);
    setFailure(null);
    try {
      await client.refreshDirectory();
    } catch (error: unknown) {
      if (mounted.current) {
        setFailure(
          failedLine(
            error,
            presentClientIssue({ code: "refresh-failed", resource: "your computers" }).title,
          ),
        );
      }
    } finally {
      if (mounted.current) setRefreshing(false);
    }
  }, [client]);

  const open = useCallback(
    (row: DeploymentRow) => {
      if (!deploymentCanOpen(row)) {
        Alert.alert(row.name, deploymentStatusDetail(row) ?? "Opensteer cannot open yet.", [
          ...(row.verification === "host-too-old"
            ? [{ text: "Update", onPress: () => resetToDeployment(row.deploymentId) }]
            : []),
          { text: "Done" },
        ]);
        return;
      }
      pendingOpen.current?.cancel();
      pendingOpen.current = null;
      setFailure(null);
      // Move only after the durable local selection publishes. That happens
      // before route verification, so an offline computer still opens promptly;
      // a failed device write stays on this screen where its error can be read.
      const attempt = {
        active: true,
        cancel: (): void => {
          attempt.active = false;
          attempt.detach();
          if (pendingOpen.current === attempt) pendingOpen.current = null;
        },
        detach: (): void => undefined,
      };
      pendingOpen.current = attempt;
      let opened = false;
      const openSelected = (): void => {
        if (!attempt.active) return;
        if (client.getSnapshot().selection.deploymentId !== row.deploymentId) return;
        opened = true;
        attempt.cancel();
        void AccessibilityInfo.announceForAccessibility(`Opening ${row.name}`);
        resetToDeployment(row.deploymentId);
      };
      attempt.detach = client.subscribe(openSelected);
      openSelected();
      void client
        .openDeployment(row.deploymentId)
        .then(openSelected)
        .catch((error: unknown) => {
          const line = failedLine(error, `Couldn't open ${row.name}.`);
          // Selection resets the navigation tree before OAuth finishes.
          // An alert survives that reset, so a rejected callback does not
          // disappear with this screen's local state.
          if (line !== null && opened)
            Alert.alert(line.text, "Try opening Opensteer again.", [{ text: "Done" }]);
          else if (attempt.active) setFailure(line);
          attempt.cancel();
        });
    },
    [client],
  );

  const openFromRow = useCallback(
    (row: DeploymentRow): void => {
      accountFlowGeneration.current += 1;
      open(row);
    },
    [open],
  );

  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      accountFlowGeneration.current += 1;
      pendingOpen.current?.cancel();
      pendingOpen.current = null;
    };
  }, []);

  const recover = useCallback(
    (row: DeploymentRow): void => {
      accountFlowGeneration.current += 1;
      setFailure(null);
      void runDeploymentRecovery(client, row).catch((error: unknown) => {
        if (!mounted.current || !navigation.isFocused()) return;
        setFailure(failedLine(error, "Sign-in didn't finish.", () => recover(row)));
      });
    },
    [client, navigation],
  );

  const accountFlowIsCurrent = useCallback(
    (generation: number, expectedSelection: string | null): boolean =>
      accountFlowCanContinue({
        active: mounted.current && navigation.isFocused(),
        currentGeneration: accountFlowGeneration.current,
        currentSelection: client.getSnapshot().selection.deploymentId,
        expectedGeneration: generation,
        expectedSelection,
      }),
    [client, navigation],
  );

  /** With what the person chose, the account's page goes straight on to it. */
  const signInAccount = useCallback(
    (provider?: AccountSignInChoice) => {
      const generation = accountFlowGeneration.current + 1;
      accountFlowGeneration.current = generation;
      const expectedSelection = client.getSnapshot().selection.deploymentId;
      const openingComputer = client.getSnapshot().pendingComputer !== null;
      setFailure(null);
      void (async () => {
        await client.signInAccount(provider ? { provider } : undefined);
        if (!accountFlowIsCurrent(generation, expectedSelection)) return;
        await client.refreshDirectory();
        if (!accountFlowIsCurrent(generation, expectedSelection)) return;
        if (openingComputer || client.getSnapshot().pendingComputer !== null) return;
        const current = client.getSnapshot();
        const singleton = eligibleSingletonDeployment(
          shownDeployments(current.rows, current.selection.deploymentId),
        );
        if (singleton !== null) open(singleton);
      })().catch((error: unknown) => {
        if (!accountFlowIsCurrent(generation, expectedSelection)) return;
        const message = accountSignInFailureText(error);
        setFailure({ key: message, text: message, tone: "muted", haptic: "warning" });
      });
    },
    [accountFlowIsCurrent, client, open],
  );

  // The person closed the browser from here: that sign-in's ending isn't news to them.
  const cancelSignIn = useCallback(() => {
    accountFlowGeneration.current += 1;
    setFailure(null);
    accountBrowser.cancel();
  }, []);

  /**
   * Signs this phone out of the account, the one way; `next` follows a sign-out that finished. A
   * switch to another sign-in goes on opening a computer link that is under way; any other
   * sign-out ends it.
   */
  const signOutAccount = useCallback(
    (options: { readonly next?: () => void; readonly switching?: boolean } = {}) => {
      if (signingOut) return;
      signOutOfAccount(
        { client, notifications, cloudIds, continueOpening: options.switching === true },
        (signOut) => {
          setFailure(null);
          setSigningOut(true);
          void signOut()
            .then(() => {
              if (!mounted.current) return;
              setSigningOut(false);
              options.next?.();
            })
            .catch((error: unknown) => {
              if (!mounted.current) return;
              setSigningOut(false);
              setFailure(
                failedLine(error, "Sign-out didn’t finish. Try again while this phone is online."),
              );
            });
        },
      );
    },
    [client, cloudIds, notifications, signingOut],
  );

  /**
   * Signs out to sign in another way, going on opening a computer link that is under way, so the
   * account signed in next opens it. With a provider, sign-in starts with it straight after.
   */
  const switchSignIn = useCallback(
    (provider?: AccountSignInProvider) =>
      signOutAccount({
        switching: true,
        ...(provider ? { next: () => signInAccount(provider) } : {}),
      }),
    [signInAccount, signOutAccount],
  );

  /** This phone in `row`'s devices, read from that Opensteer when it is the one attached. */
  const phoneThere = useCallback(
    (row: DeploymentRow) => {
      const selection = client.getSnapshot().selection;
      return thisPhoneThere(
        enrollment,
        row.deploymentId,
        selection.deploymentId === row.deploymentId
          ? selection.hostClient?.getSnapshot()
          : undefined,
      );
    },
    [client, enrollment],
  );

  const confirmRemove = useCallback(
    (row: DeploymentRow) => {
      const there = phoneThere(row);
      Alert.alert(
        `Remove ${row.name}?`,
        there === null
          ? `This ${thisPhoneNoun} forgets your sign-in for ${row.name}.`
          : `${phoneLeaves(thisPhoneNoun, row.name, there.screen)} It also forgets your sign-in.`,
        [
          { style: "cancel", text: "Keep" },
          {
            onPress: () => {
              void client
                .remove(row.deploymentId)
                .then(() => {
                  if (client.getSnapshot().selection.deploymentId === null) resetToDeployments();
                })
                .catch((error: unknown) => {
                  setFailure(failedLine(error, `Couldn't remove ${row.name}.`));
                });
            },
            style: "destructive",
            text: "Remove",
          },
        ],
      );
    },
    [client, phoneThere],
  );

  const confirmSignOut = useCallback(
    (row: DeploymentRow) => {
      confirmPhoneLeaves(
        {
          name: row.name,
          phone: phoneThere(row),
          // The computer this Opensteer runs on: running while this phone is connected to it.
          agents: {
            computer: row.name,
            cloud: cloudIds.has(row.deploymentId),
            running: row.status === "connected",
          },
          client,
          deploymentId: row.deploymentId,
        },
        (...review) => {
          setFailure(null);
          void client.signOut(row.deploymentId, ...review).catch((error: unknown) => {
            setFailure(failedLine(error, `Couldn't sign out of ${row.name}.`));
          });
        },
      );
    },
    [client, cloudIds, phoneThere],
  );

  const showDetails = useCallback((row: DeploymentRow): void => {
    Alert.alert(
      row.name,
      `${row.kindLabel}${row.accountManaged ? "\n\nIn your Opensteer account." : ""}`,
      [{ text: "Done" }],
    );
  }, []);

  const identity = account.account.identity;
  const presentation = deploymentsPresentation({
    rows,
    hasAccountIdentity: identity !== null,
    signInRequired: client.signInRequired,
    directoryStatus: directory.status,
    unavailableCount: directory.unavailable.length,
    destination: directory.destination,
  });
  const singleton = eligibleSingletonDeployment(rows);
  const fullScreen = presentation !== "list";

  // Singleton auto-open: when there is exactly one openable entry and nothing is selected yet,
  // open it directly instead of showing a one-row list.
  useEffect(() => {
    if (presentation !== "opening" || singleton === null) {
      autoOpenedId.current = null;
      return;
    }
    if (selectedDeploymentId !== null || autoOpenedId.current === singleton.deploymentId) return;
    autoOpenedId.current = singleton.deploymentId;
    open(singleton);
  }, [open, presentation, selectedDeploymentId, singleton]);

  // Welcome, Opening, empty, and unreachable states title themselves; a bar title above them
  // would say it twice.
  useLayoutEffect(() => {
    navigation.setOptions({
      headerLargeTitle: !fullScreen,
      title: fullScreen ? "" : deploymentsBarTitle,
    });
  }, [fullScreen, navigation]);

  if (presentation === "welcome") {
    return (
      <Welcome
        account={account.account}
        failure={failure?.text ?? null}
        mode="signed-out"
        onAccount={signInAccount}
        {...(browser.phase === "open" && browser.cancellable
          ? { onCancelSignIn: cancelSignIn }
          : {})}
        portalOrigin={client.portalOrigin}
        signInBrowser={browser.phase === "closed" ? null : browser.phase}
        signInHint={signInHint}
        // The client's: one sign-in under way, whichever screen started it.
        signingIn={accountSignIn !== null || account.account.status === "authorizing"}
        signingInWith={accountSignIn?.provider ?? null}
      />
    );
  }

  if (presentation === "opening") {
    // An automatic open that failed says why, and Try again records a fresh attempt.
    const retryOpen =
      failure !== null && singleton !== null
        ? () => {
            autoOpenedId.current = singleton.deploymentId;
            open(singleton);
          }
        : undefined;
    return (
      <Welcome
        account={account.account}
        failure={failure?.text ?? null}
        mode="opening"
        onAccount={() => signInAccount()}
        {...(retryOpen ? { onRefresh: retryOpen } : {})}
        portalOrigin={client.portalOrigin}
        signedInAs={identity ? accountIdentityLabel(identity) : null}
        signingIn={false}
      />
    );
  }

  if (presentation === "signed-in-empty") {
    return (
      <SignedInWaiting onRefresh={refresh}>
        <Welcome
          account={account.account}
          failure={failure?.text ?? null}
          mode="empty"
          onAccount={() => signInAccount()}
          {...(phoneOffersCloudComputer
            ? { onCloudComputer: () => navigation.navigate("CloudComputer") }
            : {})}
          onRefresh={refresh}
          onSignOut={() => signOutAccount()}
          onSwitchSignIn={switchSignIn}
          portalOrigin={client.portalOrigin}
          refreshing={refreshing}
          signInHint={signInHint}
          signedInAs={identity ? accountIdentityLabel(identity) : null}
          signingIn={false}
          signingOut={signingOut}
        />
      </SignedInWaiting>
    );
  }

  if (presentation === "unreachable") {
    // The account's one Opensteer that can't open now, and why, as its list says.
    const cantOpen =
      directory.destination?.kind === "cant-open" ? directory.destination.opensteer : null;
    // No Opensteer yet: the account's Cloud Computer that is being set up, or is stopped.
    const cloudComputer =
      directory.destination?.kind === "cloud-setup"
        ? "setting-up"
        : directory.destination?.kind === "cloud-stopped"
          ? "stopped"
          : null;
    // The computer the agents run on, as the Account names it.
    const computer = cantOpen?.computer ?? directory.unavailable[0]?.computer ?? null;
    return (
      <SignedInWaiting onRefresh={refresh}>
        <Welcome
          account={account.account}
          failure={
            directory.status === "error"
              ? (directory.detail ?? failure?.text ?? null)
              : (failure?.text ?? null)
          }
          cantOpen={cantOpen}
          cloudComputer={cloudComputer}
          cloudReason={
            directory.destination?.kind === "cloud-stopped"
              ? directory.destination.cloudReason
              : null
          }
          mode="unreachable"
          onAccount={() => signInAccount()}
          onCantWake={() => navigation.navigate("AsleepTips", { name: computer })}
          onCloudComputer={() => navigation.navigate("CloudComputer")}
          onRefresh={refresh}
          onSignOut={() => signOutAccount()}
          portalOrigin={client.portalOrigin}
          refreshing={refreshing}
          signedInAs={identity ? accountIdentityLabel(identity) : null}
          signingIn={false}
          signingOut={signingOut}
          unavailable={directory.unavailable}
        />
      </SignedInWaiting>
    );
  }

  return (
    <Screen edgeToEdge>
      <ScrollView
        contentContainerStyle={[styles.list, listInsets]}
        contentInsetAdjustmentBehavior="automatic"
        refreshControl={
          account.account.status === "signed-in" ? (
            <RefreshControl
              onRefresh={() => void refresh()}
              refreshing={refreshing}
              tintColor={color.muted}
            />
          ) : undefined
        }
      >
        {failure === null ? null : <ActionLine line={failure} onDismiss={() => setFailure(null)} />}
        <RowGroup>
          {rows.map((row) => (
            <DeploymentListRow
              home={homes.get(row.deploymentId)}
              current={selectedDeploymentId === row.deploymentId}
              key={row.deploymentId}
              onDetails={showDetails}
              onOpen={openFromRow}
              onPair={recover}
              onRemove={confirmRemove}
              onSignOut={confirmSignOut}
              row={row}
              cloud={cloudIds.has(row.deploymentId)}
            />
          ))}
        </RowGroup>
        <UnavailableAccountDeployments entries={directory.unavailable} hasAvailableRows />
      </ScrollView>
    </Screen>
  );
}

/** The Account is read again while this is on screen and on return, so it advances by itself. */
function SignedInWaiting(props: {
  readonly children: ReactNode;
  readonly onRefresh: () => Promise<void>;
}): ReactNode {
  const { onRefresh } = props;
  const showing = useScreenShowing();
  const wasShowing = useRef(showing);
  useEffect(() => {
    const resumed = showing && !wasShowing.current;
    wasShowing.current = showing;
    if (!showing) return;
    if (resumed) void onRefresh();
    const timer = setInterval(() => void onRefresh(), 20_000);
    return () => clearInterval(timer);
  }, [onRefresh, showing]);
  return props.children;
}

function UnavailableAccountDeployments(props: {
  readonly entries: readonly AccountDeploymentDirectoryUnavailable[];
  readonly hasAvailableRows: boolean;
}): ReactNode {
  if (props.entries.length === 0) return null;
  return (
    <View style={styles.unavailable}>
      <AppText role="secondaryMedium">Some computers in your account need attention</AppText>
      {props.hasAvailableRows ? (
        <AppText role="secondary" tone="muted">
          Computers this phone could reach are shown above.
        </AppText>
      ) : null}
      {props.entries.map((entry) => {
        const presentation = accountDirectoryUnavailablePresentation(entry);
        return (
          <Notice
            detail={presentation.detail}
            key={entry.deploymentId}
            title={presentation.title}
            tone="neutral"
          />
        );
      })}
    </View>
  );
}

/**
 * A device or Account step that failed, in the screen's own words; nothing
 * for a person who cancelled.
 */
function failedLine(error: unknown, text: string, retry?: () => void): ActionLineValue | null {
  if (clientIssue(error, { operation: "action", label: text }) === null) return null;
  return {
    key: text,
    text,
    tone: "muted",
    link: retry ? { label: "Try again", onPress: retry } : null,
    haptic: "warning",
  };
}

const styles = StyleSheet.create({
  cloudKind: { alignItems: "center", flexDirection: "row", flexShrink: 1, gap: space[2] },
  copy: { flex: 1, gap: space[2], minWidth: 0 },
  indicator: { alignItems: "center", justifyContent: "center", width: space[20] },
  kind: { flexShrink: 1 },
  list: { gap: space[12], paddingTop: space[12] },
  mark: {
    alignItems: "center",
    borderRadius: radius.sm,
    height: 36,
    justifyContent: "center",
    width: 36,
  },
  pair: {
    alignItems: "center",
    justifyContent: "center",
    maxWidth: 92,
    minHeight: touchTarget,
    paddingHorizontal: space[6],
  },
  pressed: { backgroundColor: color.surfacePressed },
  primary: {
    alignItems: "center",
    flex: 1,
    flexDirection: "row",
    gap: space[12],
    minHeight: 60,
    minWidth: 0,
    paddingLeft: space[12],
    paddingVertical: space[10],
  },
  row: {
    alignItems: "center",
    flexDirection: "row",
    minHeight: 60,
    paddingRight: space[4],
  },
  stackedCopy: { paddingBottom: space[10], paddingHorizontal: space[12] },
  stackedMark: { flex: 1, paddingVertical: space[6] },
  stackedRow: { minHeight: 60 },
  stackedTop: {
    alignItems: "center",
    flexDirection: "row",
    paddingLeft: space[12],
    paddingRight: space[4],
    paddingTop: space[4],
  },
  // At a large text size the status and kind move to the next line whole, never broken
  // inside a word.
  statusLine: {
    alignItems: "center",
    columnGap: space[6],
    flexDirection: "row",
    flexWrap: "wrap",
    minWidth: 0,
  },
  unavailable: {
    backgroundColor: color.surface,
    borderColor: color.line,
    borderRadius: radius.md,
    borderWidth: StyleSheet.hairlineWidth,
    gap: space[8],
    padding: space[12],
  },
});
