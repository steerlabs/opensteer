import { useVoiceAction } from "../voice/use-voice-action.js";
import {
  displayPictureWords,
  mediaPictureView,
  mediaTargetForOwnerView,
  mediaTargetForTaskSession,
  type HostClient,
  type HostSnapshot,
  type NativeViewerSource,
  type RunPlaceDisplay,
  type RunPlacePictureReport,
} from "@opensteer/client/host";
import {
  computerReasonWords,
  computerDisplayScope,
  computerDisplayAuthorityKey,
  computerDisplayStatus,
  phoneViewerNavigation,
  phoneViewerPower,
  sharedDisplayStreams,
  type PhoneNavigationTo,
  type DisplayFrame,
  type DisplaySnapshot,
  type DisplayLease,
} from "@opensteer/client/integrations";
import { useHostSelector, type useOwnerViewReconnect } from "@opensteer/client/react";
import {
  displayViewerCloseCodes,
  displayViewerWindowFrames,
  type ComputerAppIdentity,
} from "@opensteer/protocol";
import { encodeBase64Url } from "@opensteer/shared/base64url";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { ActivityIndicator, Pressable, StyleSheet, View } from "react-native";
import Animated, { useAnimatedStyle } from "react-native-reanimated";
import { useAppForeground } from "../ui/foreground.js";
import { LastPictureChip } from "../ui/last-picture-chip.js";
import { dim, exit } from "../ui/motion.js";
import { regularWidth } from "../browser/browser-viewport.js";
import { useRankedPlaceAgents } from "../browser/place-agents.js";
import { ToolbarLeave, useNativeBarAway } from "../browser/place-bar.js";
import { ToolbarDock, useChatChoices } from "../browser/place-dock.js";
import { mediaPictureGeometry, mediaPictureStatus } from "../browser/media-picture.js";
import { MobileMediaSurface } from "../browser/mobile-media-surface.js";
import { PlaceVoiceDock, usePlaceBanner } from "../browser/place-foot.js";
import { Toolbar, ToolbarButton, ToolbarMenu } from "../browser/toolbar.js";
import { keyboardFits } from "../browser/toolbar-model.js";
import { useStandsAtFoot } from "../tabs/pins.js";
import { color, controlFontScaleLimit, radius, space } from "../theme.js";
import type { NativeMenuSection } from "../thread/composer-menu.js";
import { GlassSurface } from "../ui/glass.js";
import { AppText, SecondaryButton } from "../ui/primitives.js";
import { Symbol, type SFSymbolName } from "../ui/symbol.js";
import { ViewNotMountedError } from "../platform/view-not-mounted.js";
import { PlaceNameCapsule } from "./place-name-capsule.js";
import {
  DisplayControls,
  type DisplayPicture,
  type DisplayControlsHandle,
} from "./display-input.js";

import {
  NativeDisplay,
  decoderFunctions,
  phoneDisplayBinary,
  type DisplayFrameMetadata,
  type NativeDecoder,
  type NativeMediaStatePayload,
} from "./phone-display-native.js";

/**
 * Hands one frame to the native decoder: the bytes themselves where the
 * binary takes them, otherwise standard base64 for a binary that predates it.
 */
export function decodeDisplayFrame(
  native: NativeDecoder,
  binary: boolean,
  payload: Uint8Array,
  metadata: DisplayFrameMetadata,
): Promise<boolean> {
  if (binary && native.decodeBytes) return native.decodeBytes(payload, metadata);
  const raw = encodeBase64Url(payload).replace(/-/g, "+").replace(/_/g, "/");
  return native.decode({ ...metadata, data: raw + "=".repeat((4 - (raw.length % 4)) % 4) });
}

/**
 * What a full viewer shows under the picture: the place's own bar, as a
 * page's is. A tile's preview has none.
 */
export interface ComputerBar {
  /** The Mac app shown, whose own icon names it; absent for a phone. */
  readonly app?: ComputerAppIdentity | undefined;
  /** The Mac an app is on; null for a phone, whose own name is the title. */
  readonly detail: string | null;
  readonly menu: NativeMenuSection;
  /** The keyboard is up for the display, and its pane should make room. */
  readonly onTyping: (typing: boolean) => void;
  /** The tab shown, whose agents the bar names and whose questions its banner says. */
  readonly tabId: string;
  readonly title: string;
}

