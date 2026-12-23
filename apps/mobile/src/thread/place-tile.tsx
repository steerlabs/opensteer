import { faviconInk, type HostClient, type NamedPlace } from "@opensteer/client/host";
import { useTabIcon } from "@opensteer/client/react";
import { memo, useState, type ReactNode } from "react";
import { StyleSheet, View, type ViewStyle } from "react-native";
import Animated, { useAnimatedStyle, withTiming } from "react-native-reanimated";
import { opensteerAppGlyph } from "../browser/agent-surface.js";
import { MacAppIcon } from "../computers/app-mark.js";
import { color } from "../theme.js";
import { FaviconImage } from "../ui/favicon-image.js";
import { duration } from "../ui/motion.js";
import { AppText } from "../ui/primitives.js";
import { Symbol } from "../ui/symbol.js";

/**
 * A named place's icon standing on a ground of its own, so icons of any shape and colour read as
 * one set: a rounded tile in a list, or a disc where several overlap (`round`). Decoration:
 * whatever it sits beside names the place.
 */
export const PlaceTile = memo(function PlaceTile(props: {
  readonly hostClient: HostClient;
  readonly place: NamedPlace;
  readonly round?: boolean;
  readonly size: number;
}): ReactNode {
  const { hostClient, place, size } = props;
  const { icon } = place;
  const round = props.round === true;
  const shape = {
    borderRadius: round ? size / 2 : Math.round(size / 4),
    height: size,
    width: size,
  } satisfies ViewStyle;
  return (
    <View
      accessibilityElementsHidden
      importantForAccessibility="no-hide-descendants"
      style={[styles.ground, shape]}
    >
      {icon.kind === "site" ? (
        <SiteFace
          hostClient={hostClient}
          iconRef={icon.ref}
          name={place.site ?? place.title}
          shape={shape}
          size={size}
          tabId={icon.tabId ?? null}
          url={icon.url}
        />
      ) : icon.kind === "app" ? (
        // An app's icon is a tile already, and fills this one; on a disc it keeps its own margin.
        <MacAppIcon
          app={{ bundleId: icon.bundleId, displayName: icon.name, teamId: null }}
          fitArtwork={!round}
          hostClient={hostClient}
          machineId={icon.machineId}
          size={size}
        />
      ) : (
        <Symbol
          name={icon.kind === "phone" ? "smartphone" : opensteerAppGlyph}
          size={Math.round(size * iconShare)}
          tint={color.textSoft}
        />
      )}
    </View>
  );
});

/**
 * A site's icon on a light ground, as the light tab strip it was drawn for; one drawn in light
 * marks alone keeps the dark one. The site's initial stands there until the icon has decoded, and
 * for a site with none.
 */
function SiteFace(props: {
  readonly hostClient: HostClient;
  readonly iconRef: string | null;
  readonly name: string;
  readonly shape: ViewStyle;
  readonly size: number;
  readonly tabId: string | null;
  readonly url: string | null;
}): ReactNode {
  const { shape, size } = props;
  const favicon = useTabIcon(props.hostClient, props.tabId, props.iconRef, props.url);
  // An icon this phone already holds is drawn at once; only one that arrives later fades in.
  const [loaded, setLoaded] = useState(favicon);
  const [failed, setFailed] = useState<string | null>(null);
  const ready = favicon !== null && loaded === favicon && failed !== favicon;
  const fade = useAnimatedStyle(
    () => ({ opacity: withTiming(ready ? 1 : 0, { duration: duration.exit }) }),
    [ready],
  );
  const side = Math.round(size * iconShare);
  return (
    <>
      <AppText
        maxFontSizeMultiplier={1}
        role="captionMedium"
        style={{ fontSize: Math.round(size * 0.45), lineHeight: Math.round(size * 0.6) }}
        tone="soft"
      >
        {props.name.charAt(0).toUpperCase()}
      </AppText>
      {favicon === null || failed === favicon ? null : (
        <Animated.View
          style={[
            styles.face,
            shape,
            { backgroundColor: faviconInk(favicon) === "light" ? ground : color.faviconBacking },
            fade,
          ]}
        >
          <FaviconImage
            backedByParent
            favicon={favicon}
            onError={() => setFailed(favicon)}
            onLoad={() => setLoaded(favicon)}
            style={{ borderRadius: Math.round(size / 10), height: side, width: side }}
          />
        </Animated.View>
      )}
    </>
  );
}

/** How much of its tile an icon takes: the rest is the ground that sets it apart. */
const iconShare = 0.6;
const ground = color.surfacePressed;

const styles = StyleSheet.create({
  face: { alignItems: "center", justifyContent: "center", position: "absolute" },
  ground: {
    alignItems: "center",
    backgroundColor: ground,
    borderCurve: "continuous",
    justifyContent: "center",
  },
});
