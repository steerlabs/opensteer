import type { HostClient, PlaceIcon } from "@opensteer/client/host";
import { useTabIcon } from "@opensteer/client/react";
import { memo, useState, type ReactNode } from "react";
import { StyleSheet, View } from "react-native";
import { opensteerAppGlyph } from "../../browser/agent-surface.js";
import { AppMark, MacAppIcon } from "../../computers/app-mark.js";
import { color } from "../../theme.js";
import { FaviconImage } from "../../ui/favicon-image.js";
import { Symbol } from "../../ui/symbol.js";

/**
 * A place's own mark at `size` points: a page's site icon, a Mac app's icon,
 * or the phone's or a published app's glyph. Site icons are read once per
 * client, tab and reference, and kept (`useTabIcon`); the globe stands in until
 * one arrives, and wherever none can. Decoration: whatever it sits beside
 * names the place.
 */
export const PlaceMark = memo(function PlaceMark(props: {
  readonly hostClient: HostClient | null;
  readonly icon: PlaceIcon;
  readonly size: number;
}): ReactNode {
  const { hostClient, icon, size } = props;
  if (icon.kind === "app") {
    const app = { bundleId: icon.bundleId, displayName: icon.name, teamId: null };
    return hostClient === null || !icon.bundleId ? (
      <AppMark name={icon.name || "App"} size={size} />
    ) : (
      <MacAppIcon app={app} hostClient={hostClient} machineId={icon.machineId} size={size} />
    );
  }
  if (icon.kind === "site" && hostClient !== null && icon.tabId !== undefined && icon.ref !== null)
    return (
      <SiteIcon
        hostClient={hostClient}
        iconRef={icon.ref}
        size={size}
        tabId={icon.tabId}
        url={icon.url}
      />
    );
  return <Glyph icon={icon} size={size} />;
});

function SiteIcon(props: {
  readonly hostClient: HostClient;
  readonly iconRef: string;
  readonly size: number;
  readonly tabId: string;
  readonly url: string | null;
}): ReactNode {
  const favicon = useTabIcon(props.hostClient, props.tabId, props.iconRef, props.url);
  const [loaded, setLoaded] = useState<string | null>(null);
  const [failed, setFailed] = useState<string | null>(null);
  if (favicon === null || failed === favicon)
    return <Glyph icon={{ kind: "site", ref: null, url: null }} size={props.size} />;
  const ready = loaded === favicon;
  return (
    <View
      accessibilityElementsHidden
      importantForAccessibility="no-hide-descendants"
      style={[styles.glyph, { height: props.size, width: props.size }]}
    >
      {ready ? null : <Glyph icon={{ kind: "site", ref: null, url: null }} size={props.size} />}
      <FaviconImage
        favicon={favicon}
        onError={() => setFailed(favicon)}
        onLoad={() => setLoaded(favicon)}
        style={[
          styles.favicon,
          styles.faviconOverlay,
          { height: props.size, opacity: ready ? 1 : 0, width: props.size },
        ]}
      />
    </View>
  );
}

function Glyph(props: { readonly icon: PlaceIcon; readonly size: number }): ReactNode {
  const name =
    props.icon.kind === "phone"
      ? "smartphone"
      : props.icon.kind === "opensteer-app"
        ? opensteerAppGlyph
        : "globe";
  return (
    <View
      accessibilityElementsHidden
      importantForAccessibility="no-hide-descendants"
      style={[styles.glyph, { height: props.size, width: props.size }]}
    >
      <Symbol name={name} size={Math.round(props.size * 0.8)} tint={color.textSoft} />
    </View>
  );
}

const styles = StyleSheet.create({
  favicon: { borderRadius: 3 },
  faviconOverlay: { position: "absolute" },
  glyph: { alignItems: "center", justifyContent: "center" },
});
