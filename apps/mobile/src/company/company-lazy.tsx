import type { HostClient, HostSnapshot } from "@opensteer/client/host";
import { useCompanyGated, useHostSelector } from "@opensteer/client/react";
import { lazy, Suspense, type ComponentType, type ReactNode } from "react";
import { useSelectedHostClient } from "../ui/mobile-client-context.js";

/* Whoever has no company loads this and nothing of the company's screens. */

const CompanyGate = lazy(async () => ({
  default: (await import("./company-gate.js")).CompanyGate,
}));

/**
 * The company's screen over the whole app while the open Home waits for its company, also when
 * that closed a connection in the middle of something.
 */
export function CompanyGateOverlay(): ReactNode {
  const hostClient = useSelectedHostClient();
  const gated = useCompanyGated(hostClient?.connection ?? null);
  return hostClient !== null && gated ? (
    <Suspense fallback={null}>
      <CompanyGate hostClient={hostClient} />
    </Suspense>
  ) : null;
}

const hasCompany = ({ company }: HostSnapshot) => company != null;

function withCompany<Props extends { readonly hostClient: HostClient }>(
  load: () => Promise<ComponentType<Props>>,
): (props: Props) => ReactNode {
  const Notice = lazy(async () => ({ default: await load() }));
  return function CompanyNotice(props) {
    return useHostSelector(props.hostClient, hasCompany) ? (
      <Suspense fallback={null}>
        <Notice {...props} />
      </Suspense>
    ) : null;
  };
}
export const CompanyEndedNotice = withCompany(
  async () => (await import("./company-notices.js")).CompanyEndedNotice,
);
export const CompanyHeldNotice = withCompany(
  async () => (await import("./company-notices.js")).CompanyHeldNotice,
);
