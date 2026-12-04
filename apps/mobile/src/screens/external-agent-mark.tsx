import { agentLogo } from "@opensteer/client/host";
import type { ReactNode } from "react";
import { View } from "react-native";
import { AgentLogoMark, ProviderMark } from "../thread/settings/engine-mark.js";
import { color, radius } from "../theme.js";
import { AppText } from "../ui/primitives.js";
import { Symbol } from "../ui/symbol.js";

/**
 * An agent on the same quiet tile Settings rows use: the mark Connect draws for it
 * (`agentLogos`, the same shapes the web draws), else its provider's mark, its initial when it
 * has one and no provider, a key for one that signs in with an access token, and a plus for
 * "Other".
 */
export function ExternalAgentMark(props: {
  readonly providerId: string | null;
  /** A Connect tile's id, drawn with the shared mark where there is one. */
  readonly agentId?: string;
  readonly initial?: string;
  readonly token?: boolean;
  readonly size?: number;
}): ReactNode {
  const size = props.size ?? 30;
  const logo = props.agentId === undefined ? null : agentLogo(props.agentId);
  const glyph = Math.round(size * 0.53);
  return (
    <View
      accessibilityElementsHidden
      importantForAccessibility="no-hide-descendants"
      style={{
        alignItems: "center",
        backgroundColor: color.surfaceRaised,
        borderRadius: size > 30 ? radius.md : radius.xs,
        height: size,
        justifyContent: "center",
        width: size,
      }}
    >
      {props.token ? (
        <Symbol name="key" size={Math.round(size * 0.5)} tint={color.textSoft} />
      ) : logo ? (
        <AgentLogoMark logo={logo} size={glyph} tint={color.text} />
      ) : props.providerId === null && props.initial !== undefined ? (
        <AppText role="secondaryMedium" style={{ fontSize: Math.round(size * 0.47) }}>
          {props.initial}
        </AppText>
      ) : props.providerId === null ? (
        <Symbol name="plus" size={Math.round(size * 0.5)} tint={color.textSoft} />
      ) : (
        <ProviderMark providerId={props.providerId} size={glyph} tint={color.text} />
      )}
    </View>
  );
}
