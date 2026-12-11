import { harnessCatalogEntry } from "@opensteer/core";
import { agentLogos, type AgentLogo } from "@opensteer/client/host";
import type { ReactNode } from "react";
import { Text } from "react-native";
import Svg, { Path } from "react-native-svg";
import { color } from "../../theme.js";
import { Symbol } from "../../ui/symbol.js";

// Simple Icons (CC0); Cursor's published mark: https://cursor.com/brand.
const paths: Readonly<Record<string, string>> = {
  openai:
    "M22.2819 9.8211a5.9847 5.9847 0 0 0-.5157-4.9108 6.0462 6.0462 0 0 0-6.5098-2.9A6.0651 6.0651 0 0 0 4.9807 4.1818a5.9847 5.9847 0 0 0-3.9977 2.9 6.0462 6.0462 0 0 0 .7427 7.0966 5.98 5.98 0 0 0 .511 4.9107 6.051 6.051 0 0 0 6.5146 2.9001A5.9847 5.9847 0 0 0 13.2599 24a6.0557 6.0557 0 0 0 5.7718-4.2058 5.9894 5.9894 0 0 0 3.9977-2.9001 6.0557 6.0557 0 0 0-.7475-7.0729zm-9.022 12.6081a4.4755 4.4755 0 0 1-2.8764-1.0408l.1419-.0804 4.7783-2.7582a.7948.7948 0 0 0 .3927-.6813v-6.7369l2.02 1.1686a.071.071 0 0 1 .038.052v5.5826a4.504 4.504 0 0 1-4.4945 4.4944zm-9.6607-4.1254a4.4708 4.4708 0 0 1-.5346-3.0137l.142.0852 4.783 2.7582a.7712.7712 0 0 0 .7806 0l5.8428-3.3685v2.3324a.0804.0804 0 0 1-.0332.0615L9.74 19.9502a4.4992 4.4992 0 0 1-6.1408-1.6464zM2.3408 7.8956a4.485 4.485 0 0 1 2.3655-1.9728V11.6a.7664.7664 0 0 0 .3879.6765l5.8144 3.3543-2.0201 1.1685a.0757.0757 0 0 1-.071 0l-4.8303-2.7865A4.504 4.504 0 0 1 2.3408 7.872zm16.5963 3.8558L13.1038 8.364 15.1192 7.2a.0757.0757 0 0 1 .071 0l4.8303 2.7913a4.4944 4.4944 0 0 1-.6765 8.1042v-5.6772a.79.79 0 0 0-.407-.667zm2.0107-3.0231l-.142-.0852-4.7735-2.7818a.7759.7759 0 0 0-.7854 0L9.409 9.2297V6.8974a.0662.0662 0 0 1 .0284-.0615l4.8303-2.7866a4.4992 4.4992 0 0 1 6.6802 4.66zM8.3065 12.863l-2.02-1.1638a.0804.0804 0 0 1-.038-.0567V6.0742a4.4992 4.4992 0 0 1 7.3757-3.4537l-.142.0805L8.704 5.459a.7948.7948 0 0 0-.3927.6813zm1.0976-2.3654l2.602-1.4998 2.6069 1.4998v2.9994l-2.5974 1.4997-2.6067-1.4997Z",
  cursor:
    "M11.503.131 1.891 5.678a.84.84 0 0 0-.42.726v11.188c0 .3.162.575.42.724l9.609 5.55a1 1 0 0 0 .998 0l9.61-5.55a.84.84 0 0 0 .42-.724V6.404a.84.84 0 0 0-.42-.726L12.497.131a1.01 1.01 0 0 0-.996 0M2.657 6.338h18.55c.263 0 .43.287.297.515L12.23 22.918c-.062.107-.229.064-.229-.06V12.335a.59.59 0 0 0-.295-.51l-9.11-5.257c-.109-.063-.064-.23.061-.23",
  google:
    "M12.48 10.92v3.28h7.84c-.24 1.84-.853 3.187-1.787 4.133-1.147 1.147-2.933 2.4-6.053 2.4-4.827 0-8.6-3.893-8.6-8.72s3.773-8.72 8.6-8.72c2.6 0 4.507 1.027 5.907 2.347l2.307-2.307C18.747 1.44 16.133 0 12.48 0 5.867 0 .307 5.387.307 12s5.56 12 12.173 12c3.573 0 6.267-1.173 8.373-3.36 2.16-2.16 2.84-5.213 2.84-7.667 0-.76-.053-1.467-.173-2.053H12.48z",
  meta: "M6.915 4.03c-1.968 0-3.683 1.28-4.871 3.113C.704 9.208 0 11.883 0 14.449c0 .706.07 1.369.21 1.973a6.624 6.624 0 0 0 .265.86 5.297 5.297 0 0 0 .371.761c.696 1.159 1.818 1.927 3.593 1.927 1.497 0 2.633-.671 3.965-2.444.76-1.012 1.144-1.626 2.663-4.32l.756-1.339.186-.325c.061.1.121.196.183.3l2.152 3.595c.724 1.21 1.665 2.556 2.47 3.314 1.046.987 1.992 1.22 3.06 1.22 1.075 0 1.876-.355 2.455-.843a3.743 3.743 0 0 0 .81-.973c.542-.939.861-2.127.861-3.745 0-2.72-.681-5.357-2.084-7.45-1.282-1.912-2.957-2.93-4.716-2.93-1.047 0-2.088.467-3.053 1.308-.652.57-1.257 1.29-1.82 2.05-.69-.875-1.335-1.547-1.958-2.056-1.182-.966-2.315-1.303-3.454-1.303zm10.16 2.053c1.147 0 2.188.758 2.992 1.999 1.132 1.748 1.647 4.195 1.647 6.4 0 1.548-.368 2.9-1.839 2.9-.58 0-1.027-.23-1.664-1.004-.496-.601-1.343-1.878-2.832-4.358l-.617-1.028a44.908 44.908 0 0 0-1.255-1.98c.07-.109.141-.224.211-.327 1.12-1.667 2.118-2.602 3.358-2.602zm-10.201.553c1.265 0 2.058.791 2.675 1.446.307.327.737.871 1.234 1.579l-1.02 1.566c-.757 1.163-1.882 3.017-2.837 4.338-1.191 1.649-1.81 1.817-2.486 1.817-.524 0-1.038-.237-1.383-.794-.263-.426-.464-1.13-.464-2.046 0-2.221.63-4.535 1.66-6.088.454-.687.964-1.226 1.533-1.533a2.264 2.264 0 0 1 1.088-.285z",
  opencode: "M22 24H2V0h20zM17 4.8H7v14.4h10z",
  xai: "m9.269 15.284 7.979-5.923c.391-.29.95-.177 1.136.274.982 2.379.543 5.237-1.408 7.2-1.952 1.963-4.668 2.393-7.15 1.413L7.115 19.51c3.889 2.673 8.612 2.012 11.563-.958 2.34-2.354 3.065-5.563 2.387-8.456l.006.006c-.983-4.251.242-5.95 2.751-9.424L24 .429l-3.301 3.32v-.011L9.267 15.286 M7.622 16.724c-2.791-2.682-2.31-6.832.072-9.225 1.761-1.771 4.647-2.494 7.166-1.431l2.705-1.257c-.487-.354-1.112-.735-1.829-1.003-3.239-1.34-7.118-.673-9.752 1.973-2.533 2.548-3.33 6.465-1.962 9.808 1.022 2.498-.653 4.265-2.341 6.049C1.083 22.27.483 22.902 0 23.572l7.62-6.846",
};