/** A native surface consumes the shared transport's exact task authority; it never asks for a screenshot. */
export function ComputerDisplay({
  active,
  bar,
  hostClient,
  source: reference,
  phone,
  label,
  machineId,
  onPageSize,
  runPlace,
  interactive = false,
  onReopen,
  ownerReconnect,
  preserveLastFrame = false,
}: {
  readonly bar?: ComputerBar | undefined;
  readonly onReopen?: (() => void) | undefined;
  readonly ownerReconnect?: ReturnType<typeof useOwnerViewReconnect> | undefined;
  readonly active: boolean;
  readonly interactive?: boolean;
  readonly preserveLastFrame?: boolean;
  readonly hostClient: HostClient;
  readonly source: NativeViewerSource;
  readonly phone: boolean;
  readonly label: string;
  readonly machineId?: string;
  readonly onPageSize?: ((size: { width: number; height: number }) => void) | undefined;
  /**
   * A Run place's phone picture: a phone's screen shows on the display socket until phones move
   * to the media plane. The stream is the owner's, attached rather than retained, and the view
   * says when its pixels become usable or unusable. The caller draws every state; the view draws
   * no words of its own. Only a phone takes it: a Mac window's Run picture is its media target.
   */
  readonly runPlace?:
    | {
        readonly display: RunPlaceDisplay | null;
        readonly report: (report: RunPlacePictureReport) => void;
      }
    | undefined;
}) {
  useNativeBarAway(bar !== undefined);
  // The picture and its touch layer ease into the room the banner leaves; the
  // stage keeps its size, so the picture it asks for does not change.
  const banner = usePlaceBanner(hostClient, bar?.tabId ?? null, false);
  const foot = useStandsAtFoot(bar?.tabId ?? null);
  const [viewerWidth, setViewerWidth] = useState<number | null>(null);
  // A phone's Keyboard stands with its keys, under its screen; a window's in its bar, or in More.
  const windowKeyboard = interactive && !phone;
  const keyboardInBar = windowKeyboard && keyboardFits(viewerWidth);
  const here = useRankedPlaceAgents(hostClient, bar?.tabId ?? null);
  const chatChoices = useChatChoices(here, `Ask about this ${phone ? "phone" : "app"}`);
  const voice = useVoiceAction();
  const { reserve } = banner;
  const lift = useAnimatedStyle(() => ({ bottom: reserve.value }));
  const selectPhoneDisplay = useCallback(
    (snapshot: HostSnapshot) => {
      const machine = snapshot.machines.find(({ id }) => id === machineId);
      return phone && machine ? (machine.phoneDisplay ?? null) : null;
    },
    [machineId, phone],
  );
  const phoneDisplay = useHostSelector(hostClient, selectPhoneDisplay);
  const navigation = phoneViewerNavigation(phoneDisplay);
  const kind = reference.kind;
  const sessionId = reference.kind === "task-session" ? reference.sessionId : "";
  const appKey = reference.kind === "task-session" ? reference.appKey : undefined;
  const viewId = reference.kind === "owner-view" ? reference.viewId : "";
  const generation = reference.kind === "owner-view" ? reference.generation : 0;
  const source = useMemo<NativeViewerSource>(
    () =>
      kind === "task-session"
        ? { kind, sessionId, ...(appKey === undefined ? {} : { appKey }) }
        : { kind, viewId, generation },
    [kind, sessionId, appKey, viewId, generation],
  );
  const { observe, picture: recovered } = ownerReconnect ?? {};
  const observeRef = useRef(observe);
  observeRef.current = observe;
  const restarting = ownerReconnect?.state === "reconnecting";
  const timedOut = ownerReconnect?.state === "timed-out";
  const controls = useRef<DisplayControlsHandle>(null);
  const [canType, setCanType] = useState(false);
  const [displayState, setDisplayState] = useState<DisplaySnapshot | null>(null);
  const [inputLease, setInputLease] = useState<DisplayLease | null>(null);
  const [phonePicture, setPicture] = useState<DisplayPicture | null>(null);
  const decodingPicture = useRef<DisplayPicture | null>(null);
  const decoder = useRef<NativeDecoder | null>(null);
  const [binary] = useState(() => phone && phoneDisplayBinary());
  const foreground = useAppForeground();
  const [phoneStatusReason, setPhoneStatusReason] = useState<
    ReturnType<typeof computerDisplayStatus>["reason"] | "connecting" | "decoder-unavailable"
  >("connecting");
  const words =
    phoneStatusReason === "decoder-unavailable"
      ? "Video sharing is unavailable"
      : phoneStatusReason === "connecting"
        ? "Connecting…"
        : phoneStatusReason !== null
          ? computerReasonWords(phoneStatusReason, { machine: label, target: label, phone })
          : null;
  const [phoneShown, setShown] = useState(false);
  const drawn = useRef(phoneShown);
  drawn.current = phoneShown;
  const attached = phone ? runPlace?.display : undefined;
  const reportPicture = phone ? runPlace?.report : undefined;
  const report = useRef(reportPicture);
  report.current = reportPicture;
  const [terminal, setTerminal] = useState(false);
  const [startingSlow, setStartingSlow] = useState(false);
  useEffect(() => {
    setStartingSlow(false);
    if (phone || !active) return;
    const timer = setTimeout(() => setStartingSlow(true), 5_000);
    return () => clearTimeout(timer);
  }, [phone, active]);
  const reopen = useRef<(() => void) | null>(null);
  const epoch = useRef(0);
  const requestKeyframe = useRef<(() => void) | null>(null);
  const mounted = useRef(false);
  useLayoutEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  const resetDecoder = useCallback((next: number, keepPicture = false) => {
    const instance = decoder.current;
    const native = decoderFunctions(instance);
    if (!native) return;
    if (keepPicture && !native.resetKeepingPicture) {
      setPicture(null);
      setShown(false);
    }
    const reset =
      keepPicture && native.resetKeepingPicture
        ? native.resetKeepingPicture(String(next))
        : native.reset(String(next));
    void reset.catch((error: unknown) => {
      // No tag yet: the view reports its epoch when it joins its window, and is reset then.
      if (error instanceof ViewNotMountedError) return;
      // Native teardown already clears its surface. A bridge call queued before
      // removal can reject after that view's tag is gone.
      if (!mounted.current || decoder.current !== instance || epoch.current !== next) return;
      setShown(false);
      setPhoneStatusReason("decoder-unavailable");
    });
  }, []);
  const selectScope = useCallback(
    (snapshot: HostSnapshot) => computerDisplayScope(snapshot, source),
    [source],
  );
  const scope = useHostSelector(hostClient, selectScope);
  const preserve = phone && preserveLastFrame && !interactive;
  // A view the person drives keeps its last picture through a dropped stream,
  // marked stale with input off, until the stream is admitted again.
  const holdsPicture = preserve || interactive;
  const selectAuthority = useCallback(
    (snapshot: HostSnapshot) => computerDisplayAuthorityKey(snapshot, source, machineId),
    [source, machineId],
  );
  const authorityKey = useHostSelector(hostClient, selectAuthority);
  const sourceKey = JSON.stringify(source);
  const pictureKey =
    preserve && source.kind === "task-session"
      ? JSON.stringify([machineId, source.appKey ?? "main"])
      : sourceKey;
  const identity = useRef({ hostClient, pictureKey, authorityKey });
  useLayoutEffect(() => {
    const previous = identity.current;
    identity.current = { hostClient, pictureKey, authorityKey };
    if (
      phone &&
      (previous.hostClient !== hostClient ||
        previous.pictureKey !== pictureKey ||
        previous.authorityKey !== authorityKey)
    ) {
      setPicture(null);
      decodingPicture.current = null;
      setShown(false);
      resetDecoder(++epoch.current);
    }
  }, [hostClient, pictureKey, authorityKey, phone, resetDecoder]);
  useVisibleOwnerRetention(hostClient, source, active && foreground && scope !== null);
  const selectUpdateName = useCallback(
    (snapshot: HostSnapshot) =>
      snapshot.machines.find(
        (machine) =>
          (machine.status === "needs-update" ||
            machine.status === "updating" ||
            machine.status === "update-pending") &&
          (machine.id === machineId ||
            machine.computerUse?.sessions.some((session) => session.sessionId === sessionId)),
      )?.detail ?? null,
    [machineId, sessionId],
  );
  const updateName = useHostSelector(hostClient, selectUpdateName);
  useLayoutEffect(() => {
    // Until the Run place's owner hands over its stream, nothing drawn means nothing to fence.
    if (attached === null && !drawn.current) return;
    if (!active || !foreground || !scope || authorityKey === null || attached === null) {
      if (phone) {
        const keepPicture = preserve && active && foreground && authorityKey !== null;
        if (!keepPicture) setShown(false);
        resetDecoder(++epoch.current, keepPicture);
      }
      return;
    }
    const pool = sharedDisplayStreams(hostClient);
    const owned =
      attached === undefined
        ? pool.retain({ scope, source, ...(interactive ? { editing: 1 as const } : {}) })
        : null;
    const lease: RunPlaceDisplay = attached ?? owned!;
    setInputLease(owned);
    reopen.current = () =>
      pool.reopen({ scope, source, ...(interactive ? { editing: 1 as const } : {}) });
    const invalidated = () => computerDisplayScope(hostClient.getSnapshot(), source) !== scope;
    const invalidatePool = () =>
      pool.invalidate(
        (target) => computerDisplayScope(hostClient.getSnapshot(), target.source) === target.scope,
      );
    const changed = () => {
      const snapshot = lease.getSnapshot();
      if (source.kind === "owner-view") observeRef.current?.(source, snapshot);
      setDisplayState(snapshot);
      setTerminal(snapshot.connection === "closed");
      return snapshot;
    };
    const release = () => {
      controls.current?.resetInput();
      setInputLease(null);
      setDisplayState(null);
      owned?.release();
    };
    // This lease holds Mac control and editing. Only the phone path below reads frames.
    if (!phone) {
      const unsubscribe = lease.subscribe(changed);
      const invalidate = hostClient.subscribe(() => {
        if (invalidated()) invalidatePool();
      });
      changed();
      return () => {
        unsubscribe();
        invalidate();
        release();
      };
    }
    requestKeyframe.current = () => lease.requestKeyframe();
    let disposed = false;
    let connection = -1;
    let generation = -1;
    let submitting = 0;
    const queued: ({ frame: DisplayFrame; epoch: number } | undefined)[] = [];
    let queueHead = 0;
    let bytes = 0;
    let awaitingKey = false;
    const pending = new Set<DisplayFrame>();
    const clear = (keepPicture = false) => {
      epoch.current++;
      decodingPicture.current = null;
      if (!keepPicture) {
        setPicture(null);
        setShown(false);
        // Letting go is not losing the picture: only the stream can say that.
        if (!disposed) report.current?.({ kind: "cleared" });
      }
      resetDecoder(epoch.current, keepPicture);
      generation = -1;
      for (const frame of pending) frame.done();
      pending.clear();
      queued.length = 0;
      queueHead = 0;
      bytes = 0;
    };
    const phoneChanged = () => {
      const snapshot = changed();
      const status = computerDisplayStatus(snapshot, phone);
      setPhoneStatusReason(status.reason);
      if (
        snapshot.connection === "closed" ||
        snapshot.closeCode === displayViewerCloseCodes.loginEnded ||
        (!holdsPicture && snapshot.connection === "connecting") ||
        (snapshot.display && !["starting", "live"].includes(snapshot.display.state))
      )
        clear();
    };
    const unsubscribe = lease.subscribe(phoneChanged);
    const invalidate = hostClient.subscribe(() => {
      if (!invalidated()) return;
      if (
        preserve &&
        computerDisplayAuthorityKey(hostClient.getSnapshot(), source, machineId) === authorityKey
      )
        return;
      clear();
      invalidatePool();
    });
    const submit = () => {
      // Invocation order is decode order. Replies may settle out of order;
      // DisplayStreams returns credit only after all earlier frames are done.
      while (!disposed && submitting < 4 && queueHead < queued.length) {
        const entry = queued[queueHead]!;
        queued[queueHead] = undefined;
        queueHead++;
        if (queueHead === queued.length) {
          queued.length = 0;
          queueHead = 0;
        } else if (queueHead >= 64 && queueHead * 2 >= queued.length) {
          queued.splice(0, queueHead);
          queueHead = 0;
        }
        const { frame, epoch: current } = entry;
        if (current !== epoch.current) continue;
        submitting++;
        const native = decoderFunctions(decoder.current);
        const { width, height, ptsUs, key } = frame.header;
        decodingPicture.current = { generation: frame.header.generation, width, height };
        let result: Promise<boolean>;
        try {
          result = native
            ? decodeDisplayFrame(native, binary, frame.payload, {
                epoch: String(current),
                width,
                height,
                pts: ptsUs,
                key,
                replayed: frame.replayed,
              })
            : Promise.resolve(false);
        } catch {
          result = Promise.resolve(false);
        }
        void result
          .then(
            (accepted) => {
              if (!accepted && !disposed && current === epoch.current) lease.requestKeyframe();
            },
            () => {
              if (!disposed && current === epoch.current) lease.requestKeyframe();
            },
          )
          .finally(() => {
            submitting--;
            if (pending.delete(frame)) bytes -= frame.payload.byteLength;
            frame.done();
            submit();
          });
      }
    };
    const frames = lease.onFrame((frame) => {
      const state = lease.getSnapshot();
      if (
        disposed ||
        state.connection === "closed" ||
        (state.display && !["starting", "live"].includes(state.display.state))
      ) {
        frame.done();
        return;
      }
      if (connection !== frame.connection || generation !== frame.header.generation) {
        if (!frame.header.key) {
          frame.done();
          lease.requestKeyframe();
          return;
        }
        clear(holdsPicture);
        connection = frame.connection;
        generation = frame.header.generation;
      }
      // A dropped frame breaks the reference chain, so nothing but a key follows it.
      if (awaitingKey && !frame.header.key) {
        frame.done();
        return;
      }
      const replayWindow =
        (frame as DisplayFrame & { readonly replayWindow?: boolean }).replayWindow ??
        frame.replayed;
      if (
        pending.size >=
          (replayWindow
            ? 600
            : state.display?.displayWindow === 1
              ? displayViewerWindowFrames
              : 4) ||
        (pending.size > 0 && bytes + frame.payload.byteLength > 1_048_576)
      ) {
        frame.done();
        awaitingKey = true;
        lease.requestKeyframe();
        return;
      }
      awaitingKey = false;
      pending.add(frame);
      bytes += frame.payload.byteLength;
      queued.push({ frame, epoch: epoch.current });
      submit();
    });
    phoneChanged();
    return () => {
      disposed = true;
      requestKeyframe.current = null;
      frames();
      unsubscribe();
      invalidate();
      const next = identity.current;
      clear(
        preserve &&
          mounted.current &&
          next.hostClient === hostClient &&
          next.pictureKey === pictureKey &&
          next.authorityKey === authorityKey &&
          authorityKey !== null,
      );
      release();
    };
  }, [
    active,
    attached,
    foreground,
    hostClient,
    resetDecoder,
    scope,
    source,
    phone,
    interactive,
    binary,
    preserve,
    authorityKey,
    machineId,
    sourceKey,
  ]);
  const mediaTarget = useMemo(
    () =>
      source.kind === "owner-view"
        ? mediaTargetForOwnerView(source)
        : mediaTargetForTaskSession(source.sessionId, source.appKey),
    [source],
  );
  const [mediaAttempt, setMediaAttempt] = useState(0);
  // Keep same-target native surfaces mounted across recoverable authority rebinds while
  // still remounting on principal/client changes or explicit Retry.
  const mediaSurfaceOwner = useRef({ hostClient, authority: authorityKey, epoch: 0 });
  if (
    mediaSurfaceOwner.current.hostClient !== hostClient ||
    (authorityKey !== null &&
      mediaSurfaceOwner.current.authority !== null &&
      mediaSurfaceOwner.current.authority !== authorityKey)
  ) {
    mediaSurfaceOwner.current = {
      hostClient,
      authority: authorityKey,
      epoch: mediaSurfaceOwner.current.epoch + 1,
    };
  } else if (authorityKey !== null) {
    mediaSurfaceOwner.current.authority = authorityKey;
  }
  const mediaSurfaceKey = JSON.stringify([
    mediaSurfaceOwner.current.epoch,
    sourceKey,
    mediaAttempt,
  ]);
  const mediaIdentity = JSON.stringify([sourceKey, authorityKey, mediaAttempt]);
  const [reported, setReported] = useState<{
    readonly identity: string;
    readonly state: NativeMediaStatePayload;
  } | null>(null);
  const mediaState = reported?.identity === mediaIdentity ? reported.state : null;
  const onMediaState = useCallback(
    (state: NativeMediaStatePayload) => setReported({ identity: mediaIdentity, state }),
    [mediaIdentity],
  );
  const mediaStatus = mediaPictureStatus(mediaState, false);
  const mediaView = mediaPictureView(mediaStatus);
  const windowPicture = useMemo<DisplayPicture | null>(() => {
    if (mediaState?.displayWindow !== true || mediaState.stale || mediaState.phase !== "live")
      return null;
    const geometry = mediaPictureGeometry(mediaState);
    return (
      geometry && {
        generation: geometry.geometryRevision,
        width: geometry.viewportWidth,
        height: geometry.viewportHeight,
      }
    );
  }, [mediaState]);
  useEffect(() => {
    if (phone || windowPicture === null || !active || !foreground) return;
    if (source.kind === "owner-view") recovered?.(source);
    onPageSize?.({ width: windowPicture.width, height: windowPicture.height });
  }, [active, foreground, onPageSize, phone, recovered, source, windowPicture]);
  const mediaWords =
    mediaStatus.reason === "update-required"
      ? "Update Opensteer to view this window."
      : displayPictureWords(mediaStatus, {
          target: label,
          machine: bar?.detail ?? "Your Mac",
          phone: false,
        });
  const picture = phone ? phonePicture : windowPicture;
  const shown = phone ? phoneShown : mediaView.shows !== "nothing";
  const stale = phone
    ? interactive && shown && displayState?.connection === "connecting"
    : mediaView.shows === "last-picture";
  const navigable =
    interactive &&
    phone &&
    inputLease !== null &&
    shown &&
    !restarting &&
    !timedOut &&
    !stale &&
    displayState?.input === "available";
  const go = (to: PhoneNavigationTo) => {
    if (picture === null) return;
    if (controls.current) controls.current.navigate(picture.generation, to);
    else inputLease?.input(picture.generation, [{ kind: "nav", to }]);
  };
  const state = displayState?.power === "available" ? displayState.display?.state : null;
  const power =
    (state === "screen-off" && phoneViewerPower(phoneDisplay, "wake")) ||
    (state === "live" && phoneViewerPower(phoneDisplay, "lock"))
      ? state
      : null;
  const stage = (
    <View accessibilityLabel={label} style={styles.stage}>
      <Animated.View style={[StyleSheet.absoluteFill, lift]}>
        {phone ? (
          <NativeDisplay
            ref={decoder}
            style={[StyleSheet.absoluteFill, (restarting || timedOut) && { opacity: 0 }]}
            onNeedsKeyframe={({ nativeEvent }) => {
              // A view whose reset was made before it existed joins its window at the empty
              // epoch and would refuse every frame of this one: reset it now, then ask for a key.
              if (nativeEvent.epoch === "" && epoch.current > 0) {
                resetDecoder(epoch.current);
                requestKeyframe.current?.();
                return;
              }
              if (nativeEvent.epoch !== String(epoch.current)) return;
              if (nativeEvent.pictureGone) {
                controls.current?.resetInput();
                setPicture(null);
                setShown(false);
                report.current?.({ kind: "cleared" });
              }
              requestKeyframe.current?.();
            }}
            onReady={({ nativeEvent }) => {
              if (nativeEvent.epoch !== String(epoch.current) || !active || !foreground || !scope)
                return;
              setShown(true);
              setPicture(decodingPicture.current);
              if (decodingPicture.current && source.kind === "owner-view") recovered?.(source);
              onPageSize?.({ width: nativeEvent.width, height: nativeEvent.height });
              report.current?.({
                kind: "drawn",
                width: nativeEvent.width,
                height: nativeEvent.height,
              });
            }}
          />
        ) : (
          <MobileMediaSurface
            key={mediaSurfaceKey}
            active={active && foreground && !timedOut && authorityKey !== null}
            cornerRadius={0}
            hostClient={hostClient}
            mode={interactive ? "control" : "watch"}
            onState={onMediaState}
            preserve={authorityKey !== null || restarting}
            style={[StyleSheet.absoluteFill, (restarting || timedOut) && { opacity: 0 }]}
            target={mediaTarget}
            upscale
          />
        )}
        {interactive && inputLease ? (
          <DisplayControls
            key={scope}
            ref={controls}
            lease={inputLease}
            onCanType={setCanType}
            {...(bar === undefined ? {} : { onTyping: bar.onTyping })}
            picture={picture}
            phone={phone}
            visible={
              active &&
              foreground &&
              shown &&
              !(phone ? words : mediaWords) &&
              !stale &&
              !restarting &&
              !timedOut
            }
          />
        ) : null}
        {stale ? (
          <Animated.View entering={dim} exiting={exit} pointerEvents="none" style={styles.stale}>
            <LastPictureChip pulse={0} />
          </Animated.View>
        ) : null}
        {interactive && phone && active && foreground && displayState?.input !== "available" ? (
          <GlassSurface shape="capsule" style={styles.badge}>
            <Symbol name="eye" size={13} tint={color.textSoft} />
            <AppText maxFontSizeMultiplier={controlFontScaleLimit} role="caption" tone="soft">
              View only
            </AppText>
          </GlassSurface>
        ) : null}
        {restarting || timedOut ? (
          <View style={styles.status}>
            <AppText role="secondary" style={styles.statusText} tone="soft">
              {restarting ? "Reconnecting…" : "This view has ended"}
            </AppText>
            {timedOut && onReopen ? <SecondaryButton label="Reopen" onPress={onReopen} /> : null}
          </View>
        ) : runPlace === undefined &&
          (!shown ||
            (phone ? !preserve && (words || updateName !== null) : mediaWords !== null)) ? (
          <View style={[styles.status, !phone && shown && styles.statusOnPicture]}>
            {phone && !words && updateName === null ? (
              <ActivityIndicator color={color.muted} />
            ) : null}
            <AppText role="secondary" style={styles.statusText} tone="soft">
              {phone
                ? (updateName ?? words ?? `Connecting to ${label}…`)
                : (mediaWords ??
                  updateName ??
                  (startingSlow
                    ? "macOS is taking longer to start sharing this window."
                    : "Starting window sharing…"))}
            </AppText>
            {!phone && mediaView.retry ? (
              <SecondaryButton
                label="Retry"
                onPress={() => setMediaAttempt((attempt) => attempt + 1)}
              />
            ) : null}
            {interactive && phone && power === "screen-off" ? (
              <SecondaryButton label="Wake phone" onPress={() => inputLease?.power("wake")} />
            ) : null}
            {terminal &&
            (!phone || onReopen) &&
            mediaView.protectedReason === null &&
            !mediaView.asleep ? (
              <SecondaryButton
                label={phone ? "Reopen" : "Open again"}
                onPress={() => (onReopen ? onReopen() : reopen.current?.())}
              />
            ) : null}
          </View>
        ) : null}
      </Animated.View>
      {banner.row}
    </View>
  );
  if (bar === undefined) return stage;
  const startTyping = () => controls.current?.startTyping();
  const keyboard = (
    <ToolbarButton
      accessibilityHint={`Types into the ${phone ? "phone" : "app"}`}
      disabled={!canType}
      label="Keyboard"
      onPress={startTyping}
      symbol="keyboard"
    />
  );
  const menu: NativeMenuSection[] = [
    [
      ...(windowKeyboard && !keyboardInBar
        ? [{ disabled: !canType, id: "keyboard", label: "Keyboard", onPress: startTyping }]
        : []),
      ...(interactive && phone && power === "live"
        ? [
            {
              icon: "lock" as const,
              id: "lock",
              label: "Lock phone",
              onPress: () => inputLease?.power("lock"),
            },
          ]
        : []),
    ],
    chatChoices,
    voice ? [{ id: "voice", ...voice }] : [],
    bar.menu,
  ];
  return (
    <View
      onLayout={(event) => setViewerWidth(event.nativeEvent.layout.width)}
      style={styles.viewer}
      testID="display-viewer"
    >
      {stage}
      <View collapsable={false} ref={foot}>
        <PlaceVoiceDock />
        {interactive && phone ? (
          // The phone's own keys, under its screen as its navigation bar is, with Keyboard.
          <View style={styles.keysRow} testID="phone-keys">
            {navigation.length > 0 ? (
              <GlassSurface interactive shape="capsule" style={styles.keys}>
                {navigation.map(({ label, to }) => (
                  <Pressable
                    accessibilityLabel={navLabels[to] ?? label}
                    accessibilityRole="button"
                    accessibilityState={{ disabled: !navigable }}
                    disabled={!navigable}
                    key={to}
                    onPress={() => go(to)}
                    style={({ pressed }) => [styles.key, pressed && styles.pressed]}
                  >
                    <Symbol
                      name={navSymbols[to]}
                      size={to === "back" ? 18 : 15}
                      tint={navigable ? color.text : color.mutedDim}
                      weight="semibold"
                    />
                  </Pressable>
                ))}
              </GlassSurface>
            ) : null}
            {keyboard}
          </View>
        ) : null}
        <Toolbar edge="bottom" testID="display-toolbar">
          <ToolbarLeave />
          <PlaceNameCapsule
            app={bar.app}
            hostClient={hostClient}
            machineId={machineId}
            phone={phone}
            tabId={bar.tabId}
            title={bar.title}
          />
          {keyboardInBar ? keyboard : null}
          {menu.some((section) => section.length > 0) ? (
            <ToolbarMenu label="More" sections={menu} symbol="ellipsis" title={bar.title} />
          ) : null}
          <ToolbarDock
            axis="horizontal"
            here={here}
            wide={viewerWidth !== null && viewerWidth >= regularWidth}
          />
        </Toolbar>
      </View>
    </View>
  );
}
/** A view this close to its expiry when it comes into sight is renewed at once. */
const renewSoonMs = 90_000;

