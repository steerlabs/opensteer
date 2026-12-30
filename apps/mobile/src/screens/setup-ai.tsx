import {
  cloudAiLead,
  mutationIdempotencyKey,
  nextAccountName,
  planSignInMethod,
  setupAiRows,
  threadPlacementOptions,
  type HostClient,
  type HostSnapshot,
  type SetupAiRow,
} from "@opensteer/client/host";
import { useCloudAiAway, useHostSelector } from "@opensteer/client/react";
import { useIsFocused, useNavigation, type StaticScreenProps } from "@react-navigation/native";
import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { ActivityIndicator, Linking, Pressable, ScrollView, StyleSheet, View } from "react-native";
import { useShowTab } from "../tabs/viewer-open.js";
import { color, space, touchTarget } from "../theme.js";
import { ProviderMark } from "../thread/settings/engine-mark.js";
import { failureWords } from "../ui/client-feedback.js";
import { useContentInsets } from "../ui/pane.js";
import { useHostValue } from "../ui/mobile-client-context.js";
import { AppText, DisplayTitle, Notice, RowGroup, SecondaryButton } from "../ui/primitives.js";
import { Screen, useReadingColumn } from "../ui/screen.js";
import { Symbol } from "../ui/symbol.js";
import { DeploymentGate, useAttachedHost } from "./deployment-gate.js";
import { placementSignIn, useAccountSignIn } from "./use-account-sign-in.js";

type PlanRow = Extract<SetupAiRow, { kind: "plan" }>;

export type SetupAiParams = {
  readonly add?: boolean;
  readonly deploymentId: string;
};

function aiSetupPrompt(snapshot: HostSnapshot) {
  if (snapshot.connection !== "connected") return "idle";
  const { personalSettings } = snapshot;
  if (personalSettings === null) return "waiting";
  if (personalSettings.aiSetup !== "due") return "idle";
  const main = snapshot.environments.find((env) => env.kind === "main");
  return !main ? "waiting" : main.connected ? "open" : "idle";
}

/** Hold the notifications intro while the Home's answer is on its way. */
export function useAiSetup(hostClient: HostClient | null, deploymentId: string): boolean {
  const navigation = useNavigation();
  const focused = useIsFocused();
  const prompt = useHostValue(hostClient, aiSetupPrompt, "idle");
  useEffect(() => {
    if (prompt === "open" && focused) navigation.navigate("SetupAi", { deploymentId });
  }, [deploymentId, prompt, focused, navigation]);
  return prompt !== "idle";
}

export function SetupAiScreen({ route }: StaticScreenProps<SetupAiParams>): ReactNode {
  const { deploymentId } = route.params;
  const hostClient = useAttachedHost(deploymentId);
  return hostClient === null ? (
    <DeploymentGate deploymentId={deploymentId} />
  ) : (
    <SetupAiBody
      add={route.params.add === true}
      deploymentId={deploymentId}
      hostClient={hostClient}
    />
  );
}

function SetupAiBody(props: {
  readonly add: boolean;
  readonly deploymentId: string;
  readonly hostClient: HostClient;
}): ReactNode {
  const { add, deploymentId, hostClient } = props;
  const navigation = useNavigation();
  const insets = useContentInsets();
  const column = useReadingColumn();
  const showTab = useShowTab(deploymentId);
  const environments = useHostSelector(hostClient, (s) => s.environments);
  const harnesses = useHostSelector(hostClient, (s) => s.harnesses);
  const done = useHostSelector(hostClient, (s) => s.personalSettings?.aiSetup === "done");
  const placements = useMemo(
    () => threadPlacementOptions(environments, harnesses),
    [environments, harnesses],
  );
  const { more: otherRows, rows: allRows } = useMemo(
    () => setupAiRows(placements, environments, { preferBrowser: false }),
    [placements, environments],
  );
  const main = environments.find((environment) => environment.kind === "main") ?? null;
  const cloudAway = useCloudAiAway(hostClient, main);
  const accountsKnown = useHostSelector(
    hostClient,
    (s) => s.loadedResources.includes("harness") && s.loadedResources.includes("harness-catalog"),
  );
  const discovering =
    main === null || (main.connected && (main.harnessDrivers.length === 0 || !accountsKnown));
  const offline = main !== null && !main.connected;
  const more = otherRows.filter((row) => row.kind === "plan");
  const rows = allRows.filter((row) => row.kind === "plan");
  const [moreOpen, setMoreOpen] = useState(false);
  const shown = moreOpen || rows.length === 0 ? [...rows, ...more] : rows;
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

  const act = (row: PlanRow): void => {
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
      const taken = harnesses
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

  const focused = useIsFocused();
  const signingIn = signIn.sheet !== null;
  // Skip marks setup done while this is still in front: going back again would close what is under.
  const leaving = useRef(false);
  useEffect(() => {
    if (add) return;
    if (done) {
      if (leaving.current || !focused || signingIn || !navigation.canGoBack()) return;
      leaving.current = true;
      navigation.goBack();
      return;
    }
    // Skip, a swipe and Android Back go back from here. A notification or link that replaces the
    // screens is no answer, so setup is still offered the next time Home is in front.
    return navigation.addListener("beforeRemove", ({ data }) => {
      leaving.current = true;
      if (data.action.type !== "GO_BACK" && data.action.type !== "POP") return;
      void hostClient.finishAiSetup().catch(() => undefined);
    });
  }, [add, done, focused, hostClient, navigation, signingIn]);

  const renderRow = (row: PlanRow): ReactNode => (
    <SetupAiRowView
      installError={installErrors[row.plan.id] ?? null}
      installing={startingInstall.includes(row.plan.id)}
      key={row.key}
      onAct={() => act(row)}
      onOpenDocs={(url) => void Linking.openURL(url).catch(() => undefined)}
      row={row}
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
        {!add ? (
          <View style={styles.header}>
            <DisplayTitle size="small">Which AI do you already pay for?</DisplayTitle>
            <AppText role="secondary" tone="soft">
              {main?.managedWorkspace
                ? cloudAiLead(main)
                : "Sign in to one and your agents start with it. You can add more later."}
            </AppText>
          </View>
        ) : null}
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
            {shown.length > 0 ? (
              <RowGroup>
                {[
                  ...shown.map(renderRow),
                  shown.length === rows.length && more.length > 0 ? (
                    <Pressable
                      accessibilityRole="button"
                      accessibilityState={{ expanded: false }}
                      key="more"
                      onPress={() => setMoreOpen(true)}
                      style={({ pressed }) => [styles.row, pressed && styles.rowPressed]}
                    >
                      <View style={styles.plus}>
                        <Symbol name="plus" size={17} tint={color.textSoft} />
                      </View>
                      <RowWords
                        detail={more.map(({ plan }) => plan.name).join(", ")}
                        name="Another AI"
                      />
                      <Symbol name="chevron.down" size={13} tint={color.muted} weight="semibold" />
                    </Pressable>
                  ) : null,
                ]}
              </RowGroup>
            ) : offline ? (
              <View style={styles.status}>
                {cloudAway ? null : <ActivityIndicator color={color.muted} />}
                <AppText role="secondary" tone="soft">
                  {cloudAway?.text ?? `Reconnecting to ${main?.name ?? "this computer"}…`}
                </AppText>
                {cloudAway?.action ? (
                  <SecondaryButton
                    compact
                    label={cloudAway.action.label}
                    onPress={cloudAway.action.run}
                  />
                ) : null}
              </View>
            ) : (
              <AppText role="secondary" tone="muted">
                {add
                  ? "No other AI to add here. For a second account, go to Settings → AI."
                  : `No AI is available on ${main?.name ?? "this computer"} yet.`}
              </AppText>
            )}
          </>
        )}
      </ScrollView>
      {signIn.sheet}
    </Screen>
  );
}

