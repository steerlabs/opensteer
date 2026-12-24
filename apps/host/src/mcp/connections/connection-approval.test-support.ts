import type { AgentGrant } from "@opensteer/core";
import type { HostApiCommand } from "@opensteer/protocol";

type Approval = Extract<
  Extract<HostApiCommand, { type: "connection.authorize" }>["decision"],
  { kind: "approve" }
>;

/** The person's Allow. What they give the agent is always named: there is no default. */
export function allowWith(
  grant: AgentGrant,
  answer: Partial<Omit<Approval, "grant" | "kind">> = {},
): Approval {
  return { kind: "approve", label: "Agent", accessMode: "approval-required", grant, ...answer };
}
