import { clientIssue, presentClientIssue } from "@opensteer/client/feedback";
import { hostsDeployment } from "@opensteer/client/computers";
import {
  agentSignInLink,
  companyRefuses,
  connectedAgentIdentity,
  accountRefreshRequest,
  applyTaskExecution,
  hostMessageOutbox,
  newTaskExecution,
  FAVORITES_BROWSER_ID,
  modelSettings,
  routeOnAccount,
  routePreferenceEntry,
  withSetting,
  accessModeOptions,
  connectionModeDescriptions,
  accessModeUnavailableReason,
  placementForSelection,
  selectionForRoute,
  selectionForModel,
  threadPlacementOptions,
  unwrapRpcResult,
  type ExecutionSelection,
  type HostClient,
  type HostSnapshot,
  type ExecutionRoute,
  type ThreadPlacementOption,
  type ThreadSummary,
} from "@opensteer/client/host";
import { useConnectedAgents, useHostSnapshot, useTaskExecution } from "@opensteer/client/react";
import { voiceAccountEligible, voiceHistoryMode } from "@opensteer/client/voice";
import type { ThreadAccessMode } from "@opensteer/core";
import { useFocusEffect, useNavigation, type StaticScreenProps } from "@react-navigation/native";
import * as Haptics from "expo-haptics";
import {
  useCallback,
  useDeferredValue,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
  type RefObject,
} from "react";
import { BackHandler, StyleSheet, View } from "react-native";
import { newTaskDraftKey } from "../client/thread-drafts.js";
import { newTaskDraftId } from "../home/home-draft.js";
import { space } from "../theme.js";
import {
  cancelFirstMessagePickerAttempt,
  finishFirstMessagePickerAttempt,
} from "../thread/first-message-picker-attempt.js";
import {
  buildThreadModelPicker,
  settingsDisabledReason,
  type AccountRef,
  type AccountRow,
  type ModelRow,
  type PickerStep,
  type ThreadModelPicker,
} from "../thread/settings/settings-controller.js";
import { useDraftPick } from "../thread/use-draft-pick.js";
import { useConnectionReady } from "../ui/connection-live.js";
import { useMobileClient } from "../ui/mobile-client-context.js";
import { SheetBar } from "../ui/sheet-bar.js";
import { ActionLine } from "../ui/action-line.js";
import { AppText, Notice, SecondaryButton } from "../ui/primitives.js";
import { SearchField } from "../ui/search-field.js";
import { SheetGroup, SheetScroll } from "../ui/sheet-scroll.js";
import {
  AccountRail,
  ConversationLink,
  EngineRail,
  ModelChoice,
  modelOptionRows,
  ModelsHeader,
  OlderModels,
  PickerChoice,
  ProviderHeader,
  type ConnectChoice,
  RecoveryRow,
  UpdateRequired,
  useRowBudget,
} from "../thread/settings/model-picker-view.js";
import { useAttachedHost } from "./deployment-gate.js";
import { ConnectionSheetGate, DeploymentSheetGate } from "./sheet-gate.js";
import { placementSignIn, useAccountSignInStep } from "./use-account-sign-in.js";

export type ThreadSettingsScreenProps = StaticScreenProps<{
  readonly deploymentId: string;
  readonly threadId: string;
  readonly conversation?: boolean;
}>;

export type NewThreadScreenProps = StaticScreenProps<{
  readonly conversation?: boolean;
  readonly deploymentId: string;
  readonly environmentId?: string;
  /** The draft is the manager's being set up, not the new task's. */
  readonly manager?: boolean;
  /** The Send whose choice this sheet answers, when Send opened it. */
  readonly pickerAttemptId?: string;
}>;

/** The route gate prevents an old sheet from ever subscribing to a replacement Host. */
export function ThreadSettingsScreen(props: ThreadSettingsScreenProps): ReactNode {
  const { deploymentId, threadId, conversation } = props.route.params;
  const hostClient = useAttachedHost(deploymentId);
  if (hostClient === null)
    return <DeploymentSheetGate deploymentId={deploymentId} title={pickerSheetTitle} />;
  return (
    <SubscribedThreadSettings
      conversation={conversation ?? false}
      deploymentId={deploymentId}
      hostClient={hostClient}
      key={`${deploymentId}:${threadId}`}
      threadId={threadId}
    />
  );
}

