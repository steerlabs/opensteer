import { agentLogo } from "@opensteer/client/host";
import type { ReactNode } from "react";
import { View } from "react-native";
import { AgentLogoMark, ProviderMark } from "../thread/settings/engine-mark.js";
import { color, radius } from "../theme.js";
import { AppText } from "../ui/primitives.js";
import { Symbol } from "../ui/symbol.js";

/**
 * An agent on the same quiet tile Settings rows use: the mark Connect draws for it
 * (`agentLogos`, the same shapes the web draws), else its provider's mark, else its initial, and
 * a plus for "Other". The tile is always who the agent is: how it signed in (an access token or a
 * sign-in) is a fact on its page, never its face.
 *
 * While it works, the tile wears the green ring a tab's agent marks wear (`AgentMarks`), set off
 * from it by the same sliver, so an agent at work reads the same in a tab and in a list.
 */
export function ExternalAgentMark(props: {
  readonly providerId: string | null;
  /** A Connect tile's id, drawn with the shared mark where there is one. */
  readonly agentId?: string;
  readonly initial?: string;
  readonly size?: number;
  /**
   * It works now: the green ring around the tile. Given at all (true or false), the mark keeps
   * the ring's room; left out, it is the tile alone.
   */
  readonly working?: boolean;
}): ReactNode {
  const size = props.size ?? 30;
  const logo = props.agentId === undefined ? null : agentLogo(props.agentId);
  const glyph = Math.round(size * 0.53);
  const corner = size > 30 ? radius.md : radius.xs;
  const hidden = {
    accessibilityElementsHidden: true,
    importantForAccessibility: "no-hide-descendants",
  } as const;
  const tile = (
    <View
      {...(props.working === undefined ? hidden : {})}
      style={{
        alignItems: "center",
        backgroundColor: color.surfaceRaised,
        borderRadius: corner,
        height: size,
        justifyContent: "center",
        width: size,
      }}
    >
      {logo ? (
        <AgentLogoMark logo={logo} size={glyph} tint={color.text} />
      ) : props.providerId === null && props.initial !== undefined ? (
        // The tile keeps its size, so its letter does too: grown with the text, it was cut to a sliver.
        <AppText
          maxFontSizeMultiplier={1}
          role="secondaryMedium"
          style={{ fontSize: Math.round(size * (props.initial.length > 1 ? 0.39 : 0.47)) }}
        >
          {props.initial}
        </AppText>
      ) : props.providerId === null ? (
        <Symbol name="plus" size={Math.round(size * 0.5)} tint={color.textSoft} />
      ) : (
        <ProviderMark providerId={props.providerId} size={glyph} tint={color.text} />
      )}
    </View>
  );
  // A mark that can work keeps its ring laid out, transparent at rest, so one that starts or
  // stops working keeps its place and its neighbours' alignment. One that never works has none.
  if (props.working === undefined) return tile;
  return (
    <View
      {...hidden}
      style={{
        borderColor: props.working === true ? color.green : "transparent",
        borderRadius: corner + ringInset,
        borderWidth: ringWidth,
        // Its own size, so a native list that measures it never draws less of it.
        height: size + externalAgentMarkRing,
        padding: 1,
        width: size + externalAgentMarkRing,
      }}
      testID={props.working === true ? "agent-mark-working" : undefined}
    >
      {tile}
    </View>
  );
}

/** The ring's stroke and the sliver inside it, as `AgentMarks` draws them. */
const ringWidth = 1.5;
const ringInset = ringWidth + 1;
/** How much wider than its tile a mark stands, ring included: for columns that align to it. */
export const externalAgentMarkRing = 2 * ringInset;
