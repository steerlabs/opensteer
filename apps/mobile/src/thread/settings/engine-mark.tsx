import { harnessCatalogEntry, type HarnessAccentColor } from "@opensteer/core";
import type { AgentLogo } from "@opensteer/client/host";
import type { ReactNode } from "react";
import { View } from "react-native";
import Svg, { Path } from "react-native-svg";
import { color, radius } from "../../theme.js";
import { Symbol } from "../../ui/symbol.js";
import { accentColorValue, brandMark } from "./provider-brand.js";

export function EngineMark(props: {
  readonly driverKind: string;
  readonly size?: number;
  readonly tint?: string;
}): ReactNode {
  return (
    <ProviderMark
      providerId={harnessCatalogEntry(props.driverKind)?.brandProviderId ?? null}
      {...(props.size === undefined ? {} : { size: props.size })}
      {...(props.tint === undefined ? {} : { tint: props.tint })}
    />
  );
}

/** A provider's mark by brand id, or the generic sparkle for one without artwork. */
export function ProviderMark(props: {
  readonly providerId: string | null;
  readonly size?: number;
  readonly tint?: string;
}): ReactNode {
  const tint = props.tint ?? color.textSoft;
  const size = props.size ?? 14;
  const logo = props.providerId === null ? null : brandMark(props.providerId);
  return logo === null ? (
    <Symbol name="sparkles" size={size - 2} tint={tint} />
  ) : (
    <AgentLogoMark logo={logo} size={size} tint={tint} />
  );
}

/** The dot that tells one account of an AI from another. Nothing for an account without one. */
export function AccentDot(props: {
  readonly accent: HarnessAccentColor | null | undefined;
  readonly size?: number;
}): ReactNode {
  const value = accentColorValue(props.accent);
  const size = props.size ?? 8;
  return value === null ? null : (
    <View
      accessible={false}
      style={{ backgroundColor: value, borderRadius: radius.full, height: size, width: size }}
    />
  );
}

/** A pinned model's star: filled when it is one. No symbol set here draws both on both platforms. */
export function StarMark(props: {
  readonly filled: boolean;
  readonly size?: number;
  readonly tint: string;
}): ReactNode {
  const size = props.size ?? 17;
  return (
    <Svg accessible={false} height={size} viewBox="0 0 24 24" width={size}>
      <Path
        d="m12 3.2 2.72 5.5 6.08.89-4.4 4.28 1.04 6.05L12 17.06l-5.44 2.86 1.04-6.05-4.4-4.28 6.08-.89Z"
        fill={props.filled ? props.tint : "none"}
        stroke={props.tint}
        strokeLinejoin="round"
        strokeWidth={1.7}
      />
    </Svg>
  );
}

/** A Connect tile's mark (`agentLogos`), drawn in one colour: the same shapes the web draws. */
export function AgentLogoMark(props: {
  readonly logo: AgentLogo;
  readonly size: number;
  readonly tint: string;
}): ReactNode {
  return (
    <Svg accessible={false} height={props.size} viewBox={props.logo.viewBox} width={props.size}>
      {props.logo.paths.map((path) => (
        <Path
          {...(path.evenOdd ? { clipRule: "evenodd" as const, fillRule: "evenodd" as const } : {})}
          d={path.d}
          fill={props.tint}
          key={path.d}
          opacity={path.faint ? 0.4 : 1}
        />
      ))}
    </Svg>
  );
}