export function EngineMark(props: {
  readonly driverKind: string;
  readonly tint?: string;
}): ReactNode {
  const tint = props.tint ?? color.textSoft;
  const provider = harnessCatalogEntry(props.driverKind)?.brandProviderId;
  if (provider === "pi")
    return (
      <Text accessible={false} style={{ color: tint, fontSize: 14 }}>
        π
      </Text>
    );
  return <ProviderMark providerId={provider ?? null} tint={tint} />;
}

/** A provider's mark by brand id, or the generic sparkle for one without artwork. */
export function ProviderMark(props: {
  readonly providerId: string | null;
  readonly size?: number;
  readonly tint?: string;
}): ReactNode {
  const tint = props.tint ?? color.textSoft;
  const size = props.size ?? 14;
  const logo = props.providerId === null ? undefined : providerLogo(props.providerId);
  return logo === undefined ? (
    <Symbol name="sparkles" size={size - 2} tint={tint} />
  ) : (
    <AgentLogoMark logo={logo} size={size} tint={tint} />
  );
}

/** Anthropic's models wear Claude's mark, the same shape the Connect tiles draw. */
function providerLogo(providerId: string): AgentLogo | undefined {
  if (providerId === "anthropic") return agentLogos.claude;
  const path = paths[providerId];
  return path === undefined ? undefined : { viewBox: "0 0 24 24", paths: [{ d: path }] };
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