function SetupAiRowView(props: {
  readonly installError: string | null;
  readonly installing: boolean;
  readonly onAct: () => void;
  readonly onOpenDocs: (url: string) => void;
  readonly row: PlanRow;
}): ReactNode {
  const { installError, installing, onAct, onOpenDocs, row } = props;
  const { action, plan } = row;
  const busy =
    action.kind === "working" ||
    (action.kind === "install" && (installing || action.status === "installing"));
  const failure =
    action.kind === "install" && !busy
      ? (installError ?? (action.status === "failed" ? (action.detail ?? null) : null))
      : null;
  const failed = failure !== null || (action.kind === "install" && action.status === "failed");
  const docs = failed && action.kind === "install" ? action.installUrl : null;
  const step = busy ? null : stepLabel(action.kind, failed);
  return (
    <View style={styles.row}>
      <RowCopy
        danger={failure !== null}
        detail={
          action.kind === "working"
            ? "Getting ready…"
            : busy
              ? "Installing…"
              : action.kind === "attention"
                ? action.detail
                : (failure ?? (step === "Sign in" ? null : "Not on this computer"))
        }
        name={plan.name}
        providerId={plan.providerId}
      />
      {busy ? <ActivityIndicator color={color.muted} /> : null}
      {step === null ? null : (
        <View style={styles.rowActions}>
          {docs === null ? null : (
            <SecondaryButton
              accessibilityLabel={`Docs · ${plan.name}`}
              compact
              label="Docs"
              onPress={() => onOpenDocs(docs)}
            />
          )}
          <SecondaryButton
            accessibilityLabel={`${step} · ${plan.name}`}
            compact
            label={step}
            onPress={onAct}
          />
        </View>
      )}
    </View>
  );
}

function stepLabel(kind: PlanRow["action"]["kind"], failed: boolean): string | null {
  switch (kind) {
    case "add":
    case "sign-in":
      return "Sign in";
    case "get":
      return "Get";
    case "install":
      return failed ? "Try again" : "Install";
    case "attention":
    case "working":
      return null;
  }
}

function RowCopy(props: {
  readonly danger?: boolean;
  readonly detail: string | null;
  readonly name: string;
  readonly providerId: string | null;
}): ReactNode {
  return (
    <>
      <ProviderMark providerId={props.providerId} size={20} />
      <RowWords danger={props.danger === true} detail={props.detail} name={props.name} />
    </>
  );
}

function RowWords(props: {
  readonly danger?: boolean;
  readonly detail: string | null;
  readonly name: string;
}): ReactNode {
  return (
    <View style={styles.rowCopy}>
      <AppText role="bodyMedium">{props.name}</AppText>
      {props.detail ? (
        <AppText role="secondary" tone={props.danger ? "danger" : "muted"}>
          {props.detail}
        </AppText>
      ) : null}
    </View>
  );
}

const styles = StyleSheet.create({
  content: { flexGrow: 1, gap: space[16], paddingTop: space[16] },
  header: { gap: space[6] },
  /** As wide as a provider's mark, so every name starts on one line. */
  plus: { alignItems: "center", width: space[20] },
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
  rowPressed: { backgroundColor: color.surfacePressed },
  status: { alignItems: "center", flexDirection: "row", gap: space[10], paddingVertical: space[8] },
});