function SubscribedThreadSettings(props: {
  readonly conversation: boolean;
  readonly deploymentId: string;
  readonly hostClient: HostClient;
  readonly threadId: string;
}): ReactNode {
  const { snapshot } = useHostSnapshot(props.hostClient);
  const navigation = useNavigation();
  const ready = useConnectionReady(props.hostClient.connection);
  const userId = snapshot.user?.id ?? null;
  const thread = snapshot.threads.find(({ id }) => id === props.threadId) ?? null;
  if (readOnlyVoice(snapshot, props.threadId)) {
    return <UnavailableSheet detail={earlierCalls} onDone={() => navigation.goBack()} />;
  }
  // Deleted is the computer's to say: until it has, a task this phone doesn't hold only waits.
  if (thread === null && !ready && snapshot.threadLookups[props.threadId] !== "missing")
    return (
      <ConnectionSheetGate
        connection={props.hostClient.connection}
        missing="This task isn't saved on this phone, so it needs a connection to open."
        title={pickerSheetTitle}
      />
    );
  if (thread === null || userId === null) {
    const loading =
      snapshot.connection !== "offline" && snapshot.threadLookups[props.threadId] === undefined;
    return (
      <UnavailableSheet
        {...(loading
          ? {}
          : { detail: "It may have been deleted, or it belongs to another Opensteer." })}
        onDone={() => navigation.goBack()}
      />
    );
  }
  return (
    <ModelPickerForUser
      {...props}
      key={`${props.deploymentId}:${userId}:${props.threadId}`}
      snapshot={snapshot}
      thread={thread}
      userId={userId}
    />
  );
}

const earlierCalls = "These calls are saved in Voice history. Their settings can’t be changed.";
function readOnlyVoice(snapshot: HostSnapshot, id: string) {
  const mode = voiceHistoryMode(snapshot, id);
  return mode === "previous" || mode === "removed";
}

interface PickerForUserProps {
  readonly conversation: boolean;
  readonly deploymentId: string;
  readonly hostClient: HostClient;
  readonly snapshot: HostSnapshot;
  readonly thread: ThreadSummary;
  readonly threadId: string;
  readonly userId: string;
}

const firstStep: PickerStep = { kind: "engines" };
const noneShown: ReadonlySet<string> = new Set();

function toggled(set: ReadonlySet<string>, key: string): ReadonlySet<string> {
  const next = new Set(set);
  if (!next.delete(key)) next.add(key);
  return next;
}

/** Where the reader is in the picker: looking around changes nothing the conversation runs on. */
function usePickerBrowsing(conversation: boolean, onMove: () => void) {
  const [step, setStep] = useState<PickerStep>(conversation ? { kind: "conversation" } : firstStep);
  const [query, setQuery] = useState("");
  const [expandedProviders, setExpandedProviders] = useState<ReadonlySet<string> | null>(null);
  const [olderShown, setOlderShown] = useState<ReadonlySet<string>>(noneShown);
  // A model with something to set keeps the sheet open for it, and Done is then the way out.
  const [picked, setPicked] = useState(false);
  // The computers whose models were looked at again since the sheet opened.
  const revalidated = useRef<Set<string>>(new Set());
  // The field keeps up with typing however many models there are to rank.
  const ranked = useDeferredValue(query);
  const goToStep = useCallback(
    (next: PickerStep): void => {
      setStep(next);
      setQuery("");
      setExpandedProviders(null);
      setOlderShown(noneShown);
      onMove();
    },
    [onMove],
  );
  return {
    back: useCallback(() => goToStep(firstStep), [goToStep]),
    build: useMemo(
      () => ({ expandedProviders, olderShown, query: ranked, step }),
      [expandedProviders, olderShown, ranked, step],
    ),
    goToStep,
    markPicked: useCallback(() => setPicked(true), []),
    picked,
    query,
    revalidated,
    setQuery,
    step,
    toggleOlder: useCallback((key: string) => setOlderShown((shown) => toggled(shown, key)), []),
    /** The menu decides what starts open; the first tap takes over from what it opened. */
    toggleProvider: (picker: ThreadModelPicker, id: string): void =>
      setExpandedProviders((chosen) =>
        toggled(
          chosen ??
            new Set(
              picker.menu.subProviderGroups
                .filter(({ expanded }) => expanded)
                .map(({ subProvider }) => subProvider.id),
            ),
          id,
        ),
      ),
  };
}
type PickerBrowsing = ReturnType<typeof usePickerBrowsing>;

/** Whether picking this model leaves something to set, so the sheet stays for it. */
function hasSettings(route: ExecutionRoute): boolean {
  return modelSettings(route.model, {}).length > 0;
}