/** Thumbnails and full viewers keep the same exact owner generation alive. */
function useVisibleOwnerRetention(
  hostClient: HostClient,
  source: NativeViewerSource,
  active: boolean,
): void {
  const viewId = source.kind === "owner-view" ? source.viewId : null;
  const generation = source.kind === "owner-view" ? source.generation : null;
  const selectView = useCallback(
    (snapshot: HostSnapshot) =>
      viewId === null
        ? null
        : (snapshot.machines
            .flatMap((machine) => machine.computerUse?.ownerViews ?? [])
            .find((view) => view.viewId === viewId && view.generation === generation) ?? null),
    [generation, viewId],
  );
  const view = useHostSelector(hostClient, selectView);
  const ready = view?.state === "ready";
  const expiresAt = useRef<string | null>(null);
  expiresAt.current = view?.expiresAt ?? null;
  useEffect(() => {
    if (!active || !ready || viewId === null || generation === null) return;
    const held = hostClient.retainComputerView(viewId, generation);
    const expiry = expiresAt.current;
    if (expiry !== null && Date.parse(expiry) - Date.now() < renewSoonMs)
      void hostClient.renewComputerView(viewId, generation).catch(() => undefined);
    return () => held.release();
  }, [active, generation, hostClient, ready, viewId]);
}

