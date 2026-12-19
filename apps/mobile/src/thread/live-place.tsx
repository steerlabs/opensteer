import {
  displayPictureWords,
  hostedIdentity,
  mediaPictureView,
  pageSiteLabel,
  reportRunPlacePicture,
  type HostClient,
  type RunPlacePicture,
  type RunPlacePictureReport,
} from "@opensteer/client/host";
import {
  forgetTabStill,
  useHostedPage,
  useRunPlaceDisplay,
  useTab,
  useTabStill,
  type RunPlaceView,
} from "@opensteer/client/react";
import type { TabKind } from "@opensteer/core";
import { useCallback, useEffect, useState, type ReactNode } from "react";
import { Image, StyleSheet, View } from "react-native";
import Animated from "react-native-reanimated";
import { HostedMobileWatch } from "../browser/hosted-browser.js";
import { browserCropCue } from "@opensteer/shared/browserPresentation";
import { isBrowserPictureCropped } from "../browser/browser-frame.js";
import { mediaPictureGeometry, mediaPictureStatus } from "../browser/media-picture.js";
import { MobileMediaSurface } from "../browser/mobile-media-surface.js";
import { ComputerDisplay } from "../computers/phone-display.js";
import type { NativeMediaStatePayload } from "../computers/phone-display-native.js";
import { color, radius, space } from "../theme.js";
import { appear, dim, exit } from "../ui/motion.js";
import { LastPictureChip } from "../ui/last-picture-chip.js";
import { AppText } from "../ui/primitives.js";
import { Symbol } from "../ui/symbol.js";
import { HostLine } from "../ui/address-text.js";

interface SurfaceProps {
  readonly active: boolean;
  readonly place: RunPlaceView;
  readonly hostClient: HostClient;
  readonly onPainted: (painted: boolean) => void;
  readonly onWords: (words: string | null) => void;
  readonly threadId: string;
}

/**
 * The live picture of the place a conversation's Run is in. A page or Mac window draws the tab's
 * media target and reports what made it to the screen. A phone's screen shows on the display
 * socket until phones move to the media plane: it draws the conversation's one stream.
 */
export function PlaceSurface(props: SurfaceProps): ReactNode {
  const hosted = useHostedPage(props.hostClient, props.place.placeKey);
  if (hosted) return <HostedMobileWatch {...props} person={hosted} tabId={props.place.placeKey} />;
  if (hostedIdentity(props.place.placeKey)) return null;
  return props.place.kind === "phone" ? <PhoneSurface {...props} /> : <MediaSurface {...props} />;
}

function MediaSurface({
  active,
  place,
  hostClient,
  onPainted,
  onWords,
  threadId,
}: SurfaceProps): ReactNode {
  const [state, setState] = useState<NativeMediaStatePayload | null>(null);
  const tab = useTab(hostClient, place.placeKey);
  const available = tab !== undefined && tab.state !== "unavailable" && place.kind !== "plugin";
  const still = useTabStill(
    hostClient,
    available ? place.placeKey : null,
    tab?.updatedAt ?? place.title,
  );
  const protectedPicture = state?.phase === "protected";
  // The Home dropped the still of a protected picture: the shared cache drops it too, so neither
  // form of the Run page, now or mounted later, draws it again.
  useEffect(() => {
    if (protectedPicture) forgetTabStill(hostClient, place.placeKey);
  }, [hostClient, place.placeKey, protectedPicture]);
  const geometry = available ? mediaPictureGeometry(state) : null;
  const poster = available && !protectedPicture && state?.hasPicture === true;
  const fallback = available && !protectedPicture && !poster && still ? still : null;
  const status = mediaPictureStatus(state, fallback !== null);
  const view = mediaPictureView(status);
  const width =
    geometry?.capture?.width ?? geometry?.viewportWidth ?? fallback?.width ?? state?.posterWidth;
  const height =
    geometry?.capture?.height ??
    geometry?.viewportHeight ??
    fallback?.height ??
    state?.posterHeight;
  useEffect(() => {
    const painted = available && !protectedPicture && width !== undefined && height !== undefined;
    onPainted(painted);
    reportRunPlacePicture(
      hostClient,
      threadId,
      place.placeKey,
      painted
        ? { kind: "drawn", width, height, stale: !active || view.stale }
        : { kind: "cleared" },
    );
  }, [
    active,
    available,
    height,
    hostClient,
    onPainted,
    place.placeKey,
    protectedPicture,
    threadId,
    view.stale,
    width,
  ]);

  const words =
    place.kind === "window"
      ? displayPictureWords(status, {
          target: place.title,
          machine: tab?.computer.name ?? "Your Mac",
          phone: false,
        })
      : view.asleep
        ? "This tab is asleep."
        : null;
  useEffect(() => onWords(available ? words : null), [available, onWords, words]);
  if (!available) return null;
  return (
    <>
      <MobileMediaSurface
        active={active && place.target !== null}
        cornerRadius={browserCropCue.radius}
        hostClient={hostClient}
        mode="watch"
        onState={setState}
        preserve
        style={StyleSheet.absoluteFill}
        target={place.target}
        upscale={!isBrowserPictureCropped(geometry)}
      />
      {fallback ? (
        <Image
          accessibilityIgnoresInvertColors
          fadeDuration={0}
          resizeMode="contain"
          source={{ uri: fallback.uri }}
          style={StyleSheet.absoluteFill}
        />
      ) : null}
    </>
  );
}

