import { canRespondToRequests } from "@opensteer/client/host";
import { useThreadHandoff, useThreadTranscript } from "@opensteer/client/react";
import { clientIssue, presentClientIssue } from "@opensteer/client/feedback";
import {
  accountRefreshRequest,
  reviewExecutionSwitch,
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
  resolveExecutionSelection,
  runsChosenExecution,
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
import { useHostSnapshot } from "@opensteer/client/react";
import { voiceAccountEligible, voiceHistoryMode } from "@opensteer/client/voice";
import type { ModelSelection, ThreadAccessMode } from "@opensteer/core";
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
import { BackHandler, Pressable, StyleSheet, View } from "react-native";
import { space, touchTarget } from "../theme.js";
import { firstMessageExecution } from "../thread/first-message.js";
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
import { useThreadMutation } from "../thread/thread-mutation-registry.js";
import type { MobileClientState } from "../client/mobile-client.js";
import { useConnectionReady } from "../ui/connection-live.js";
import { useMobileClient } from "../ui/mobile-client-context.js";
import { SheetBar } from "../ui/sheet-bar.js";
import { ActionLine } from "../ui/action-line.js";
import { unreadyIssue } from "../ui/client-feedback.js";
import { AppText, DisplayTitle, Notice, PrimaryButton, SecondaryButton } from "../ui/primitives.js";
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
  // Keeps the task's runs current, so a review can say whether a reply is in progress.
  useThreadTranscript(props.hostClient, props.threadId);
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
  if (thread === null) {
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
      key={`${props.deploymentId}:${userId ?? "signed-out"}:${props.threadId}`}
      snapshot={snapshot}
      thread={thread}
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
  // A model with something to set keeps the sheet open for it, and Done is then the way out. Kept
  // here, so it outlives the review a switch may stop for.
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

function ModelPickerForUser(props: PickerForUserProps): ReactNode {
  const navigation = useNavigation();
  const client = useMobileClient();
  const [failure, setFailure] = useState<string | null>(null);
  const browsing = usePickerBrowsing(
    props.conversation,
    useCallback(() => setFailure(null), []),
  );
  const { back, step } = browsing;
  const [applyingKey, setApplyingKey] = useState<string | null>(null);
  // A choice that would start the AI fresh, held until the reader has read
  // what that means. Dismissing it changes nothing at all.
  const [review, setReview] = useState<ExecutionSwitchReview | null>(null);
  const mutationInFlight = useRef(false);
  const mounted = useRef(false);
  const scope = useMemo(
    () => ({
      deploymentId: props.deploymentId,
      threadId: props.threadId,
      userId: props.snapshot.user?.id ?? null,
    }),
    [props.deploymentId, props.snapshot.user?.id, props.threadId],
  );
  const { gate, owner } = useThreadMutation(scope);
  const handoff = useThreadHandoff(props.hostClient, props.threadId);
  const displayed = useMemo(
    () => (handoff.selection ? { ...props.thread, ...handoff.selection } : props.thread),
    [props.thread, handoff.selection],
  );

  // Set on mount rather than at creation, so StrictMode's replayed effect
  // leaves a mounted sheet able to report its own failures.
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  const placements = useMemo(
    () => threadPlacements(props.snapshot, props.thread),
    [props.snapshot, props.thread],
  );
  const disabledReason = settingsDisabledReason({
    canRespond: canRespondToRequests(props.snapshot),
    mutationOwner: owner,
    kind: "thread",
    thread: props.thread,
  });
  const picker = useMemo(
    () =>
      buildThreadModelPicker({
        placements,
        preferences: props.snapshot.executionPreferences,
        ...browsing.build,
        subject: { kind: "thread", thread: displayed },
      }),
    [browsing.build, displayed, placements, props.snapshot.executionPreferences],
  );

  // Bound to focus, so a picker under another screen never takes its back press.
  useFocusEffect(
    useCallback(() => {
      if (step.kind === "engines" && review === null) return undefined;
      const subscription = BackHandler.addEventListener("hardwareBackPress", () => {
        if (review !== null) setReview(null);
        else back();
        return true;
      });
      return () => subscription.remove();
    }, [back, review, step.kind]),
  );

  const close = useCallback((): void => {
    if (navigation.isFocused()) navigation.goBack();
  }, [navigation]);

  const liveMutationContext = useCallback(():
    | {
        readonly placements: readonly ThreadPlacementOption[];
        readonly thread: ThreadSummary;
      }
    | { readonly error: string } => {
    const unsent = notSent(client.getSnapshot().selection, {
      deploymentId: props.deploymentId,
      hostClient: props.hostClient,
    });
    if (unsent !== null) return { error: unsent };
    const snapshot = props.hostClient.getSnapshot();
    if (snapshot.user?.id !== props.snapshot.user?.id) {
      return { error: "The signed-in user changed. Choose the model again." };
    }
    if (readOnlyVoice(snapshot, props.threadId)) return { error: earlierCalls };
    const thread = snapshot.threads.find(({ id }) => id === props.threadId);
    if (thread === undefined) return { error: "This thread is no longer here." };
    const reason = settingsDisabledReason({
      canRespond: canRespondToRequests(snapshot),
      mutationOwner: null,
      kind: "thread",
      thread,
    });
    if (reason !== null) return { error: reason };
    return { placements: threadPlacements(snapshot, thread), thread };
  }, [client, props.deploymentId, props.hostClient, props.snapshot.user?.id, props.threadId]);

  /**
   * Applies the whole route after validating the live catalog. Option changes
   * keep the sheet open so the new value is read where it was set.
   */
  const dispatchRoute = useCallback(
    (
      requested: ExecutionRoute,
      change: {
        readonly busyKey: string;
        readonly closeOnSuccess: boolean;
        readonly optionValues?: ModelSelection["options"];
      },
      /** Set once the reader has read the consequence and confirmed it. */
      reviewed?: ExecutionSwitchReview,
    ): void => {
      if (mutationInFlight.current) return;
      const live = liveMutationContext();
      if ("error" in live) {
        setFailure(live.error);
        return;
      }
      const chosen = handoff.selection ?? live.thread;
      // An option menu can outlive a selection changed by another client.
      // Its old value must never switch this thread back to the old account/model.
      if (
        change.optionValues !== undefined &&
        (chosen.environmentId !== requested.placement.environmentId ||
          chosen.harnessInstanceId !== requested.placement.harnessInstanceId ||
          chosen.modelSelection.providerId !== requested.model.providerId ||
          chosen.modelSelection.modelId !== requested.model.modelId)
      ) {
        setFailure("The selected model or account changed. Review its options and try again.");
        return;
      }
      const placement = live.placements.find(
        (candidate) =>
          candidate.environmentId === requested.placement.environmentId &&
          candidate.harnessInstanceId === requested.placement.harnessInstanceId,
      );
      if (!placement?.available) {
        setFailure("That AI account is not available right now. Choose another account.");
        return;
      }
      const descriptor = placement.models.find(
        (candidate) =>
          candidate.providerId === requested.model.providerId &&
          candidate.modelId === requested.model.modelId,
      );
      if (descriptor === undefined || descriptor.unavailableReason) {
        setFailure(
          descriptor?.unavailableReason ?? "That model is no longer available on this AI account.",
        );
        return;
      }
      const current: ExecutionSelection = {
        environmentId: live.thread.environmentId,
        harnessInstanceId: live.thread.harnessInstanceId,
        modelSelection: live.thread.modelSelection,
      };
      const route = { model: descriptor, placement };
      const selected = selectionForRoute(
        route,
        handoff.selection ?? current,
        props.hostClient.getSnapshot().executionPreferences.history,
      );
      const next = {
        ...selected,
        modelSelection: selectionForModel(descriptor, {
          ...(change.optionValues ?? selected.modelSelection.options),
        }),
      };
      const outcome = reviewExecutionSwitch({
        thread: live.thread,
        placements: live.placements,
        selection: next,
        runQueue: [],
      });
      if (outcome.kind === "unavailable") {
        setFailure(outcome.detail);
        return;
      }
      const startsFresh = outcome.kind === "incompatible";
      const accessReason = accessModeUnavailableReason(live.thread.accessMode, placement);
      const pending = startsFresh && accessReason === null;
      const pickingBack =
        handoff.selection &&
        runsChosenExecution(
          live.thread,
          { selection: next, accessMode: live.thread.accessMode },
          live.placements,
        );
      if (
        !reviewed &&
        props.snapshot.voiceThreadId !== props.threadId &&
        (pending || pickingBack)
      ) {
        if (pickingBack) handoff.cancel();
        else handoff.stage(live.thread, next, live.placements);
        setFailure(null);
        if (change.optionValues === undefined) void Haptics.selectionAsync();
        if (change.closeOnSuccess) close();
        return;
      }
      if ((startsFresh || accessReason !== null) && reviewed === undefined) {
        setReview({
          change,
          engineName: placement.engineName,
          accountName: placement.accountName,
          currentEngineName:
            live.placements.find((p) => p.harnessInstanceId === live.thread.harnessInstanceId)
              ?.engineName ?? live.thread.harnessLabel,
          expectedProviderSessionId: live.thread.providerSessionId,
          expectedSelection: current,
          expectedAccessMode: live.thread.accessMode,
          kind: "switch",
          replying: runningHere(props.hostClient, props.threadId),
          requested,
          startsFresh,
          accessReason,
          accessMode: accessReason === null ? live.thread.accessMode : null,
        });
        return;
      }
      if (
        reviewed !== undefined &&
        (live.thread.providerSessionId !== reviewed.expectedProviderSessionId ||
          !runsChosenExecution(
            live.thread,
            { accessMode: reviewed.expectedAccessMode, selection: reviewed.expectedSelection },
            live.placements,
          ))
      ) {
        setFailure("This conversation changed. Choose the model again to review it.");
        return;
      }
      const targetAccess = reviewed?.accessMode ?? live.thread.accessMode;
      const accessUnavailable = accessModeUnavailableReason(targetAccess, placement);
      if (accessUnavailable !== null) {
        setFailure(accessUnavailable);
        return;
      }
      const claim = gate.acquire("settings");
      if (claim === null) return;
      mutationInFlight.current = true;
      setApplyingKey(change.busyKey);
      setFailure(null);

      void (async () => {
        let validated = resolveExecutionSelection(next, live.placements);
        if (validated === null)
          throw new SettingsChanged("That choice is no longer available. Choose another.");
        if (targetAccess !== live.thread.accessMode) {
          await props.hostClient.updateThreadAccess(props.threadId, targetAccess);
          const refreshed = liveMutationContext();
          if ("error" in refreshed) throw new SettingsChanged(refreshed.error);
          const target = placementForSelection(refreshed.placements, next);
          validated = resolveExecutionSelection(next, refreshed.placements);
          if (!target?.available || validated === null) {
            throw new SettingsChanged("That choice is no longer available. Choose another.");
          }
          const reason = accessModeUnavailableReason(targetAccess, target);
          if (reason !== null) throw new SettingsChanged(reason);
          if (
            refreshed.thread.providerSessionId !== live.thread.providerSessionId ||
            !runsChosenExecution(
              refreshed.thread,
              { accessMode: targetAccess, selection: current },
              refreshed.placements,
            )
          ) {
            throw new SettingsChanged(
              "This conversation changed. Choose the model again to review it.",
            );
          }
        }
        const execution = {
          harnessInstanceId: validated.harnessInstanceId,
          modelSelection: validated.modelSelection,
        };
        return reviewed === undefined
          ? props.hostClient.updateThreadExecution(props.threadId, execution)
          : props.hostClient.updateThreadExecution(props.threadId, execution, {
              expectedProviderSessionId: reviewed.expectedProviderSessionId,
            });
      })()
        .then(() => {
          if (!handoff.freshContext || reviewed) handoff.cancel();
          if (change.optionValues === undefined) void Haptics.selectionAsync();
          if (change.closeOnSuccess) close();
        })
        .catch((error: unknown) => {
          if (mounted.current) {
            setFailure(changeFailure(error));
          }
        })
        .finally(() => {
          mutationInFlight.current = false;
          if (mounted.current) setApplyingKey(null);
          gate.release(claim);
        });
    },
    [
      close,
      gate,
      handoff,
      liveMutationContext,
      props.hostClient,
      props.snapshot.voiceThreadId,
      props.threadId,
    ],
  );

  const chooseModel = useCallback(
    (row: ModelRow): void => {
      if (row.blockedReason !== null) {
        setFailure(row.blockedReason);
        return;
      }
      const settings = hasSettings(row.route);
      if (row.selected) {
        if (!settings) close();
        return;
      }
      dispatchRoute(row.route, { busyKey: row.key, closeOnSuccess: !settings });
    },
    [close, dispatchRoute],
  );

  const chooseAccount = useCallback(
    (row: AccountRow): void => {
      if (row.selected) return;
      if (row.action.kind !== "choose-model") {
        setFailure(row.action.reason);
        return;
      }
      const route = routeOnAccount(
        row.placement,
        picker.currentRoute
          ? {
              environmentId: picker.currentRoute.placement.environmentId,
              harnessInstanceId: picker.currentRoute.placement.harnessInstanceId,
              modelSelection: displayed.modelSelection,
            }
          : null,
        props.snapshot.executionPreferences.history,
      );
      if (route) dispatchRoute(route, { busyKey: row.key, closeOnSuccess: false });
    },
    [
      dispatchRoute,
      picker.currentRoute,
      displayed.modelSelection,
      props.snapshot.executionPreferences.history,
    ],
  );

  const changeOption = useCallback(
    (id: string, value: boolean | string): void => {
      const variant = picker.currentRoute;
      if (variant === null) return;
      dispatchRoute(variant, {
        busyKey: `option:${id}`,
        closeOnSuccess: false,
        optionValues: withSetting(
          variant.model,
          displayed.modelSelection.options,
          typeof value === "boolean" ? { id, on: value } : { id, value },
        ),
      });
    },
    [dispatchRoute, picker.currentRoute, displayed.modelSelection.options],
  );

  const changeAccess = useCallback(
    (mode: ThreadAccessMode): void => {
      if (mutationInFlight.current) return;
      const live = liveMutationContext();
      if ("error" in live) {
        setFailure(live.error);
        return;
      }
      if (
        live.thread.harnessInstanceId !== props.thread.harnessInstanceId ||
        live.thread.accessMode !== props.thread.accessMode
      ) {
        setFailure("This conversation changed. Review its access and try again.");
        return;
      }
      const placement = live.placements.find(
        (candidate) => candidate.harnessInstanceId === live.thread.harnessInstanceId,
      );
      const reason = accessModeUnavailableReason(
        mode,
        placement ?? { accessModes: null, engineName: props.thread.harnessLabel },
      );
      if (reason !== null) {
        setFailure(reason);
        return;
      }
      if (mode === live.thread.accessMode) return;
      const claim = gate.acquire("settings");
      if (claim === null) return;
      mutationInFlight.current = true;
      setApplyingKey("access");
      setFailure(null);
      void props.hostClient
        .updateThreadAccess(props.threadId, mode)
        .then(() => {
          void Haptics.selectionAsync();
        })
        .catch((error: unknown) => {
          if (mounted.current) setFailure(changeFailure(error));
        })
        .finally(() => {
          mutationInFlight.current = false;
          if (mounted.current) setApplyingKey(null);
          gate.release(claim);
        });
    },
    [gate, liveMutationContext, props.hostClient, props.thread, props.threadId],
  );

  // The AI this conversation is on, offered as something to start over on. It
  // is the recovery for a native session whose start is uncertain, and it must
  // not need a detour through another engine and back.
  const currentPlacement =
    placements.find(
      (placement) => placement.harnessInstanceId === props.thread.harnessInstanceId,
    ) ?? null;
  const startFresh = useCallback((): void => {
    const variant = picker.currentRoute;
    const current =
      placements.find(
        (placement) => placement.harnessInstanceId === props.thread.harnessInstanceId,
      ) ?? null;
    if (variant === null || current === null || !current.available) {
      setFailure("This AI is not available right now, so it cannot be started fresh.");
      return;
    }
    setReview({
      accountName: current.accountName,
      change: { busyKey: "fresh", closeOnSuccess: true },
      currentEngineName: current.engineName,
      engineName: current.engineName,
      expectedProviderSessionId: props.thread.providerSessionId,
      kind: "fresh",
      replying: runningHere(props.hostClient, props.threadId),
      requested: variant,
      startsFresh: true,
      accessReason: accessModeUnavailableReason(props.thread.accessMode, current),
      accessMode:
        accessModeUnavailableReason(props.thread.accessMode, current) === null
          ? props.thread.accessMode
          : null,
      expectedAccessMode: props.thread.accessMode,
      expectedSelection: {
        environmentId: props.thread.environmentId,
        harnessInstanceId: props.thread.harnessInstanceId,
        modelSelection: props.thread.modelSelection,
      },
    });
  }, [picker.currentRoute, placements, props.hostClient, props.thread, props.threadId]);

  if (review !== null) {
    return (
      <ExecutionSwitchReviewPanel
        onCancel={() => setReview(null)}
        onClose={close}
        onConfirm={(accessMode) => {
          const confirmed = { ...review, accessMode };
          setReview(null);
          dispatchRoute(confirmed.requested, confirmed.change, confirmed);
        }}
        review={review}
      />
    );
  }

  return (
    <ModelPickerList
      accessMode={props.thread.accessMode}
      accessPlacement={currentPlacement}
      onChangeAccess={changeAccess}
      startedByOther={props.thread.startedByOther}
      applyingKey={applyingKey}
      disabledReason={applyingKey === null ? disabledReason : "Updating thread settings…"}
      failure={failure}
      hostClient={props.hostClient}
      onFailure={setFailure}
      footer={
        !handoff.selection && picker.step.kind === "conversation" && currentPlacement !== null ? (
          <View style={styles.freshStart}>
            {props.snapshot.voiceThreadId !== props.threadId ? (
              <SecondaryButton
                disabled={disabledReason !== null}
                label="Clear context for next message"
                onPress={() => {
                  handoff.clearContext();
                  close();
                }}
              />
            ) : null}
            <SecondaryButton
              disabled={disabledReason !== null}
              label={`Start fresh with ${currentPlacement.engineName}`}
              onPress={startFresh}
            />
            <AppText role="caption" tone="muted">
              Start a new session with recent messages.
            </AppText>
          </View>
        ) : null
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
        props.snapshot.voiceThreadId === props.threadId &&
        placements.every((placement) => placement.driverKind === placements[0]?.driverKind)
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

/**
 * A choice that ends this conversation's native session, held for review.
 * Everything it names is a fact the picker already had; nothing is invented.
 * `fresh` is the same consequence asked for on the AI already in use.
 */
interface ExecutionSwitchReview {
  readonly accountName: string;
  readonly change: {
    readonly busyKey: string;
    readonly closeOnSuccess: boolean;
    readonly optionValues?: ModelSelection["options"];
  };
  readonly currentEngineName: string;
  readonly engineName: string;
  readonly expectedProviderSessionId: string | null;
  readonly kind: "fresh" | "switch";
  /** A reply is in progress, which finishes on the AI it started with. */
  readonly replying: boolean;
  readonly requested: ExecutionRoute;
  readonly startsFresh: boolean;
  readonly accessReason: string | null;
  readonly accessMode: ThreadAccessMode | null;
  readonly expectedAccessMode: ThreadAccessMode;
  readonly expectedSelection: ExecutionSelection;
}

/** Whether a reply is under way, which finishes before a fresh start. */
function runningHere(client: HostClient, threadId: string): boolean {
  return (client.getThreadTranscript(threadId)?.getSnapshot().runQueue.length ?? 0) > 0;
}

/**
 * The review step, in the picker rather than over it.
 *
 * It says what is kept and what starts over, and nothing else: no claim that
 * memory transfers, that nothing changes, or that the new engine has caught
 * up. Keeping the current AI is the first, plainest action.
 */
function ExecutionSwitchReviewPanel(props: {
  readonly onCancel: () => void;
  readonly onClose: () => void;
  readonly onConfirm: (accessMode: ThreadAccessMode) => void;
  readonly review: ExecutionSwitchReview;
}): ReactNode {
  const { review } = props;
  const fresh = review.kind === "fresh";
  const [accessMode, setAccessMode] = useState(review.accessMode);
  return (
    <SheetScroll bar={<SheetBar onClose={props.onClose} title="AI" />}>
      <View style={styles.reviewWords}>
        <DisplayTitle size="small">
          {fresh
            ? `Start fresh with ${review.engineName}?`
            : `Use ${review.engineName} for this conversation?`}
        </DisplayTitle>
        {review.startsFresh ? (
          <AppText role="secondary" tone="muted">
            Your messages stay here. {review.engineName} starts fresh, with recent messages, your
            shared notes, and access to earlier conversation.
            {review.replying ? " The reply in progress finishes first." : null}
          </AppText>
        ) : null}
        <AppText role="secondary" tone="muted">
          {review.accountName}
        </AppText>
      </View>
      {review.accessReason === null ? null : (
        <>
          <AppText role="secondary" tone="danger">
            {review.accessReason}. Choose an access mode.
          </AppText>
          <SheetGroup label="Access">
            {accessModeOptions
              .filter(
                (option) =>
                  accessModeUnavailableReason(option.mode, review.requested.placement) === null,
              )
              .map((option) => (
                <PickerChoice
                  key={option.mode}
                  onPress={() => setAccessMode(option.mode)}
                  selected={accessMode === option.mode}
                  title={option.label}
                />
              ))}
          </SheetGroup>
        </>
      )}
      <View style={styles.reviewActions}>
        <PrimaryButton
          disabled={accessMode === null}
          label={fresh ? "Start fresh" : `Use ${review.engineName}`}
          onPress={() => {
            if (accessMode !== null) props.onConfirm(accessMode);
          }}
        />
        <Pressable accessibilityRole="button" onPress={props.onCancel} style={styles.reviewCancel}>
          <AppText role="secondaryMedium" tone="ember">
            {fresh ? "Keep this session" : `Keep ${review.currentEngineName}`}
          </AppText>
        </Pressable>
      </View>
    </SheetScroll>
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
    readonly applyingKey: string | null;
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
  if (!ready && picker.menu.ready.length === 0 && picker.menu.unavailable.length === 0)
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
    applyingKey: props.applyingKey,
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
        detail={row.blockedReason ?? row.detail}
        disabled={disabled || row.blockedReason !== null}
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
              engines={[...picker.menu.ready, ...picker.menu.unavailable]}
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
              disabled={disabled}
              onPress={() => {
                if (recovery.action?.kind === "sign-in") signInTo(recovery.placement);
                else checkAgain("recovery", recovery.placement, false);
              }}
              recovery={recovery}
            />
          )}
          {searching || picker.menu.browsed === null ? null : (
            <UpdateRequired
              engineName={picker.menu.browsed.name}
              models={picker.menu.updateRequiredModels}
            />
          )}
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
 * exists. A choice becomes the person's latest task default.
 */
export function NewThreadScreen(props: NewThreadScreenProps): ReactNode {
  const { deploymentId, environmentId, pickerAttemptId, conversation } = props.route.params;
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
      {...(pickerAttemptId === undefined ? {} : { pickerAttemptId })}
    />
  );
}

function SubscribedNewThread(props: {
  readonly conversation: boolean;
  readonly deploymentId: string;
  readonly environmentId?: string;
  readonly hostClient: HostClient;
  readonly pickerAttemptId?: string;
}): ReactNode {
  const { snapshot } = useHostSnapshot(props.hostClient);
  const navigation = useNavigation();
  const client = useMobileClient();
  const [chosen, setChosen] = useState<ExecutionSelection | null>(null);
  const [failure, setFailure] = useState<string | null>(null);
  const browsing = usePickerBrowsing(
    props.conversation,
    useCallback(() => setFailure(null), []),
  );
  const { back, step } = browsing;
  const [applyingKey, setApplyingKey] = useState<string | null>(null);
  const working = useRef(false);
  const mounted = useRef(false);
  const pickerUserId = useRef(snapshot.user?.id ?? null);
  const acceptedChoice = useRef<ExecutionSelection | null>(null);
  const pendingChoice = useRef<Promise<ExecutionSelection | null> | null>(null);
  const preferences = snapshot.executionPreferences;
  const execution = useMemo(
    () => firstMessageExecution(snapshot, chosen, props.environmentId ?? null),
    [chosen, props.environmentId, snapshot],
  );
  const placements = execution.placements;
  const pickerPreferences = useMemo(() => preferences, [preferences]);
  const displayed = execution.selection ?? execution.blocked;
  const disabledReason = settingsDisabledReason({
    canRespond: true,
    kind: "draft",
  });
  const picker = useMemo(
    () =>
      buildThreadModelPicker({
        placements,
        preferences: pickerPreferences,
        ...browsing.build,
        subject: { kind: "draft", selection: displayed },
      }),
    [browsing.build, displayed, pickerPreferences, placements],
  );

  const finishAttempt = useCallback(() => {
    if (props.pickerAttemptId === undefined) return;
    const current = client.getSnapshot().selection;
    if (
      current.deploymentId !== props.deploymentId ||
      current.hostClient !== props.hostClient ||
      props.hostClient.getSnapshot().user?.id !== pickerUserId.current
    ) {
      cancelFirstMessagePickerAttempt(props.pickerAttemptId);
      return;
    }
    finishFirstMessagePickerAttempt(
      props.pickerAttemptId,
      pendingChoice.current ?? acceptedChoice.current,
    );
  }, [client, props.deploymentId, props.hostClient, props.pickerAttemptId]);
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

  const chooseRoute = useCallback(
    (
      requested: ExecutionRoute,
      change: {
        readonly busyKey: string;
        readonly optionValues?: ModelSelection["options"];
        readonly keepOpen?: boolean;
      },
    ): void => {
      if (working.current || disabledReason !== null) return;
      const selected = client.getSnapshot().selection;
      const live = props.hostClient.getSnapshot();
      const unsent = notSent(selected, props);
      if (unsent !== null) {
        setFailure(unsent);
        return;
      }
      if (live.user?.id !== pickerUserId.current) {
        setFailure("The signed-in user changed. Choose the model again.");
        return;
      }
      const livePlacements = threadPlacementOptions(live.environments, live.harnesses);
      const placement = livePlacements.find(
        (candidate) =>
          candidate.environmentId === requested.placement.environmentId &&
          candidate.harnessInstanceId === requested.placement.harnessInstanceId,
      );
      if (!placement?.available) {
        setFailure("That AI account is not available right now. Choose another account.");
        return;
      }
      const descriptor = placement.models.find(
        (candidate) =>
          candidate.providerId === requested.model.providerId &&
          candidate.modelId === requested.model.modelId,
      );
      if (descriptor === undefined || descriptor.unavailableReason) {
        setFailure(
          descriptor?.unavailableReason ?? "That model is no longer available on this AI account.",
        );
        return;
      }
      if (change.optionValues !== undefined && displayed !== null) {
        const latest = firstMessageExecution(live, chosen, props.environmentId ?? null).selection;
        if (
          latest !== null &&
          (latest.environmentId !== displayed.environmentId ||
            latest.harnessInstanceId !== displayed.harnessInstanceId ||
            latest.modelSelection.providerId !== displayed.modelSelection.providerId ||
            latest.modelSelection.modelId !== displayed.modelSelection.modelId)
        ) {
          setFailure("The selected model or account changed. Review its options and try again.");
          return;
        }
      }
      const selectedRoute = selectionForRoute(
        { model: descriptor, placement },
        displayed,
        live.executionPreferences.history,
      );
      const next: ExecutionSelection = {
        ...selectedRoute,
        modelSelection: selectionForModel(descriptor, {
          ...(change.optionValues ?? selectedRoute.modelSelection.options),
        }),
      };
      const validated = resolveExecutionSelection(next, livePlacements);
      if (validated === null) {
        setFailure("That choice is no longer available. Choose another.");
        return;
      }
      setChosen(validated);
      working.current = true;
      setApplyingKey(change.busyKey);
      setFailure(null);
      const saved = props.hostClient
        .rememberExecution({ selection: validated })
        .then(() => validated);
      const outcome = saved.then(
        () => {
          acceptedChoice.current = validated;
          if (mounted.current && change.optionValues === undefined && !change.keepOpen) close();
          if (change.optionValues === undefined) void Haptics.selectionAsync();
          return validated;
        },
        (error: unknown) => {
          acceptedChoice.current = null;
          if (mounted.current) {
            setChosen(null);
            setFailure(changeFailure(error));
          }
          return null;
        },
      );
      pendingChoice.current = outcome;
      void outcome.finally(() => {
        if (pendingChoice.current === outcome) pendingChoice.current = null;
        working.current = false;
        if (mounted.current) setApplyingKey(null);
      });
    },
    [chosen, client, close, disabledReason, displayed, props.deploymentId, props.hostClient],
  );

  const changeAccess = useCallback(
    (mode: ThreadAccessMode): void => {
      if (working.current) return;
      const selected = client.getSnapshot().selection;
      const live = props.hostClient.getSnapshot();
      if (selected.deploymentId !== props.deploymentId || live.user?.id !== pickerUserId.current) {
        setFailure("The computer or signed-in user changed. Reopen the draft to change access.");
        return;
      }
      const unsent = notSent(selected, props);
      if (unsent !== null) {
        setFailure(unsent);
        return;
      }
      const livePlacements = threadPlacementOptions(live.environments, live.harnesses);
      const liveSelection = firstMessageExecution(
        live,
        chosen,
        props.environmentId ?? null,
      ).selection;
      const placement =
        liveSelection === null ? null : placementForSelection(livePlacements, liveSelection);
      const reason = accessModeUnavailableReason(
        mode,
        placement ?? { accessModes: null, engineName: "This agent" },
      );
      if (reason !== null) {
        setFailure(reason);
        return;
      }
      if (mode === live.executionPreferences.accessMode) return;
      working.current = true;
      setApplyingKey("access");
      setFailure(null);
      // Closing a Send-opened picker waits for the same Host acknowledgement
      // as model changes, so it cannot send under the previous access mode.
      const outcome = props.hostClient.rememberExecution({ accessMode: mode }).then(
        () => {
          acceptedChoice.current = liveSelection;
          void Haptics.selectionAsync();
          return liveSelection;
        },
        (error: unknown) => {
          acceptedChoice.current = null;
          if (mounted.current) setFailure(changeFailure(error));
          return null;
        },
      );
      pendingChoice.current = outcome;
      void outcome.finally(() => {
        if (pendingChoice.current === outcome) pendingChoice.current = null;
        working.current = false;
        if (mounted.current) setApplyingKey(null);
      });
    },
    [chosen, client, props.deploymentId, props.environmentId, props.hostClient],
  );

  const chooseModel = useCallback(
    (row: ModelRow): void => {
      if (row.blockedReason !== null) {
        setFailure(row.blockedReason);
        return;
      }
      chooseRoute(row.route, { busyKey: row.key, keepOpen: hasSettings(row.route) });
    },
    [chooseRoute],
  );
  const chooseAccount = useCallback(
    (row: AccountRow): void => {
      if (row.selected) return;
      if (row.action.kind !== "choose-model") {
        setFailure(row.action.reason);
        return;
      }
      const route = routeOnAccount(row.placement, displayed, pickerPreferences.history);
      if (route) chooseRoute(route, { busyKey: row.key, keepOpen: true });
    },
    [chooseRoute, displayed, pickerPreferences.history],
  );
  const changeOption = useCallback(
    (id: string, value: boolean | string): void => {
      if (picker.currentRoute !== null) {
        chooseRoute(picker.currentRoute, {
          busyKey: `option:${id}`,
          optionValues: withSetting(
            picker.currentRoute.model,
            displayed?.modelSelection.options ?? {},
            typeof value === "boolean" ? { id, on: value } : { id, value },
          ),
        });
      }
    },
    [chooseRoute, picker.currentRoute, displayed],
  );
  return (
    <ModelPickerList
      accessMode={preferences.accessMode}
      accessPlacement={displayed === null ? null : placementForSelection(placements, displayed)}
      onChangeAccess={changeAccess}
      applyingKey={applyingKey}
      disabledReason={applyingKey === null ? disabledReason : "Updating thread settings…"}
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

/** A check this sheet made itself, whose words are its own and safe to show. */
class SettingsChanged extends Error {
  readonly words: string;
  constructor(words: string) {
    super(words);
    this.words = words;
  }
}

/**
 * Known before anything is sent: another computer is open now, or this one can't be reached. The
 * same computer between one connection and the next has only lost this sheet's client, not closed.
 */
function notSent(
  selected: MobileClientState["selection"],
  sheet: { readonly deploymentId: string; readonly hostClient: HostClient },
): string | null {
  if (selected.deploymentId !== sheet.deploymentId) return "This computer is no longer open.";
  const issue =
    unreadyIssue(sheet.hostClient, "changed") ??
    (selected.hostClient === sheet.hostClient ? null : changedAgain);
  return issue === null ? null : presentClientIssue(issue).title;
}
const changedAgain = { code: "not-sent", done: "changed" } as const;

/** A change that didn't land, in the sheet's own words or the shared outcome words. */
function changeFailure(error: unknown): string | null {
  if (error instanceof SettingsChanged) return error.words;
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
  freshStart: { gap: space[8], paddingTop: space[8] },
  models: { gap: space[6] },
  reviewActions: { gap: space[4], paddingTop: space[8] },
  reviewCancel: { alignItems: "center", justifyContent: "center", minHeight: touchTarget },
  reviewWords: { gap: space[12] },
});
