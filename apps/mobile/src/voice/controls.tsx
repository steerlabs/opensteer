import { VoiceContext } from "@opensteer/client/react";
import type { VoiceSnapshot } from "@opensteer/client/voice";
import { useContext, useId, useLayoutEffect, useSyncExternalStore, type ReactNode } from "react";
import { ActivityIndicator, Pressable, StyleSheet, View } from "react-native";
import { color, material, radius } from "../theme.js";
import { ComposerGlyph } from "../thread/composer-bar.js";
import type { ActionLineValue } from "../ui/action-line.js";
import { issueLine } from "../ui/client-feedback.js";
import { notSentIssue } from "../ui/connection-live.js";
import { useSelectedHostClient } from "../ui/mobile-client-context.js";
import { useInFront } from "../ui/in-front.js";
import { Symbol } from "../ui/symbol.js";
import { DockedBar, FloatingBar } from "./active-bar-loader.js";
import {
  useVoiceAvailable,
  useVoiceShowing,
  useVoiceValue,
  voiceBarHeight,
} from "./use-voice-value.js";

export { voiceBarHeight };

const selectPhase = ({ phase }: VoiceSnapshot) => phase;

/**
 * Home composer's way in: starts voice, or ends the call. `disc` is the bar's
 * trailing circle when there is nothing to send; `glyph` sits among the
 * other toolbar glyphs.
 */
export function VoiceMic(props: {
  readonly disabled: boolean;
  readonly face?: "disc" | "glyph";
  /** Where a call that can't start now says so: offline, it isn't started. */
  readonly onLine?: ((line: ActionLineValue | null) => void) | undefined;
}): ReactNode {
  const controller = useContext(VoiceContext);
  const hostClient = useSelectedHostClient();
  const offered = useVoiceAvailable();
  const phase = useVoiceValue(selectPhase);
  if (!controller || !offered) return null;
  const on = phase !== "idle";
  return (
    <Pressable
      accessibilityLabel={on ? "End voice" : "Talk to Opensteer"}
      accessibilityRole="button"
      accessibilityState={{ disabled: props.disabled, selected: on }}
      disabled={props.disabled && !on}
      onPress={() => {
        if (on) return void controller.stop();
        // A call needs the computer: offline it isn't started, and says so beside the bar.
        const unsent = hostClient === null ? null : notSentIssue(hostClient, "started");
        props.onLine?.(unsent === null ? null : issueLine(unsent, `voice:${Date.now()}`));
        if (unsent === null) void controller.start();
      }}
      style={props.disabled && !on ? styles.quiet : null}
    >
      {({ pressed }) =>
        phase === "connecting" ? (
          <View style={styles.micBox}>
            <ActivityIndicator color={color.ember} />
          </View>
        ) : on || props.face === "disc" ? (
          <View style={styles.micBox}>
            <View
              style={[
                on ? styles.micOn : styles.micDisc,
                pressed && (on ? material.accentPressed : styles.micDiscPressed),
              ]}
            >
              <Symbol
                name="waveform"
                size={17}
                tint={on ? color.inkOnEmber : color.background}
                weight="semibold"
              />
            </View>
          </View>
        ) : (
          <ComposerGlyph icon="waveform" />
        )
      }
    </Pressable>
  );
}

/**
 * A screen with a composer docks the bar above it while it is on top, never
 * over it; elsewhere the bar floats near the bottom. React Navigation keeps a
 * pushed screen's parent mounted, and a page keeps its side thread mounted but
 * hidden when the pair narrows, so a dock counts only while focused and in view.
 */
const focusedDocks: string[] = [];
const dockListeners = new Set<() => void>();
const dockStore = {
  subscribe(listener: () => void) {
    dockListeners.add(listener);
    return () => dockListeners.delete(listener);
  },
  current: () => focusedDocks.at(-1) ?? null,
  docked: () => focusedDocks.length > 0,
};
function changeDocks(change: () => void) {
  change();
  for (const listener of dockListeners) listener();
}

/**
 * `slot` is the Voice Thread's: the bar takes the start bar's exact place, so
 * it cross-fades in where it stands and brings no air of its own.
 */
export function VoiceDock(props: { readonly slot?: boolean }): ReactNode {
  const focused = useInFront();
  const controller = useContext(VoiceContext);
  const showing = useVoiceShowing();
  const token = useId();
  // Register in layout before `useSyncExternalStore`'s own layout check so a
  // later `VoiceOverlay` (as in `app.tsx`) never misses the dock on mount.
  useLayoutEffect(() => {
    if (!focused) return;
    changeDocks(() => void focusedDocks.push(token));
    return () =>
      changeDocks(() => {
        const index = focusedDocks.indexOf(token);
        if (index >= 0) focusedDocks.splice(index, 1);
      });
  }, [focused, token]);
  const active = useSyncExternalStore(dockStore.subscribe, dockStore.current);
  if (!focused || active !== token || !controller || !showing) return null;
  return <DockedBar controller={controller} {...(props.slot === true ? { slot: true } : {})} />;
}

/**
 * The bar for screens without any composer. Mount once, above the navigator.
 *
 * It stays under iOS sheets by choice. In a `FullWindowOverlay` it would stay on
 * top, but a Request card's `Modal` review needs a view controller to present
 * from, and that window-level view has none: Review would silently do nothing.
 */
export function VoiceOverlay(): ReactNode {
  const controller = useContext(VoiceContext);
  const showing = useVoiceShowing();
  const docked = useSyncExternalStore(dockStore.subscribe, dockStore.docked);
  if (docked || !controller || !showing) return null;
  return <FloatingBar controller={controller} />;
}

const styles = StyleSheet.create({
  micBox: { alignItems: "center", height: 44, justifyContent: "center", width: 44 },
  micOn: {
    ...material.accent,
    alignItems: "center",
    borderRadius: radius.full,
    height: 34,
    justifyContent: "center",
    width: 34,
  },
  // The light disc: the page's own ink inverted, the way Stop reads on desktop.
  micDisc: {
    ...material.mark,
    alignItems: "center",
    backgroundColor: color.text,
    borderRadius: radius.full,
    height: 34,
    justifyContent: "center",
    width: 34,
  },
  micDiscPressed: { backgroundColor: color.textSoft, transform: [{ scale: 0.95 }] },
  quiet: { opacity: 0.45 },
});