/** Turns what the reader taps into the whole choice it makes. */
function usePickerChoices(input: {
  readonly close: () => void;
  readonly displayed: ExecutionSelection | null;
  readonly history: HostSnapshot["executionPreferences"]["history"];
  readonly onFailure: (words: string) => void;
  readonly onPick: (selection: ExecutionSelection) => void;
  readonly picker: ThreadModelPicker;
}) {
  const latest = useRef(input);
  latest.current = input;
  const { currentRoute } = input.picker;
  return {
    chooseAccount: useCallback((row: AccountRow): void => {
      const { displayed, history, onFailure, onPick } = latest.current;
      if (row.selected) return;
      if (row.action.kind !== "choose-model") return onFailure(row.action.reason);
      const route = routeOnAccount(row.placement, displayed, history);
      if (!route) return;
      onPick(selectionForRoute(route, displayed, history));
      void Haptics.selectionAsync();
    }, []),
    chooseModel: useCallback((row: ModelRow): void => {
      const { close, displayed, history, onFailure, onPick } = latest.current;
      if (row.unavailable !== null) return onFailure(row.unavailable);
      onPick(selectionForRoute(row.route, displayed, history));
      void Haptics.selectionAsync();
      if (!hasSettings(row.route)) close();
    }, []),
    changeOption: useCallback(
      (id: string, value: boolean | string): void => {
        const { displayed, onFailure, onPick, picker } = latest.current;
        const route = picker.currentRoute;
        if (route === null || displayed === null) return;
        // An option menu can outlive a choice made on another device. Its old value never brings
        // the old account or model back.
        if (
          route.placement.harnessInstanceId !== currentRoute?.placement.harnessInstanceId ||
          route.model.providerId !== currentRoute.model.providerId ||
          route.model.modelId !== currentRoute.model.modelId
        )
          return onFailure(
            "The selected model or account changed. Review its options and try again.",
          );
        onPick({
          ...displayed,
          modelSelection: selectionForModel(
            route.model,
            withSetting(
              route.model,
              displayed.modelSelection.options,
              typeof value === "boolean" ? { id, on: value } : { id, value },
            ),
          ),
        });
      },
      [currentRoute],
    ),
  };
}

/** The hardware Back button leaves the inner step first, only while the sheet is in front. */
function useStepBack(step: PickerStep, back: () => void): void {
  useFocusEffect(
    useCallback(() => {
      if (step.kind === "engines") return undefined;
      const subscription = BackHandler.addEventListener("hardwareBackPress", () => {
        back();
        return true;
      });
      return () => subscription.remove();
    }, [back, step.kind]),
  );
}

/**
 * The AI of a task's next message. A pick edits that message's draft, so nothing is confirmed
 * here and nothing waits for the computer. Voice sends no message to carry one, so there it
 * becomes the conversation's own at once.
 */
function ModelPickerForUser(props: PickerForUserProps): ReactNode {
  const navigation = useNavigation();
  const { drafts } = useMobileClient();
  const { hostClient, snapshot, thread, threadId } = props;
  const [failure, setFailure] = useState<string | null>(null);
  const browsing = usePickerBrowsing(
    props.conversation,
    useCallback(() => setFailure(null), []),
  );
  const { back, step } = browsing;
  useStepBack(step, back);
  const close = useCallback((): void => {
    if (navigation.isFocused()) navigation.goBack();
  }, [navigation]);
  const voice = snapshot.voiceThreadId === threadId;
  const placements = useMemo(() => threadPlacements(snapshot, thread), [snapshot, thread]);
  const control = useTaskExecution({
    client: hostClient,
    draft: useDraftPick(drafts, props.deploymentId, props.userId, threadId),
    onError: useCallback((error: unknown) => setFailure(changeFailure(error)), []),
    outbox: hostMessageOutbox(hostClient),
    placements,
    thread,
  });
  const { accessMode, keptAccessMode } = control;
  // Shown at once, while it is on its way to the computer.
  const [applying, setApplying] = useState<ExecutionSelection | null>(null);
  const selection = applying ?? control.selection;
  const applyNow = (next: ExecutionSelection): void => {
    if (applying) return;
    setApplying(next);
    setFailure(null);
    void applyTaskExecution(hostClient, thread, next, placements)
      .catch((error: unknown) => setFailure(changeFailure(error)))
      .finally(() => setApplying(null));
  };
  const picker = useMemo(
    () =>
      buildThreadModelPicker({
        accessMode: keptAccessMode,
        placements,
        preferences: snapshot.executionPreferences,
        ...browsing.build,
        subject: { kind: "thread", selection, thread },
      }),
    [browsing.build, keptAccessMode, placements, selection, snapshot.executionPreferences, thread],
  );
  const { changeOption, chooseAccount, chooseModel } = usePickerChoices({
    close,
    displayed: selection,
    history: snapshot.executionPreferences.history,
    onFailure: setFailure,
    onPick: voice ? applyNow : control.pick,
    picker,
  });

  return (
    <ModelPickerList
      onUpdateEngine={() => navigation.navigate("SettingsAI", { deploymentId: props.deploymentId })}
      accessMode={accessMode}
      accessPlacement={placementForSelection(placements, selection)}
      onChangeAccess={control.pickAccessMode}
      startedByOther={thread.startedByOther}
      disabledReason={applying ? "Updating thread settings…" : settingsDisabledReason(thread)}
      failure={failure}
      hostClient={hostClient}
      onFailure={setFailure}
      footer={
        voice || control.freshContext ? null : (
          <SecondaryButton
            disabled={thread.status === "archived"}
            label="Clear context for the next message"
            onPress={() => {
              control.setFreshContext(true);
              close();
            }}
          />
        )
      }
      onAccount={chooseAccount}
      onBack={step.kind === "engines" ? null : back}
      onChangeOption={changeOption}
      onClose={close}
      onDismissFailure={() => setFailure(null)}
      onModel={chooseModel}
      browsing={browsing}
      picker={picker}
      engineFixed={
        voice && placements.every(({ driverKind }) => driverKind === placements[0]?.driverKind)
      }
    />
  );
}

