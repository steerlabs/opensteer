import {
  executionSelectionForPlacement,
  cloudAiOffline,
  cloudAiSignIn,
  lastExecutionSelection,
  mutationIdempotencyKey,
  nextAccountName,
  placementForSelection,
  planSignInMethod,
  resolveExecutionSelection,
  setupAiRows,
  threadPlacementOptions,
  type ExecutionSelection,
  type HostClient,
  type HostSnapshot,
  type SetupAiRow,
  type ThreadPlacementOption,
} from "@opensteer/client/host";
import { useHostSelector } from "@opensteer/client/react";
import { useIsFocused, useNavigation, type StaticScreenProps } from "@react-navigation/native";
import { useEffect, useMemo, useState, useSyncExternalStore, type ReactNode } from "react";
import { ActivityIndicator, Linking, Pressable, ScrollView, StyleSheet, View } from "react-native";
import { useShowTab } from "../tabs/viewer-open.js";
import { color, radius, space, touchTarget } from "../theme.js";
import { failureWords } from "../ui/client-feedback.js";
import { useContentInsets } from "../ui/pane.js";
import { useHostValue } from "../ui/mobile-client-context.js";
import {
  AppText,
  DisplayTitle,
  Notice,
  PrimaryButton,
  RowGroup,
  SecondaryButton,
} from "../ui/primitives.js";
import { Screen, useReadingColumn } from "../ui/screen.js";
import { DeploymentGate, useAttachedHost } from "./deployment-gate.js";
import { placementSignIn, useAccountSignIn } from "./use-account-sign-in.js";

/** Deployments whose AI setup prompt was completed or dismissed in this launch. */
const dismissedAiSetup = new Set<string>();
const dismissedListeners = new Set<() => void>();

function notifyDismissed(): void {
  for (const listener of dismissedListeners) listener();
}

function subscribeDismissed(listener: () => void): () => void {
  dismissedListeners.add(listener);
  return () => {
    dismissedListeners.delete(listener);
  };
}

export function dismissAiSetup(deploymentId: string): void {
  if (dismissedAiSetup.has(deploymentId)) return;
  dismissedAiSetup.add(deploymentId);
  notifyDismissed();
}

export function resetDismissedAiSetup(): void {
  if (dismissedAiSetup.size === 0) return;
  dismissedAiSetup.clear();
  notifyDismissed();
}

export type SetupAiParams = {
  readonly deploymentId: string;
};

type SetupAiSnapshot = Pick<
  HostSnapshot,
  "connection" | "environments" | "executionPreferences" | "harnesses" | "machines"
>;

const selectSetupSnapshot = (snapshot: HostSnapshot): SetupAiSnapshot => ({
  connection: snapshot.connection,
  environments: snapshot.environments,
  executionPreferences: snapshot.executionPreferences,
  harnesses: snapshot.harnesses,
  machines: snapshot.machines,
});

const sameSetupSnapshot = (left: SetupAiSnapshot, right: SetupAiSnapshot): boolean =>
  left.connection === right.connection &&
  left.environments === right.environments &&
  left.executionPreferences === right.executionPreferences &&
  left.harnesses === right.harnesses &&
  left.machines === right.machines;

function selectHostNeedsAiSetup(snapshot: HostSnapshot): boolean {
  if (snapshot.connection !== "connected") return false;
  const main = snapshot.environments.find((environment) => environment.kind === "main");
  if (!main || !main.connected || !main.harnessAuthenticationAllowed) return false;
  if (main.harnessDrivers.length === 0) return false;
  const placements = threadPlacementOptions(snapshot.environments, snapshot.harnesses);
  const { rows } = setupAiRows(placements, snapshot.environments, { preferBrowser: false });
  const hasReady = rows.some((row) => row.kind === "ready");
  if (hasReady) return false;
  return rows.some(
    (row) =>
      row.kind === "plan" &&
      (row.action.kind === "sign-in" || row.action.kind === "add" || row.action.kind === "install"),
  );
}

/**
 * Offers guided AI plan setup over Home when a newly reached Home has no
 * signed-in AI yet, so phone-first users can sign in or install a CLI without
 * hunting through Settings.
 */
