import type { HostClient } from "@opensteer/client/host";
import type { PhoneNavigationTo, phoneViewerNavigation } from "@opensteer/client/integrations";
import type { ComputerAppIdentity } from "@opensteer/protocol";
import { useState, type ReactNode } from "react";
import { I18nManager, Pressable, StyleSheet, View } from "react-native";
import { regularWidth } from "../browser/browser-viewport.js";
import { useRankedPlaceAgents } from "../browser/place-agents.js";
import { ToolbarLeave, useNativeBarAway } from "../browser/place-bar.js";
import { ToolbarDock, useChatChoices } from "../browser/place-dock.js";
import { PlaceVoiceDock } from "../browser/place-foot.js";
import { usePlaceLayout } from "../browser/place-layout.js";
import { PlaceRail } from "../browser/place-rail.js";
import { keyboardFits } from "../browser/toolbar-model.js";
import { Toolbar, ToolbarButton, ToolbarMenu } from "../browser/toolbar.js";
import { useStandsAtFoot } from "../tabs/pins.js";
import { color, space } from "../theme.js";
import type { NativeMenuOption, NativeMenuSection } from "../thread/composer-menu.js";
import { GlassSurface } from "../ui/glass.js";
import { useContentInsets } from "../ui/pane.js";
import { physicalMargin } from "../ui/physical-edges.js";
import { Symbol, type SFSymbolName } from "../ui/symbol.js";
import { useVoiceAction } from "../voice/use-voice-action.js";
import { PlaceNameCapsule } from "./place-name-capsule.js";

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
  /** The tab shown, whose agents the bar names. */
  readonly tabId: string;
  readonly title: string;
}

/**
 * A Mac app or a phone as a place: its picture (`children`) over its own bar, clear of the pane's
 * edges, with chat and Tabs in iPhone Duo's rail where a page has them. The picture's stream and
 * its input are `ComputerDisplay`'s; this only says where things stand.
 */
export function ComputerPlace(props: {
  readonly bar: ComputerBar;
  readonly children: ReactNode;
  readonly hostClient: HostClient;
  /** Absent for a view that is only watched. */
  readonly keyboard: { readonly disabled: boolean; readonly onPress: () => void } | null;
  /** The phone's own keys; null for a Mac app, or a phone that is only watched. */
  readonly keys: {
    readonly disabled: boolean;
    readonly navigation: ReturnType<typeof phoneViewerNavigation>;
    readonly onPress: (to: PhoneNavigationTo) => void;
  } | null;
  /** What the display itself adds to More. */
  readonly choices: readonly NativeMenuOption[];
  readonly machineId: string | undefined;
  readonly phone: boolean;
}): ReactNode {
  const { bar, hostClient, keys, phone } = props;
  useNativeBarAway();
  const foot = useStandsAtFoot(bar.tabId);
  const [width, setWidth] = useState<number | null>(null);
  const insets = useContentInsets();
  const place = usePlaceLayout(insets.top);
  const { rail } = place;
  const here = useRankedPlaceAgents(hostClient, bar.tabId);
  const chatChoices = useChatChoices(here, `Ask about this ${phone ? "phone" : "app"}`);
  const voice = useVoiceAction();
  const keyboard =
    props.keyboard === null ? null : (
      <ToolbarButton
        {...props.keyboard}
        accessibilityHint={`Types into the ${phone ? "phone" : "app"}`}
        label="Keyboard"
        symbol="keyboard"
      />
    );
  // A phone's Keyboard stands with its keys, under its screen; a window's in its bar, or in More.
  const keyboardInBar = !phone && keyboardFits(width, rail !== null);
  const menu: NativeMenuSection[] = [
    [
      ...(props.keyboard !== null && !phone && !keyboardInBar
        ? [{ ...props.keyboard, id: "keyboard", label: "Keyboard" }]
        : []),
      ...props.choices,
    ],
    chatChoices,
    voice ? [{ id: "voice", ...voice }] : [],
    bar.menu,
  ];
  return (
    <View style={styles.fill}>
      <View
        onLayout={(event) => setWidth(event.nativeEvent.layout.width)}
        style={[
          styles.fill,
          { marginBottom: place.foot, marginTop: place.top },
          physicalMargin(insets.left, insets.right, I18nManager.isRTL),
        ]}
        testID="display-viewer"
      >
        {props.children}
        <View collapsable={false} ref={foot}>
          <PlaceVoiceDock />
          {keys === null ? null : (
            // The phone's own keys, under its screen as its navigation bar is, with Keyboard.
            <View style={styles.keysRow} testID="phone-keys">
              {keys.navigation.length > 0 ? (
                <GlassSurface interactive shape="capsule" style={styles.keys}>
                  {keys.navigation.map(({ label, to }) => (
                    <Pressable
                      accessibilityLabel={navLabels[to] ?? label}
                      accessibilityRole="button"
                      accessibilityState={{ disabled: keys.disabled }}
                      disabled={keys.disabled}
                      key={to}
                      onPress={() => keys.onPress(to)}
                      style={({ pressed }) => [styles.key, pressed && styles.pressed]}
                    >
                      <Symbol
                        name={navSymbols[to]}
                        size={to === "back" ? 18 : 15}
                        tint={keys.disabled ? color.mutedDim : color.text}
                        weight="semibold"
                      />
                    </Pressable>
                  ))}
                </GlassSurface>
              ) : null}
              {keyboard}
            </View>
          )}
          <Toolbar edge="bottom" testID="display-toolbar">
            <ToolbarLeave />
            <PlaceNameCapsule
              app={bar.app}
              hostClient={hostClient}
              machineId={props.machineId}
              phone={phone}
              tabId={bar.tabId}
              title={bar.title}
            />
            {keyboardInBar ? keyboard : null}
            {menu.some((section) => section.length > 0) ? (
              <ToolbarMenu label="More" sections={menu} symbol="ellipsis" title={bar.title} />
            ) : null}
            {rail === null ? (
              <ToolbarDock
                axis="horizontal"
                here={here}
                wide={width !== null && width >= regularWidth}
              />
            ) : null}
          </Toolbar>
        </View>
      </View>
      {rail === null ? null : <PlaceRail here={here} rail={rail} shown={!place.keyboardUp} />}
    </View>
  );
}

const styles = StyleSheet.create({
  fill: { flex: 1 },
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
