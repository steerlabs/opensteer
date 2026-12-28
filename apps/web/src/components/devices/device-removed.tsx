import { DeploymentIdSchema } from "@opensteer/core";
import { useEffect, useState } from "react";
import type { OpensteerDesktopBridge } from "@opensteer/protocol/desktop";
import { act, failureWords } from "../use-action.js";
import { SetupFrame } from "../first-run/setup-frame.js";
import { desktopFirstScreenWords } from "../places/desktop-first-screen-words.js";
import { ErrorNotice } from "../onboarding-card.js";
import { resumeDeviceSignIn } from "./device-setup.js";

/** Whichever arrived first, session end or 4010; nothing signs back in by itself. */
export function DeviceRemovedScreen({
  bridge,
  deploymentId,
  name,
  onConnectAgain,
  unconfirmed,
  passwordsKept = false,
  detail,
  onChoose,
}: {
  readonly bridge: Pick<OpensteerDesktopBridge, "cancel" | "setUpDevice" | "select">;
  readonly deploymentId: string;
  readonly name: string;
  /** Connects again, signing in first where this window has no session. */
  readonly onConnectAgain: () => void | Promise<void>;
  /** The signed leave hasn't reached the Host yet. */
  readonly unconfirmed: boolean;
  /** `detail` says which passwords stay on this computer, and where to delete them. */
  readonly passwordsKept?: boolean;
  readonly detail?: string | undefined;
  readonly onChoose?: () => void;
}) {
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const run = (words: Parameters<typeof act>[1], operation: () => void | Promise<void>) => {
    setPending(true);
    setError(null);
    void act(null, words, async () => operation())
      .catch((reason: unknown) => setError(failureWords(reason)))
      .finally(() => setPending(false));
  };
  return (
    <SetupFrame
      description={
        unconfirmed
          ? (detail ?? `Signed out here. Removal from ${name} is unconfirmed.`)
          : ((passwordsKept ? detail : undefined) ??
            "Agents can no longer use it. Your files stay on this computer.")
      }
      footer={
        <>
          <button
            className="btn btn--ghost"
            disabled={pending}
            onClick={() =>
              onChoose ? onChoose() : run({ label: "do this", done: "done" }, () => bridge.cancel())
            }
            type="button"
          >
            Not now
          </button>
          <button
            className="btn btn--primary"
            disabled={pending}
            onClick={() =>
              run(
                { label: "connect again", done: "connected", happened: "this connected again" },
                async () => {
                  await resumeDeviceSignIn(bridge, deploymentId);
                  await onConnectAgain();
                },
              )
            }
            type="button"
          >
            Connect again
          </button>
        </>
      }
      stepKey="device-removed"
      title={`This computer was removed from ${name}`}
      titleId="device-removed-title"
    >
      <ErrorNotice message={error} />
    </SetupFrame>
  );
}

/** Confirming takes a few seconds after a switch or a restart: until then there is nothing to do. */
const confirmsWithinMs = 10_000;

export function DeviceSignInScreen({
  bridge,
  deploymentId,
  name,
  confirming = false,
  failed = false,
  detail,
  onChoose,
}: {
  readonly bridge: Pick<
    OpensteerDesktopBridge,
    "setUpDevice" | "select" | "retryDeviceConnection" | "leaveDeployment"
  >;
  readonly deploymentId: string;
  readonly name: string;
  readonly confirming?: boolean;
  /** Confirming didn't work, and `detail` says why: that is said at once. */
  readonly failed?: boolean;
  readonly detail?: string;
  /** Only while the account has another Opensteer to open instead. */
  readonly onChoose?: (() => void) | undefined;
}) {
  const id = DeploymentIdSchema.parse(deploymentId);
  const [pending, setPending] = useState(false);
  const [retrying, setRetrying] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [takesLong, setTakesLong] = useState(false);
  useEffect(() => {
    if (!confirming) return;
    const timer = setTimeout(() => setTakesLong(true), confirmsWithinMs);
    return () => {
      clearTimeout(timer);
      setTakesLong(false);
    };
  }, [confirming, deploymentId]);
  const retry = () => {
    setRetrying(true);
    setError(null);
    void act(
      null,
      { label: "connect again", done: "connected", happened: "this connected again" },
      () => bridge.retryDeviceConnection({ deploymentId: id }),
    )
      .catch((reason: unknown) => setError(failureWords(reason)))
      .finally(() => setRetrying(false));
  };
  const leave = () => {
    setPending(true);
    setError(null);
    void act(
      null,
      { label: "leave this Opensteer", done: "left", happened: "you left this Opensteer" },
      () => bridge.leaveDeployment({ deploymentId: id }),
    )
      .catch((reason: unknown) => setError(failureWords(reason)))
      .finally(() => setPending(false));
  };
  const signIn = () => {
    setPending(true);
    setError(null);
    void act(null, { label: "sign in", done: "signed in", happened: "you were signed in" }, () =>
      resumeDeviceSignIn(bridge, deploymentId),
    )
      .catch((reason: unknown) => setError(failureWords(reason)))
      .finally(() => setPending(false));
  };
  if (confirming && !failed && !takesLong && !error)
    return (
      <SetupFrame
        art={<span aria-hidden className="setup-spinner" />}
        stepKey="device-opening"
        title="Opening Opensteer…"
      />
    );
  return (
    <SetupFrame
      description={
        confirming
          ? `Waiting for ${name} to confirm this computer is still a device. Leaving deletes Opensteer’s browser profiles here, and any passwords, cards and iPhone passcodes saved in it.`
          : "Sign in again to keep using this computer with Opensteer."
      }
      footer={
        confirming ? (
          <>
            {onChoose ? (
              <button className="btn btn--ghost" onClick={onChoose} type="button">
                {desktopFirstScreenWords.chooserTitle}
              </button>
            ) : null}
            <button className="btn btn--ghost" disabled={pending} onClick={leave} type="button">
              Leave this Opensteer
            </button>
            <button
              className="btn btn--primary"
              disabled={pending || retrying}
              onClick={retry}
              type="button"
            >
              Try again
            </button>
          </>
        ) : (
          <>
            {onChoose ? (
              <button className="btn btn--ghost" onClick={onChoose} type="button">
                {desktopFirstScreenWords.chooserTitle}
              </button>
            ) : null}
            <button className="btn btn--primary" disabled={pending} onClick={signIn} type="button">
              {pending ? "Signing in…" : "Sign in"}
            </button>
          </>
        )
      }
      stepKey={confirming ? "device-confirming" : "device-sign-in"}
      title={confirming ? "Checking this computer’s connection" : "Sign in again"}
      titleId="device-sign-in-title"
    >
      <ErrorNotice message={error} />
      {confirming && detail ? <p role="status">{detail}</p> : null}
    </SetupFrame>
  );
}
