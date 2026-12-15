import type { HostClient } from "@opensteer/client/host";
import { useAppIcon } from "@opensteer/client/react";
import type { DesktopAppIdentity } from "@opensteer/core";
import { useState, type ReactNode } from "react";
import { Image, StyleSheet, View } from "react-native";
import { color, radius } from "../theme.js";
import { AppText } from "../ui/primitives.js";

/**
 * A Mac app's mark: its initial on an icon-shaped tile, where the app's own
 * icon is not on the phone. It is decoration; whatever it sits beside names
 * the app.
 */
export function AppMark(props: {
  readonly blocked?: boolean | undefined;
  readonly name: string;
  readonly pending?: boolean;
  /** Its side, in points; the initial and the corners keep to it. */
  readonly size?: number;
}): ReactNode {
  const size = props.size ?? 32;
  return (
    <View
      accessibilityElementsHidden
      importantForAccessibility="no-hide-descendants"
      style={[
        styles.mark,
        // The corners of a macOS icon, at any size.
        { borderRadius: Math.max(radius.xs, size * 0.29), height: size, width: size },
        props.pending === true && styles.pending,
        props.blocked === true && styles.blocked,
      ]}
    >
      {/* The tile is a fixed size, so its letter is too. */}
      <AppText
        maxFontSizeMultiplier={1}
        role="secondaryMedium"
        style={{ fontSize: Math.round(size * 0.46), lineHeight: Math.round(size * 0.6) }}
        tone="soft"
      >
        {props.name.trim().charAt(0).toUpperCase()}
      </AppText>
    </View>
  );
}

/**
 * The app's own icon, read once per app from the Mac it is on and kept for the
 * session; its initial stands in until then and wherever the Mac cannot say.
 * A macOS icon draws its own shape, so it is shown as it comes.
 */
export function MacAppIcon(props: {
  /** A Mac app's own icon; a Windows or Linux app is drawn as its initial. */
  readonly app: DesktopAppIdentity;
  readonly blocked?: boolean;
  readonly hostClient: HostClient;
  readonly machineId: string;
  readonly size?: number;
  readonly iconPng?: string | null;
  /** Align the visible body of an icon with adjacent tiles in the launcher. */
  readonly fitArtwork?: boolean;
}): ReactNode {
  const size = props.size ?? 32;
  const read = useAppIcon(props.hostClient, props.iconPng ? null : props.machineId, props.app);
  const png = props.iconPng ?? read;
  const [failed, setFailed] = useState<string | null>(null);
  if (!png || png === failed)
    return <AppMark blocked={props.blocked} name={props.app.displayName} size={size} />;
  // A Mac icon's shadow and clear margin take up about 18% of its canvas.
  const side = props.fitArtwork ? size + 2 * Math.round(size * 0.1) : size;
  const image = (
    <Image
      accessibilityIgnoresInvertColors
      accessibilityElementsHidden
      importantForAccessibility="no-hide-descendants"
      onError={() => setFailed(png)}
      resizeMode="contain"
      source={{ uri: `data:image/png;base64,${png}` }}
      style={[{ height: side, width: side }, props.blocked === true && styles.blocked]}
      testID={props.fitArtwork ? "new-tab-mac-canvas" : undefined}
    />
  );
  return props.fitArtwork ? (
    <View style={[styles.canvas, { height: size, width: size }]}>{image}</View>
  ) : (
    image
  );
}

const styles = StyleSheet.create({
  blocked: { opacity: 0.45 },
  canvas: { alignItems: "center", justifyContent: "center" },
  mark: {
    alignItems: "center",
    backgroundColor: color.surfaceRaised,
    borderColor: color.line,
    borderCurve: "continuous",
    borderWidth: StyleSheet.hairlineWidth,
    justifyContent: "center",
  },
  pending: {
    backgroundColor: "transparent",
    borderColor: color.lineStrong,
    borderStyle: "dashed",
    borderWidth: 1,
  },
});