export function useAiSetup(hostClient: HostClient | null, deploymentId: string): boolean {
  const navigation = useNavigation();
  const focused = useIsFocused();
  const dismissed = useSyncExternalStore(
    subscribeDismissed,
    () => dismissedAiSetup.has(deploymentId),
    () => dismissedAiSetup.has(deploymentId),
  );
  const needsSetup = useHostValue(hostClient, selectHostNeedsAiSetup, false);
  const due = !dismissed && needsSetup;
  useEffect(() => {
    if (due && focused) navigation.navigate("SetupAi", { deploymentId });
  }, [deploymentId, due, focused, navigation]);
  return due;
}

/** Guided AI plan setup: ready plans first, then sign-in or in-place install on the Home. */
export function SetupAiScreen({ route }: StaticScreenProps<SetupAiParams>): ReactNode {
  const { deploymentId } = route.params;
  const hostClient = useAttachedHost(deploymentId);
  return hostClient === null ? (
    <DeploymentGate deploymentId={deploymentId} />
  ) : (
    <SetupAiBody deploymentId={deploymentId} hostClient={hostClient} />
  );
}

function SetupAiBody(props: {
  readonly deploymentId: string;
  readonly hostClient: HostClient;
}): ReactNode {
  const { deploymentId, hostClient } = props;
  const navigation = useNavigation();
  const insets = useContentInsets();
  const column = useReadingColumn();
  const showTab = useShowTab(deploymentId);
  const snapshot = useHostSelector(hostClient, selectSetupSnapshot, sameSetupSnapshot);
  const placements = useMemo(
    () => threadPlacementOptions(snapshot.environments, snapshot.harnesses),
    [snapshot.environments, snapshot.harnesses],
  );
  const { more, rows } = useMemo(
    () => setupAiRows(placements, snapshot.environments, { preferBrowser: false }),
    [placements, snapshot.environments],
  );
  const main = snapshot.environments.find((environment) => environment.kind === "main") ?? null;
  const discovering = main !== null && main.connected && main.harnessDrivers.length === 0;
  const offline = main !== null && !main.connected;
  const ready = rows.flatMap((row) => (row.kind === "ready" ? [row.placement] : []));
  const [chosen, setChosen] = useState<ExecutionSelection | null>(null);
  const decided = chosen ?? lastExecutionSelection(snapshot.executionPreferences);
  const selection = decided
    ? resolveExecutionSelection(decided, ready)
    : ready[0]
      ? executionSelectionForPlacement(ready[0])
      : null;
  const selected = selection ? (placementForSelection(ready, selection) ?? null) : null;
  const [moreOpen, setMoreOpen] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [startingInstall, setStartingInstall] = useState<readonly string[]>([]);
  const [installErrors, setInstallErrors] = useState<Readonly<Record<string, string>>>({});
  const signIn = useAccountSignIn(
    hostClient,
    (outcome) => {
      if (outcome.kind === "done") {
        setNotice(outcome.message);
        setError(null);
      } else {
        setError(outcome.message);
      }
    },
    { showTab },
  );

  const startInstall = async (
    planId: string,
    planName: string,
    environmentId: string,
    driverKind: string,
  ): Promise<void> => {
    if (startingInstall.includes(planId)) return;
    setStartingInstall((current) => [...current, planId]);
    setInstallErrors((current) => {
      if (!(planId in current)) return current;
      const next = { ...current };
      delete next[planId];
      return next;
    });
    try {
      const result = await hostClient.dispatch({
        driverKind,
        environmentId,
        idempotencyKey: mutationIdempotencyKey(`harness-install:${environmentId}:${driverKind}`),
        type: "harness.install",
      });
      if (result.type !== "harness.install") {
        throw new Error("AI engine install command mismatch.");
      }
      await hostClient.refresh();
    } catch (reason) {
      setInstallErrors((current) => ({
        ...current,
        [planId]:
          failureWords(reason, { label: `install ${planName}` }, "Installation didn’t start.") ??
          "Installation didn’t start.",
      }));
    } finally {
      setStartingInstall((current) => current.filter((id) => id !== planId));
    }
  };

  const act = (row: SetupAiRow): void => {
    if (row.kind !== "plan") return;
    const { action, plan } = row;
    setError(null);
    if (action.kind === "sign-in") {
      const target = placementSignIn(action.placement);
      const methodId = action.methodId;
      signIn.signIn({
        ...target,
        ...(methodId ? { selectMethod: () => methodId } : {}),
      });
    } else if (action.kind === "add") {
      const taken = snapshot.harnesses
        .filter(
          (harness) =>
            harness.environmentId === action.environmentId &&
            harness.driverKind === plan.driverKind,
        )
        .map((harness) => harness.name);
      signIn.createAccount({
        request: {
          driverKind: plan.driverKind,
          environmentId: action.environmentId,
          idempotencyKey: mutationIdempotencyKey(
            `harness-create:${action.environmentId}:${plan.id}`,
          ),
          name: nextAccountName(plan.name, taken),
          sourceId: plan.sourceId,
          stateKind: "isolated",
          type: "harness.create",
        },
        selectMethod: (methods) => planSignInMethod(methods, { preferBrowser: false }),
        title: `Add ${plan.name} account`,
        whereLabel: main?.name ?? "your computer",
      });
    } else if (action.kind === "install") {
      void startInstall(plan.id, plan.name, action.environmentId, action.driverKind);
    } else if (action.kind === "get") {
      void Linking.openURL(action.installUrl).catch(() => undefined);
    }
  };

  // Any exit from this modal (header X, swipe-down, Android back, Skip, Continue)
  // marks the deployment dismissed before Home regains focus so it never loops back open.
  useEffect(() => {
    const unsubscribe = navigation.addListener?.("beforeRemove", () => {
      dismissAiSetup(deploymentId);
    });
    return () => {
      unsubscribe?.();
    };
  }, [deploymentId, navigation]);

  const finish = (): void => {
    dismissAiSetup(deploymentId);
    if (navigation.canGoBack()) navigation.goBack();
  };

  const saveAndContinue = async (): Promise<void> => {
    if (saving) return;
    if (!selection) {
      finish();
      return;
    }
    setSaving(true);
    setError(null);
    try {
      await hostClient.rememberExecution({ selection });
      finish();
    } catch (reason) {
      setError(
        failureWords(
          reason,
          { label: "save this", done: "saved", happened: "this was saved" },
          "Couldn’t save your AI choice.",
        ),
      );
      setSaving(false);
    }
  };

  const renderRow = (row: SetupAiRow): ReactNode => (
    <SetupAiRowView
      installError={row.kind === "plan" ? (installErrors[row.plan.id] ?? null) : null}
      installing={row.kind === "plan" && startingInstall.includes(row.plan.id)}
      key={row.key}
      onAct={() => act(row)}
      onChoose={(placement) => setChosen(executionSelectionForPlacement(placement))}
      onOpenDocs={(url) => void Linking.openURL(url).catch(() => undefined)}
      row={row}
      selected={
        row.kind === "ready" && selected?.harnessInstanceId === row.placement.harnessInstanceId
      }
    />
  );

  return (
    <Screen>
      <ScrollView
        contentContainerStyle={[
          styles.content,
          column,
          { paddingBottom: insets.bottom + space[24] },
        ]}
      >
        <View style={styles.header}>
          <DisplayTitle size="small">Your AI</DisplayTitle>
          <AppText role="secondary" tone="soft">
            {main?.managedWorkspace
              ? cloudAiSignIn
              : "Sign in to the AI you already pay for, and pick one to start with."}
          </AppText>
        </View>
        {notice !== null ? <Notice detail={notice} title="Signed in" /> : null}
        {error !== null ? <Notice detail={error} title="Couldn’t finish" /> : null}
        {discovering ? (
          <View style={styles.status}>
            <ActivityIndicator color={color.muted} />
            <AppText role="secondary" tone="soft">
              Checking AI on {main?.name ?? "this computer"}…
            </AppText>
          </View>
        ) : (
          <>
            {rows.length > 0 ? (
              <RowGroup>{rows.map(renderRow)}</RowGroup>
            ) : offline ? (
              <View style={styles.status}>
                {!main?.managedWorkspace ? <ActivityIndicator color={color.muted} /> : null}
                <AppText role="secondary" tone="soft">
                  {main?.managedWorkspace
                    ? cloudAiOffline
                    : `Reconnecting to ${main?.name ?? "this computer"}…`}
                </AppText>
              </View>
            ) : (
              <AppText role="secondary" tone="muted">
                No AI is available on {main?.name ?? "this computer"} yet.
              </AppText>
            )}
            {more.length > 0 ? (
              <View style={styles.more}>
                <SecondaryButton
                  label={moreOpen ? "Hide more AI" : "More AI"}
                  onPress={() => setMoreOpen((open) => !open)}
                />
                {moreOpen ? <RowGroup>{more.map(renderRow)}</RowGroup> : null}
              </View>
            ) : null}
          </>
        )}
        <View style={styles.actions}>
          <PrimaryButton
            busy={saving}
            disabled={!selected?.available}
            label="Continue"
            onPress={() => void saveAndContinue()}
            prominent
          />
          <SecondaryButton label="Skip for now" onPress={finish} />
        </View>
      </ScrollView>
      {signIn.sheet}
    </Screen>
  );
}

