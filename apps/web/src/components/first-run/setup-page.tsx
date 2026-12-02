import { useEffect } from "react";
import { useNavigate } from "react-router";
import { useShell } from "../app-shell.js";
import { SetupAiStep } from "./setup-ai-step.js";
import { forgetSetup, rememberSetupStep } from "./setup-memory.js";
import { usePersonalRemoteAccess } from "@opensteer/client/react";
import { useWebRemoteAccess } from "../../account/remote-access-port.js";
import { forgetRemoteAccessOnStart, useRemoteAccessOnStart } from "./remote-access-on-start.js";

/**
 * First-run setup: confirm or connect an AI engine, then go straight into Home.
 * OS permissions and adding devices happen on demand or in Settings → Set up Opensteer.
 */
export function SetupPage() {
  const { deploymentAccess, desktopBridge, desktopDeployment, hostClient, snapshot } = useShell();
  const navigate = useNavigate();
  const onThisComputer =
    desktopBridge !== null &&
    desktopDeployment?.kind === "personal" &&
    desktopDeployment.onThisComputer;
  const deploymentId = onThisComputer ? snapshot.deploymentId : null;
  const remote = usePersonalRemoteAccess(onThisComputer ? hostClient : null);
  const connect = useWebRemoteAccess(remote);
  useRemoteAccessOnStart(deploymentId, deploymentAccess?.account ?? null, connect);

  useEffect(() => {
    if (deploymentId) rememberSetupStep(deploymentId, "ai");
  }, [deploymentId]);

  const finish = () => {
    forgetRemoteAccessOnStart();
    if (deploymentId) forgetSetup(deploymentId);
    void navigate("/", { replace: true });
  };

  return <SetupAiStep onNext={finish} progress={{ count: 1, index: 0 }} />;
}