/**
 * The person's own view of an app or phone — one they opened — by
 * its exact generation. It is kept alive only while it is in front of the
 * reader here, as the web keeps it. A closed or replaced view says so and
 * stays ended: a task holding the same app never stands in for it.
 */
export function ComputerOwnerView(props: {
  readonly active: boolean;
  readonly onTyping: (typing: boolean) => void;
  readonly appKey: string | null;
  readonly generation: number;
  readonly hostClient: HostClient;
  readonly machineId: string;
  readonly menu?: NativeMenuSection;
  /** Opens the tab again, as the person's own Open, once this view has ended. */
  readonly onReopen: () => void;
  readonly reconnect?: ReturnType<typeof useOwnerViewReconnect> | undefined;
  /** The tab this view is shown as. */
  readonly tabId: string;
  readonly viewId: string;
}) {
  const { active, generation, hostClient, viewId } = props;
  const machine = useHostSelector(hostClient, (snapshot) =>
    snapshot.machines.find((value) => value.id === props.machineId),
  );
  const view = machine?.computerUse?.ownerViews?.find((value) => value.viewId === viewId);
  const current =
    view !== undefined && view.generation === generation && view.state !== "closed" ? view : null;
  const phone = props.appKey === null;
  const machineName = machine?.name ?? (phone ? "Your phone" : "Your Mac");
  const label = phone
    ? machineName
    : view?.target.kind === "app"
      ? view.target.app.displayName
      : "This app";
  if (current === null)
    return (
      <View style={styles.stage}>
        <View style={styles.status}>
          <AppText role="bodyMedium" style={styles.statusText}>
            {props.reconnect?.state === "reconnecting" ? "Reconnecting…" : "This view has ended"}
          </AppText>
          {props.reconnect?.state !== "reconnecting" ? (
            <SecondaryButton
              accessibilityLabel={phone ? "Reopen phone" : `Reopen ${label}`}
              label="Reopen"
              onPress={props.onReopen}
            />
          ) : null}
        </View>
      </View>
    );
  return (
    <ComputerDisplay
      bar={{
        app: current.target.kind === "app" ? current.target.app : undefined,
        detail: phone ? null : machineName,
        menu: props.menu ?? [],
        onTyping: props.onTyping,
        tabId: props.tabId,
        title: label,
      }}
      interactive
      active={active && props.reconnect?.state !== "timed-out"}
      hostClient={hostClient}
      label={label}
      machineId={props.machineId}
      phone={phone}
      onReopen={phone || props.reconnect?.state === "timed-out" ? props.onReopen : undefined}
      ownerReconnect={props.reconnect}
      source={{ generation, kind: "owner-view", viewId }}
    />
  );
}

