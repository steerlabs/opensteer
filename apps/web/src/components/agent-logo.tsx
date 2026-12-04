import { agentLogo } from "@opensteer/client/host";
import { Icon } from "./icon.js";

/**
 * An agent's mark on Connect's tiles, in the theme's text colour. An agent with no mark of its
 * own shows a plus, the same as "Other".
 */
export function AgentLogo({ id, className }: { readonly id: string; readonly className?: string }) {
  const logo = agentLogo(id);
  if (!logo) return <Icon className={className} name="plus" />;
  return (
    <svg
      aria-hidden
      className={["agent-logo", className].filter(Boolean).join(" ")}
      fill="currentColor"
      focusable="false"
      viewBox={logo.viewBox}
    >
      {logo.paths.map((path) => (
        <path
          clipRule={path.evenOdd ? "evenodd" : undefined}
          d={path.d}
          fillRule={path.evenOdd ? "evenodd" : undefined}
          key={path.d}
          opacity={path.faint ? 0.4 : undefined}
        />
      ))}
    </svg>
  );
}