/**
 * Where a Thread can run from its own computer. Voice offers the same accounts
 * the call can actually start on, including drivers added by this computer.
 */
function threadPlacements(
  snapshot: Pick<HostSnapshot, "environments" | "harnesses" | "voiceThreadId">,
  thread: ThreadSummary,
): readonly ThreadPlacementOption[] {
  return threadPlacementOptions(snapshot.environments, snapshot.harnesses).filter(
    (placement) =>
      placement.environmentId === thread.environmentId &&
      (snapshot.voiceThreadId !== thread.id ||
        voiceAccountEligible(snapshot, placement.harnessInstanceId)),
  );
}

interface CurrentSettingsProps {
  readonly accessMode: ThreadAccessMode;
  readonly accessPlacement: ThreadPlacementOption | null;
  readonly onChangeAccess: (mode: ThreadAccessMode) => void;
  readonly startedByOther?: boolean | undefined;
}

function ModelPickerList(
  props: CurrentSettingsProps & {
    readonly connect?: ConnectChoice | undefined;
    readonly disabledReason: string | null;
    /** This Thread cannot change engines, so the picker offers only models. */
    readonly engineFixed?: boolean;
    readonly failure: string | null;
    /** Under this conversation's access and account, what else it offers. */
    readonly footer?: ReactNode;
    readonly hostClient: HostClient;
    readonly onAccount: (row: AccountRow) => void;
    readonly onBack: (() => void) | null;
    readonly onChangeOption: (id: string, value: boolean | string) => void;
    readonly onClose: () => void;
    readonly onDismissFailure: () => void;
    readonly onFailure: (failure: string | null) => void;
    readonly onModel: (row: ModelRow) => void;
    /** Opens the settings an engine is updated in. */
    readonly onUpdateEngine: () => void;
    readonly browsing: PickerBrowsing;
    readonly picker: ThreadModelPicker;
  },
): ReactNode {
  const [refreshingKey, setRefreshingKey] = useState<string | null>(null);
  const refreshing = useRef(false);
  const mounted = useRef(false);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  const [signedIn, setSignedIn] = useState<string | null>(null);
  // Signing in is a step of this sheet, never a sheet over it; it ends back here.
  const accountSignIn = useAccountSignInStep(
    props.hostClient,
    (outcome) => {
      if (outcome.kind === "done") setSignedIn(outcome.message);
      else props.onFailure(outcome.message);
    },
    { onCloseSheet: props.onClose },
  );
  const signInTo = (placement: ThreadPlacementOption): void => {
    if (props.disabledReason !== null) return;
    setSignedIn(null);
    props.onFailure(null);
    accountSignIn.signIn(placementSignIn(placement));
  };
  const chooseAccount = (row: AccountRow): void => {
    if (row.action.kind === "sign-in") {
      signInTo(row.placement);
      return;
    }
    if (row.action.kind !== "refresh") {
      props.onAccount(row);
      return;
    }
    checkAgain(row.key, row.placement, false);
  };
  const checkAgain = (key: string, account: AccountRef, force: boolean): void => {
    if (refreshing.current || props.disabledReason !== null) return;
    refreshing.current = true;
    setRefreshingKey(key);
    props.onFailure(null);
    void refreshCatalogs(props.hostClient, {
      environmentId: account.environmentId,
      harnessInstanceId: account.harnessInstanceId,
      ...(force ? { force } : {}),
    })
      .catch((error: unknown) => {
        if (mounted.current)
          props.onFailure(
            clientIssue(error, { operation: "refresh", label: "models" }) === null
              ? null
              : presentClientIssue({ code: "refresh-failed", resource: "models" }).title,
          );
      })
      .finally(() => {
        refreshing.current = false;
        if (mounted.current) setRefreshingKey(null);
      });
  };
  const { browsing, picker } = props;
  const ready = useConnectionReady(props.hostClient.connection);
  useQuietRefresh(props.hostClient, ready, picker.menu.account, browsing.revalidated);
  const latest = useRef({ picker, props });
  latest.current = { picker, props };
  const rowFor = (key: string): ModelRow | undefined =>
    latest.current.picker.models.find((row) => row.key === key);
  const choose = useCallback((key: string): void => {
    const row = rowFor(key);
    if (row === undefined) return;
    latest.current.props.browsing.markPicked();
    latest.current.props.onModel(row);
  }, []);
  const favorite = useCallback((key: string): void => {
    const row = rowFor(key);
    if (row === undefined) return;
    const { hostClient, onFailure } = latest.current.props;
    void Haptics.selectionAsync();
    void hostClient
      .rememberExecution({
        favorite: { entry: routePreferenceEntry(row.route), pinned: !row.favorite },
      })
      .catch((error: unknown) => {
        if (mounted.current) onFailure(changeFailure(error));
      });
  }, []);
  const budget = useRowBudget(
    picker.models.length,
    `${picker.menu.browsed?.driverKind ?? ""}/${picker.menu.account?.harnessInstanceId ?? ""}`,
  );
  if (accountSignIn.step !== null) return accountSignIn.step;
  // No AI to pick is the computer's to say: until it has, a picker with none only waits.
  if (!ready && picker.menu.engines.length === 0)
    return (
      <ConnectionSheetGate
        connection={props.hostClient.connection}
        missing="Your AIs aren't saved on this phone, so they need a connection to show."
        title={pickerSheetTitle}
      />
    );
  const conversation = picker.step.kind === "conversation";
  const disabled = props.disabledReason !== null || refreshingKey !== null;
  const access = accessModeOptions.find((o) => o.mode === props.accessMode);
  // A search spans every AI, so while one is typed the agents above it have nothing to narrow.
  const searching = picker.menu.results !== null;
  const fixed = props.engineFixed === true;
  const { account, engineAccounts } = picker.menu;
  const { recovery } = picker;
  const openSettings = modelOptionRows({
    disabledReason: props.disabledReason,
    onChange: props.onChangeOption,
    onDone: browsing.picked ? props.onClose : null,
    options: picker.options,
  });
  // The settings open under the row that is in force, while it is on show.
  const settled = picker.models.find(({ selected }) => selected)?.key ?? null;
  let left = budget;
  const modelRows = (rows: readonly ModelRow[]): ReactNode[] => {
    const drawn = rows.slice(0, Math.max(0, left));
    left -= rows.length;
    return drawn.flatMap((row) => [
      <ModelChoice
        detail={row.unavailable ?? row.detail}
        disabled={disabled || row.unavailable !== null}
        favorite={row.favorite}
        isNew={row.isNew}
        key={row.key}
        onFavorite={row.alias ? null : favorite}
        onPress={choose}
        rowKey={row.key}
        selected={row.selected}
        title={row.title}
      />,
      ...(row.key === settled ? openSettings : []),
    ]);
  };
  // The bar is the list's held first child and the list is the sheet's own child, as
  // `SheetScroll` builds every sheet: iOS sizes that list to each detent, so anything pinned
  // beside it would stay where the smaller detent left it. What this conversation runs with is
  // therefore a row in the list, not a footer.
  return (
    <SheetScroll
      bar={
        <SheetBar
          {...(props.onBack === null
            ? {}
            : { back: { hint: "Shows every AI", onPress: props.onBack } })}
          onClose={props.onClose}
          title={conversation ? "This conversation" : "AI"}
        />
      }
    >
      {props.disabledReason ? (
        <AppText role="secondary" tone="muted">
          {props.disabledReason}
        </AppText>
      ) : null}
      {props.failure ? (
        <ActionLine
          line={{ key: props.failure, text: props.failure, tone: "muted", haptic: "warning" }}
          onDismiss={props.onDismissFailure}
        />
      ) : null}
      {signedIn === null ? null : (
        <AppText role="caption" tone="muted">
          {signedIn}
        </AppText>
      )}
      {conversation ? (
        <>
          <SheetGroup label="Access">
            {accessModeOptions.map((option) => {
              const reason = accessModeUnavailableReason(
                option.mode,
                props.accessPlacement ?? { accessModes: null, engineName: "This agent" },
              );
              return (
                <PickerChoice
                  detail={
                    reason ??
                    (props.startedByOther
                      ? connectionModeDescriptions[option.mode]
                      : option.description)
                  }
                  disabled={disabled || reason !== null}
                  key={option.mode}
                  onPress={() => props.onChangeAccess(option.mode)}
                  selected={option.mode === props.accessMode}
                  title={option.label}
                />
              );
            })}
          </SheetGroup>
          <SheetGroup label="Account">
            {picker.accounts.map((row) => (
              <PickerChoice
                detail={row.detail}
                detailTone={row.exhausted ? "danger" : "muted"}
                disabled={disabled}
                key={row.key}
                limits={row.limits}
                onPress={() => chooseAccount(row)}
                selected={row.selected}
                title={row.title}
              />
            ))}
          </SheetGroup>
          {props.footer}
        </>
      ) : (
        <>
          <SearchField
            accessibilityHint="Narrows the models of every AI to those that match"
            label="Search all AIs"
            onChange={browsing.setQuery}
            placeholder="Search all AIs"
            value={browsing.query}
          />
          {fixed || searching ? null : (
            <EngineRail
              browsed={
                picker.menu.browsingFavorites
                  ? FAVORITES_BROWSER_ID
                  : (picker.menu.browsed?.driverKind ?? null)
              }
              engines={picker.menu.engines}
              favorites={picker.menu.favorites.length > 0}
              onEngine={(driverKind) => browsing.goToStep({ kind: "engines", driverKind })}
            />
          )}
          {!searching && account !== null && engineAccounts.length > 1 ? (
            <AccountRail
              accounts={engineAccounts}
              browsed={account}
              onAccount={(ref) =>
                browsing.goToStep({ kind: "engines", driverKind: account.driverKind, account: ref })
              }
            />
          ) : null}
          {picker.unavailableCurrent && !searching ? (
            <Notice
              title={picker.unavailableCurrent.title}
              detail={picker.unavailableCurrent.detail}
              tone="neutral"
            />
          ) : null}
          {recovery === null ? null : (
            <RecoveryRow
              busy={refreshingKey === "recovery"}
              connect={props.connect}
              disabled={disabled}
              onPress={() => {
                if (recovery.action?.kind === "sign-in") signInTo(recovery.placement);
                else checkAgain("recovery", recovery.placement, false);
              }}
              recovery={recovery}
            />
          )}
          {picker.menu.updatesRequired.map((update) => (
            <UpdateRequired key={update.key} onUpdate={props.onUpdateEngine} update={update} />
          ))}
          {searching && picker.models.length === 0 ? (
            <AppText role="secondary" style={styles.empty} tone="muted">
              No models match “{browsing.query.trim()}”.
            </AppText>
          ) : searching || picker.menu.browsingFavorites ? (
            <SheetGroup label={searching ? "Matches" : "Favorites"}>
              {picker.sections.flatMap(({ rows }) => modelRows(rows))}
            </SheetGroup>
          ) : (
            <View style={styles.models}>
              {account?.available ? (
                <ModelsHeader
                  disabled={props.disabledReason !== null}
                  freshness={picker.menu.freshness}
                  onRefresh={() => checkAgain("models", account, true)}
                  refreshing={refreshingKey === "models"}
                />
              ) : null}
              {picker.sections.map((section) => (
                <SheetGroup key={section.key}>
                  {section.provider === null ? null : (
                    <ProviderHeader
                      disabled={disabled}
                      onSignIn={(methodId) => {
                        if (account === null) return;
                        setSignedIn(null);
                        props.onFailure(null);
                        accountSignIn.signIn({
                          ...placementSignIn(account),
                          selectMethod: (methods) =>
                            methods.find((method) => method.methodId === methodId)?.methodId,
                          title: `Sign in to ${section.provider!.label}`,
                        });
                      }}
                      onToggle={() => browsing.toggleProvider(picker, section.provider!.id)}
                      section={section}
                    />
                  )}
                  {section.expanded ? modelRows(section.rows) : null}
                  {section.expanded && section.olderShown ? modelRows(section.older) : null}
                  {section.expanded && section.older.length > 0 ? (
                    <OlderModels
                      count={section.older.length}
                      onPress={() => browsing.toggleOlder(section.key)}
                      shown={section.olderShown}
                    />
                  ) : null}
                </SheetGroup>
              ))}
            </View>
          )}
          {settled === null && !searching && openSettings.length > 0 ? (
            <SheetGroup label="Settings">{openSettings}</SheetGroup>
          ) : null}
          <ConversationLink
            access={access?.label ?? props.accessMode}
            account={picker.accounts.find((a) => a.selected)?.title ?? "Choose account"}
            locked={props.accessMode !== "full-access"}
            onPress={() => browsing.goToStep({ kind: "conversation" })}
          />
        </>
      )}
    </SheetScroll>
  );
}