const styles = StyleSheet.create({
  // Enough to read as "not now" over the picture, never enough to hide it.
  stale: { ...StyleSheet.absoluteFill, backgroundColor: "rgba(8, 8, 8, 0.3)" },
  badge: {
    alignItems: "center",
    flexDirection: "row",
    gap: space[6],
    paddingHorizontal: space[12],
    paddingVertical: space[6],
    position: "absolute",
    right: space[12],
    top: space[12],
  },
  key: { alignItems: "center", height: 44, justifyContent: "center", width: 42 },
  keys: { alignItems: "center", flexDirection: "row", paddingHorizontal: space[2] },
  // Centred under the screen, as the phone's own navigation bar is.
  keysRow: {
    alignItems: "center",
    flexDirection: "row",
    gap: space[8],
    justifyContent: "center",
    paddingHorizontal: space[12],
    paddingTop: space[8],
  },
  pressed: { opacity: 0.6 },
  stage: {
    backgroundColor: color.background,
    borderRadius: radius.xs,
    flex: 1,
    overflow: "hidden",
  },
  status: {
    alignItems: "center",
    backgroundColor: color.background,
    bottom: 0,
    gap: space[12],
    justifyContent: "center",
    left: 0,
    padding: space[24],
    position: "absolute",
    right: 0,
    top: 0,
  },
  statusOnPicture: { backgroundColor: "transparent" },
  statusText: { textAlign: "center" },
  viewer: { flex: 1 },
});

const navLabels: Partial<Record<PhoneNavigationTo, string>> = {
  back: "Phone back",
  home: "Home",
  recents: "Recent apps",
};
const navSymbols: Readonly<Record<PhoneNavigationTo, SFSymbolName>> = {
  back: "chevron.left",
  home: "circle",
  recents: "square",
  notifications: "bell",
};
