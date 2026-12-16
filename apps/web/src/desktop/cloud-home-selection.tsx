import {
  createContext,
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { useNavigate } from "react-router";
import { isLoopbackHostname } from "@opensteer/core";
import type { DeploymentAccessSnapshot, OpensteerDesktopBridge } from "@opensteer/protocol/desktop";

export type CloudHomeDestination =
  "/settings/devices" | "/settings/external-agents" | "/settings/ai";

// A move keeps the Home's ID and Connect address. A loopback canonical
// origin still names the old Mac, even if the Account already says Ready.
export function listedCloudHome(snapshot: DeploymentAccessSnapshot | null, id: string | null) {
  const row = snapshot?.deployments.find((deployment) => deployment.id === id);
  const canonical = row?.canonicalOrigin ? new URL(row.canonicalOrigin) : null;
  return canonical?.protocol === "http:" && isLoopbackHostname(canonical.hostname) ? null : row;
}

/** Desktop main closes the old Host and publishes the selection before select()
 * returns. The window, which survives both apps, owns the one pending request. */
export function useCloudHomeSelection(
  bridge: OpensteerDesktopBridge | null,
  snapshot: DeploymentAccessSnapshot | null,
  readyId: string | null,
) {
  const owner = snapshot?.account.status === "signed-in" ? snapshot.account : null;
  const home = owner && listedCloudHome(snapshot, readyId);
  const selected = snapshot?.selectedDeploymentId ?? null;
  const id = home?.id;
  const scope = useMemo(
    () => (id ? { id } : null),
    [bridge, owner?.issuer, owner?.subject, id, home?.canonicalOrigin, home?.authorityKey],
  );
  type Request = {
    scope: NonNullable<typeof scope>;
    from: string | null;
    arrived: boolean;
    path: CloudHomeDestination | null;
  };
  const current = useRef<Request | null>(null);
  const [result, setResult] = useState<"idle" | "opening" | "opened" | "failed">("idle");
  useLayoutEffect(() => {
    const request = current.current;
    // The old app can go away before the new one opens. After reaching the
    // target, leaving it (including back to the picker) cancels the request.
    if (request && request.scope === scope) {
      if (selected === scope.id) {
        request.arrived = true;
        return;
      }
      if (!request.arrived && (selected === null || selected === request.from)) return;
    }
    current.current = null;
    setResult("idle");
  }, [scope, selected]);

  async function open(path: CloudHomeDestination | null) {
    if (!bridge || !scope || current.current) return;
    const request = { scope, from: selected, arrived: false, path };
    current.current = request;
    setResult("opening");
    try {
      await bridge.select({ deploymentId: scope.id });
      if (current.current !== request) return;
      if (!path) current.current = null;
      setResult(path ? "opened" : "idle");
    } catch {
      if (current.current !== request) return;
      current.current = null;
      setResult("failed");
    }
  }

  function takeDestination(deploymentId: string | undefined) {
    const request = current.current;
    if (
      !request ||
      request.scope !== scope ||
      result !== "opened" ||
      selected !== scope.id ||
      deploymentId !== scope.id ||
      home?.status !== "connected"
    )
      return null;
    current.current = null;
    setResult("idle");
    return request.path;
  }

  return {
    id,
    open,
    takeDestination,
    pending: result === "opening" || result === "opened",
    error:
      result === "failed"
        ? "Couldn’t open your Cloud Computer. Check your connection and sign-in, then try again."
        : null,
  };
}

const Selection = createContext<ReturnType<typeof useCloudHomeSelection> | null>(null);
export const CloudHomeSelectionProvider = Selection.Provider;
export const useCloudHome = () => useContext(Selection);

/** Only the router mounted on the requested Home may consume its destination. */
export function useCloudHomeDestination(deploymentId: string | undefined) {
  const selection = useCloudHome();
  const navigate = useNavigate();
  useEffect(() => {
    const path = selection?.takeDestination(deploymentId);
    if (path) void navigate(path);
  }, [deploymentId, navigate, selection]);
}