/** Looks again at what an account, or every account on a computer, offers. */
async function refreshCatalogs(
  hostClient: HostClient,
  input: Parameters<typeof accountRefreshRequest>[0],
): Promise<void> {
  unwrapRpcResult(await hostClient.rpc["harness.catalog.refresh"](accountRefreshRequest(input)));
  await hostClient.refresh();
}

/**
 * Looks again once at each computer the reader comes to, under the list it already holds: the Home
 * skips anything it checked in the last few seconds. Nobody asked for it, so its failure is
 * nobody's news; the button beside the list is the one that reports.
 */
function useQuietRefresh(
  hostClient: HostClient,
  ready: boolean,
  account: ThreadPlacementOption | null,
  revalidated: RefObject<Set<string>>,
): void {
  const environmentId =
    account?.harnessAuthenticationAllowed && account.availability !== "disconnected"
      ? account.environmentId
      : null;
  useEffect(() => {
    if (!ready || environmentId === null || revalidated.current.has(environmentId)) return;
    revalidated.current.add(environmentId);
    refreshCatalogs(hostClient, { environmentId }).catch(() => undefined);
  }, [environmentId, hostClient, ready, revalidated]);
}

/**
 * Which AI a first message starts its Thread on, chosen before that Thread
 * exists. The pick is that message's draft's own, and Send carries it.
 */