function SetupAiRowView(props: {
  readonly installError: string | null;
  readonly installing: boolean;
  readonly onAct: () => void;
  readonly onChoose: (placement: ThreadPlacementOption) => void;
  readonly onOpenDocs: (url: string) => void;
  readonly row: SetupAiRow;
  readonly selected: boolean;
}): ReactNode {
  const { installError, installing, onAct, onChoose, onOpenDocs, row, selected } = props;
  if (row.kind === "ready") {
    return (
      <Pressable
        accessibilityRole="radio"
        accessibilityState={{ checked: selected }}
        onPress={() => onChoose(row.placement)}
        style={({ pressed }) => [styles.row, pressed && styles.rowPressed]}
      >
        <View style={styles.rowCopy}>
          <AppText role="bodyMedium">{row.name}</AppText>
          <AppText role="secondary" tone="soft">
            {row.detail}
          </AppText>
        </View>
        <AppText role="secondaryMedium" tone={selected ? "ember" : "muted"}>
          {selected ? "Selected" : "Choose"}
        </AppText>
      </Pressable>
    );
  }
  const { action, plan } = row;
  if (action.kind === "working") {
    return (
      <View style={styles.row}>
        <View style={styles.rowCopy}>
          <AppText role="bodyMedium">{plan.name}</AppText>
          <AppText role="secondary" tone="muted">
            Getting ready…
          </AppText>
        </View>
        <ActivityIndicator color={color.muted} />
      </View>
    );
  }
  if (action.kind === "attention") {
    return (
      <View style={styles.row}>
        <View style={styles.rowCopy}>
          <AppText role="bodyMedium">{plan.name}</AppText>
          <AppText role="secondary" tone="muted">
            {action.detail}
          </AppText>
        </View>
      </View>
    );
  }
  if (action.kind === "install") {
    const busy = installing || action.status === "installing";
    const failure = installError ?? (action.status === "failed" ? action.detail : null);
    return (
      <View style={styles.row}>
        <View style={styles.rowCopy}>
          <AppText role="bodyMedium">{plan.name}</AppText>
          <AppText role="secondary" tone={failure !== null ? "danger" : "muted"}>
            {busy ? "Installing…" : (failure ?? "Not on this computer")}
          </AppText>
        </View>
        {busy ? (
          <ActivityIndicator color={color.muted} />
        ) : (
          <View style={styles.rowActions}>
            {failure !== null && action.installUrl ? (
              <SecondaryButton
                compact
                label="Docs"
                onPress={() => onOpenDocs(action.installUrl!)}
              />
            ) : null}
            <SecondaryButton
              compact
              label={failure !== null || action.status === "failed" ? "Try again" : "Install"}
              onPress={onAct}
            />
          </View>
        )}
      </View>
    );
  }
  if (action.kind === "get") {
    return (
      <View style={styles.row}>
        <View style={styles.rowCopy}>
          <AppText role="bodyMedium">{plan.name}</AppText>
          <AppText role="secondary" tone="muted">
            Not on this computer
          </AppText>
        </View>
        <SecondaryButton compact label="Get" onPress={onAct} />
      </View>
    );
  }
  return (
    <View style={styles.row}>
      <View style={styles.rowCopy}>
        <AppText role="bodyMedium">{plan.name}</AppText>
        <AppText role="secondary" tone="muted">
          Not signed in
        </AppText>
      </View>
      <SecondaryButton compact label="Sign in" onPress={onAct} />
    </View>
  );
}

const styles = StyleSheet.create({
  actions: { gap: space[10], marginTop: space[8] },
  content: { flexGrow: 1, gap: space[16], paddingTop: space[16] },
  header: { gap: space[6] },
  more: { gap: space[12] },
  row: {
    alignItems: "center",
    flexDirection: "row",
    gap: space[12],
    justifyContent: "space-between",
    minHeight: touchTarget + space[12],
    paddingHorizontal: space[14],
    paddingVertical: space[12],
  },
  rowActions: { alignItems: "center", flexDirection: "row", gap: space[8] },
  rowCopy: { flex: 1, gap: space[2], minWidth: 0 },
  rowPressed: { backgroundColor: color.surfacePressed, borderRadius: radius.sm },
  status: { alignItems: "center", flexDirection: "row", gap: space[10], paddingVertical: space[8] },
});