/**
 * A phone place's screen, drawn from the conversation's one display stream: the Run page holds
 * it once, whichever form shows it, so folding or unfolding never starts the picture over. It
 * starts blank however long the conversation has had a picture, until its first frame decodes.
 */
function PhoneSurface(props: SurfaceProps): ReactNode {
  const { place, hostClient, onPainted, onWords, threadId } = props;
  const sessionId = place.sessionId ?? null;
  const placeKey = place.placeKey;
  const display = useRunPlaceDisplay(hostClient, threadId, placeKey);
  const report = useCallback(
    (picture: RunPlacePictureReport) => {
      onPainted(picture.kind === "drawn");
      reportRunPlacePicture(hostClient, threadId, placeKey, picture);
    },
    [hostClient, onPainted, placeKey, threadId],
  );
  // The caller's cover says what the conversation counts; a phone's view has no words of its own.
  useEffect(() => onWords(null), [onWords]);
  if (sessionId === null || !place.machineId) return null;
  return (
    <ComputerDisplay
      active={props.active}
      hostClient={hostClient}
      label={place.title}
      machineId={place.machineId}
      phone
      preserveLastFrame
      runPlace={{ display, report }}
      source={{ kind: "task-session", sessionId }}
    />
  );
}

/**
 * What lies over a place's picture, the same in every form: nothing while it
 * is live, and the last picture dimmed a little while it waits for the next.
 * With no picture at all, a small form shows the place's kind; a page keeps
 * its size and names the place in it, over whatever it last drew. A form
 * whose own view has not drawn yet is covered as one with no picture.
 */
export function PictureCover(props: {
  readonly place: RunPlaceView;
  readonly painted: boolean;
  readonly words?: string | null;
  readonly picture: RunPlacePicture;
  /** The glyph's size in a small form; null for a page. */
  readonly glyph: number | null;
  /** Bumped by a tap on a stale picture: the chip acknowledges it. */
  readonly pulse?: number;
}): ReactNode {
  const { place } = props;
  const picture = props.painted ? props.picture : { ...props.picture, usable: false };
  const kind = place.kind;
  if (!picture.usable && props.glyph !== null) return <PlaceGlyph kind={kind} size={props.glyph} />;
  if (picture.usable && picture.fresh && !props.words) return null;
  const site = place.site ? pageSiteLabel(place.site) : null;
  return (
    <Animated.View
      entering={picture.usable ? dim : appear}
      exiting={exit}
      pointerEvents="none"
      style={[styles.cover, picture.usable ? styles.stale : styles.waiting]}
      testID={picture.usable ? "run-page-stale" : "run-page-waiting"}
    >
      {props.words && props.glyph === null ? (
        <AppText role="caption" style={styles.coverTitle}>
          {props.words}
        </AppText>
      ) : null}
      {picture.usable ? (
        props.glyph === null ? (
          <LastPictureChip pulse={props.pulse ?? 0} />
        ) : null
      ) : (
        <>
          <Symbol name={placeSymbol(kind)} size={24} tint={color.muted} />
          <AppText numberOfLines={1} role="secondaryMedium" style={styles.coverTitle}>
            {place.title}
          </AppText>
          {site && site !== place.title ? (
            <HostLine host={site} role="caption" tone="muted" />
          ) : null}
        </>
      )}
    </Animated.View>
  );
}

/** How a picture is described while it shows the place as it last was. */
export function pictureWords(picture: RunPlacePicture): string {
  return picture.usable && !picture.fresh ? ", last picture" : "";
}

/** What stands for a place with no picture to show: its kind, never an empty frame. */
export function PlaceGlyph(props: { readonly kind: TabKind; readonly size: number }): ReactNode {
  return (
    <View pointerEvents="none" style={styles.glyph}>
      <Symbol name={placeSymbol(props.kind)} size={props.size} tint={color.muted} />
    </View>
  );
}

function placeSymbol(kind: TabKind) {
  return kind === "page"
    ? "globe"
    : kind === "phone"
      ? "smartphone"
      : kind === "plugin"
        ? "square.grid.2x2"
        : "laptopcomputer";
}

/** Green says an agent is acting here, as everywhere else in the app. */
export function ActingRing(props: { readonly radius: number }): ReactNode {
  return <View pointerEvents="none" style={[styles.ring, { borderRadius: props.radius }]} />;
}

const styles = StyleSheet.create({
  glyph: {
    ...StyleSheet.absoluteFill,
    alignItems: "center",
    backgroundColor: color.surfaceRaised,
    justifyContent: "center",
  },
  cover: {
    ...StyleSheet.absoluteFill,
    alignItems: "center",
    gap: space[4],
    justifyContent: "center",
    paddingHorizontal: space[24],
  },
  // Enough to read as "not now" on a bright page, never enough to hide it.
  stale: { backgroundColor: "rgba(8, 8, 8, 0.3)" },
  // Over a page it last drew, or the empty stage: the place, named, waiting.
  waiting: { backgroundColor: "rgba(8, 8, 8, 0.72)" },
  coverTitle: { marginTop: space[6], maxWidth: "100%" },
  ring: {
    ...StyleSheet.absoluteFill,
    borderColor: color.green,
    borderWidth: 1.5,
  },
});

export const pictureRadius = radius.xs;