export function NewThreadScreen(props: NewThreadScreenProps): ReactNode {
  const { deploymentId, environmentId, manager, pickerAttemptId, conversation } =
    props.route.params;
  const hostClient = useAttachedHost(deploymentId);
  const unavailable = hostClient === null;
  useEffect(() => {
    if (unavailable && pickerAttemptId !== undefined) {
      cancelFirstMessagePickerAttempt(pickerAttemptId);
    }
  }, [pickerAttemptId, unavailable]);
  if (hostClient === null)
    return <DeploymentSheetGate deploymentId={deploymentId} title={pickerSheetTitle} />;
  return (
    <SubscribedNewThread
      conversation={conversation ?? false}
      deploymentId={deploymentId}
      {...(environmentId === undefined ? {} : { environmentId })}
      hostClient={hostClient}
      key={deploymentId}
      {...(manager === undefined ? {} : { manager })}
      {...(pickerAttemptId === undefined ? {} : { pickerAttemptId })}
    />
  );
}

interface NewThreadProps {
  readonly conversation: boolean;
  readonly deploymentId: string;
  readonly environmentId?: string;
  readonly hostClient: HostClient;
  readonly manager?: boolean;
  readonly pickerAttemptId?: string;
}

/** The draft is one person's, so another sign-in under this sheet starts it over. */
function SubscribedNewThread(props: NewThreadProps): ReactNode {
  const { snapshot } = useHostSnapshot(props.hostClient);
  const navigation = useNavigation();
  const userId = snapshot.user?.id;
  return userId === undefined ? (
    <UnavailableSheet onDone={() => navigation.goBack()} />
  ) : (
    <NewThreadPicker {...props} key={userId} snapshot={snapshot} userId={userId} />
  );
}

function NewThreadPicker(
  props: NewThreadProps & { readonly snapshot: HostSnapshot; readonly userId: string },
): ReactNode {
  const { snapshot } = props;
  const navigation = useNavigation();
  const client = useMobileClient();
  const { drafts } = client;
  const [failure, setFailure] = useState<string | null>(null);
  const browsing = usePickerBrowsing(
    props.conversation,
    useCallback(() => setFailure(null), []),
  );
  const { back, step } = browsing;
  useStepBack(step, back);
  const mounted = useRef(false);
  const accepted = useRef<ExecutionSelection | null>(null);
  const { pick, write } = useDraftPick(
    drafts,
    props.deploymentId,
    props.userId,
    newTaskDraftKey(newTaskDraftId(props.manager)),
  );
  const preferences = snapshot.executionPreferences;
  const execution = useMemo(
    () => newTaskExecution({ ...snapshot, chosenEnvironmentId: props.environmentId ?? null }, pick),
    [pick, props.environmentId, snapshot],
  );
  const { keptAccessMode, placements } = execution;
  const displayed = execution.selection ?? execution.blocked;
  const picker = useMemo(
    () =>
      buildThreadModelPicker({
        accessMode: keptAccessMode,
        placements,
        preferences,
        ...browsing.build,
        subject: { kind: "draft", selection: displayed },
      }),
    [browsing.build, displayed, keptAccessMode, placements, preferences],
  );

  const account = picker.recovery?.action?.kind === "sign-in" ? picker.recovery.placement : null;
  const driver =
    !props.manager &&
    !companyRefuses(snapshot.company, "agents") &&
    (account?.driverKind === "claude" ||
      (account?.driverKind === "codex" && account.sourceId === "openai"))
      ? account.driverKind
      : null;
  const { connections } = useConnectedAgents(driver ? props.hostClient : null);
  const link =
    driver && connections
      ? agentSignInLink(
          driver,
          connections.map((row) => connectedAgentIdentity(row).providerId),
        )
      : null;

  const finishAttempt = useCallback(() => {
    if (props.pickerAttemptId === undefined) return;
    const current = client.getSnapshot().selection;
    finishFirstMessagePickerAttempt(
      props.pickerAttemptId,
      current.deploymentId === props.deploymentId &&
        current.hostClient === props.hostClient &&
        props.hostClient.getSnapshot().user?.id === props.userId
        ? accepted.current
        : null,
    );
  }, [client, props.deploymentId, props.hostClient, props.pickerAttemptId, props.userId]);
  useEffect(() => {
    mounted.current = true;
    const leaving = navigation.addListener("beforeRemove", (event) => {
      if (event.data.action.type === "GO_BACK" || event.data.action.type === "POP") {
        finishAttempt();
      } else if (props.pickerAttemptId !== undefined) {
        cancelFirstMessagePickerAttempt(props.pickerAttemptId);
      }
    });
    return () => {
      mounted.current = false;
      leaving();
      // A native sheet may tear down without emitting a removal event. React
      // StrictMode replays cleanup and setup in one turn; only a real unmount
      // remains unmounted when this microtask runs.
      void Promise.resolve().then(() => {
        if (!mounted.current) finishAttempt();
      });
    };
  }, [finishAttempt, navigation, props.pickerAttemptId]);

  const close = useCallback(() => {
    finishAttempt();
    navigation.goBack();
  }, [finishAttempt, navigation]);

  const { changeOption, chooseAccount, chooseModel } = usePickerChoices({
    close,
    displayed,
    history: preferences.history,
    onFailure: setFailure,
    onPick: (selection) => {
      accepted.current = selection;
      write({ ...pick, selection }, pick);
    },
    picker,
  });
  return (
    <ModelPickerList
      connect={
        link
          ? {
              ...link,
              computer:
                snapshot.machines.find(hostsDeployment)?.name ??
                snapshot.identityConfig?.deployment.name ??
                "your computer",
              onPress: () => {
                accepted.current = null;
                close();
                navigation.navigate("Agents", {
                  deploymentId: props.deploymentId,
                  connect: link.agent,
                });
              },
            }
          : undefined
      }
      onUpdateEngine={() => navigation.navigate("SettingsAI", { deploymentId: props.deploymentId })}
      accessMode={execution.accessMode}
      accessPlacement={displayed === null ? null : placementForSelection(placements, displayed)}
      onChangeAccess={(accessMode) => {
        accepted.current = execution.selection;
        write({ ...pick, accessMode }, pick);
      }}
      disabledReason={null}
      failure={failure}
      hostClient={props.hostClient}
      onFailure={setFailure}
      onAccount={chooseAccount}
      onBack={step.kind === "engines" ? null : back}
      onChangeOption={changeOption}
      onClose={close}
      onDismissFailure={() => setFailure(null)}
      onModel={chooseModel}
      browsing={browsing}
      picker={picker}
    />
  );
}

/** A change that didn't land, in the shared outcome words. */
function changeFailure(error: unknown): string | null {
  const issue = clientIssue(error, { operation: "action", label: "change this" });
  return issue === null ? null : presentClientIssue(issue).title;
}

/** The picker's name in its bar, before and while it has anything to pick from. */
const pickerSheetTitle = "AI";

function UnavailableSheet(props: {
  readonly detail?: string;
  readonly onDone: () => void;
}): ReactNode {
  return (
    <SheetScroll bar={<SheetBar onClose={props.onDone} title={pickerSheetTitle} />}>
      {props.detail === undefined ? (
        <AppText role="secondary" tone="muted">
          Opening this thread…
        </AppText>
      ) : (
        <Notice detail={props.detail} title="The model picker is unavailable" tone="neutral" />
      )}
    </SheetScroll>
  );
}

const styles = StyleSheet.create({
  empty: { paddingHorizontal: space[4], paddingVertical: space[16], textAlign: "center" },
  models: { gap: space[6] },
});
