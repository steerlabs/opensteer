import { useCallback, useRef, useState, type ReactNode } from "react";
import type { MachineSummary } from "@opensteer/protocol";
import {
  deviceCapabilitiesView,
  deviceWords,
  revokeDeviceCapability,
  withDeviceSwitch,
  type DeviceAllowedRow,
  type DeviceSwitchName,
} from "@opensteer/client/computers";
import type { HostClient } from "@opensteer/client/host";
import { act, failureWords } from "../use-action.js";
import { waitingForMacos } from "./device-access.js";

const accessConflictNotice = "This changed on another device. The page shows what’s set now.";

type PendingChange =
  | { readonly kind: "switch"; readonly name: DeviceSwitchName; readonly on: boolean }
  | { readonly kind: "revoke"; readonly id: string };

type Notice = { readonly conflict: boolean; readonly text: string };

/** A stale revision means another device changed it first: nothing is written; the page reloads. */
export function useAccessSwitch(
  hostClient: Pick<
    HostClient,
    "connection" | "dispatch" | "getSnapshot" | "refresh" | "updateMachineAccess"
  >,
  machine: MachineSummary,
) {
  const [pending, setPending] = useState<PendingChange | null>(null);
  const [notice, setNotice] = useState<Notice | null>(null);
  const busy = useRef(false);
  const set = useCallback(
    async (name: DeviceSwitchName, on: boolean): Promise<boolean> => {
      const access = machine.access;
      if (!access || busy.current) return false;
      busy.current = true;
      setPending({ kind: "switch", name, on });
      setNotice(null);
      try {
        const result = await act(
          hostClient,
          { label: "change device access", done: "changed" },
          () =>
            hostClient.updateMachineAccess({
              expectedRevision: access.revision,
              policy: withDeviceSwitch(access.policy, name, on),
              deviceId: machine.id,
            }),
        );
        if (result.outcome === "conflict") {
          await hostClient.refresh({ resources: ["machine"] });
          setNotice({ conflict: true, text: accessConflictNotice });
          return false;
        }
        return true;
      } catch (reason) {
        setNotice({
          conflict: false,
          text: failureWords(reason) ?? "That didn’t work. Try again.",
        });
        return false;
      } finally {
        busy.current = false;
        setPending(null);
      }
    },
    [hostClient, machine.access, machine.id],
  );
  const revoke = useCallback(
    async (row: DeviceAllowedRow): Promise<boolean> => {
      if (!row.revoke || busy.current) return false;
      const revoking = row.revoke;
      busy.current = true;
      setPending({ kind: "revoke", id: row.id });
      setNotice(null);
      try {
        await act(hostClient, { label: `revoke ${row.name}`, done: "revoked" }, () =>
          revokeDeviceCapability(hostClient, machine.id, revoking),
        );
        await hostClient.refresh({ resources: ["machine"] });
        return true;
      } catch (reason) {
        setNotice({
          conflict: false,
          text: failureWords(reason) ?? "That didn’t work. Try again.",
        });
        return false;
      } finally {
        busy.current = false;
        setPending(null);
      }
    },
    [hostClient, machine.id],
  );
  return { notice, pending, revoke, set };
}

/**
 * A device's page section for agents: the one switch, what the person allowed (each with
 * Revoke), and what agents still ask for first.
 */
export function DeviceCapabilitiesSection({
  editors,
  machine,
  notice,
  onRevoke,
  onSetUse,
  pending,
  remedy,
  setUp = {},
}: {
  /** What sets up a capability the device still needs set up, beside its row. */
  readonly setUp?: Readonly<Record<string, ReactNode>>;
  /** What manages an allowed capability further, under its row. */
  readonly editors: Readonly<Record<string, ReactNode>>;
  readonly machine: MachineSummary;
  readonly notice: Notice | null;
  readonly onRevoke: (row: DeviceAllowedRow) => void;
  readonly onSetUse: (on: boolean) => void;
  readonly pending: PendingChange | null;
  /** What fixes a missing macOS grant, where this window can. */
  readonly remedy: Readonly<Record<string, ReactNode>>;
}) {
  const view = deviceCapabilitiesView(machine);
  if (!view.use && view.allowed.length === 0 && !view.notYet && view.setUp.length === 0)
    return null;
  const changingUse = pending?.kind === "switch" && pending.name === "use";
  const useOn = view.use ? (changingUse ? pending.on : view.use.on) : true;
  return (
    <section aria-labelledby="device-uses-title" className="settings-group device-uses">
      <h2 className="settings-group__title" id="device-uses-title">
        Agents
      </h2>
      {view.use ? (
        <div className="card device-uses__card">
          <div className="card__row device-uses__row">
            <span className="card__row-body">
              <span className="card__row-title" id="device-use-use">
                {view.use.label}
              </span>
              <span className="card__row-detail" id="device-use-use-detail">
                {changingUse ? "Saving…" : view.summary}
              </span>
            </span>
            <span className="card__row-actions">
              <input
                aria-describedby="device-use-use-detail"
                aria-labelledby="device-use-use"
                checked={useOn}
                className="switch"
                disabled={pending !== null || !machine.access}
                onChange={(event) => onSetUse(event.currentTarget.checked)}
                role="switch"
                type="checkbox"
              />
            </span>
          </div>
        </div>
      ) : null}
      {view.allowed.length > 0 ? (
        <>
          <h3 className="settings-group__title device-uses__subtitle" id="device-allowed-title">
            Allowed
          </h3>
          <div
            aria-labelledby="device-allowed-title"
            className="card device-uses__card"
            role="list"
          >
            {view.allowed.map((row) => {
              const waiting = useOn && waitingForMacos(machine, row.id);
              const revoking = pending?.kind === "revoke" && pending.id === row.id;
              return (
                <div className="device-uses__item" key={row.id} role="listitem">
                  <div className="card__row device-uses__row">
                    <span className="card__row-body">
                      <span className="card__row-title" id={`device-use-${row.id}`}>
                        {row.name}
                      </span>
                      {revoking || waiting || row.detail ? (
                        <span
                          className={`card__row-detail${waiting ? " device-uses__waiting" : ""}`}
                        >
                          {revoking ? "Revoking…" : waiting ? "Needs macOS permission" : row.detail}
                        </span>
                      ) : null}
                    </span>
                    {row.revoke ? (
                      <span className="card__row-actions">
                        <button
                          aria-label={`Revoke ${row.name}`}
                          className="btn btn--small"
                          disabled={pending !== null}
                          onClick={() => onRevoke(row)}
                          type="button"
                        >
                          Revoke
                        </button>
                      </span>
                    ) : null}
                  </div>
                  {waiting && remedy[row.id] ? (
                    <div className="device-uses__remedy">{remedy[row.id]}</div>
                  ) : null}
                  {editors[row.id] ? (
                    <div className="device-uses__editor">{editors[row.id]}</div>
                  ) : null}
                </div>
              );
            })}
          </div>
        </>
      ) : null}
      {view.setUp.length > 0 ? (
        <div className="card device-uses__card" role="list">
          {view.setUp.map((row) => (
            <div className="device-uses__item" key={row.id} role="listitem">
              <div className="card__row device-uses__row">
                <span className="card__row-body">
                  <span className="card__row-title">{row.name}</span>
                  <span className="card__row-detail">{row.detail}</span>
                </span>
                {setUp[row.id] ? (
                  <span className="card__row-actions">{setUp[row.id]}</span>
                ) : null}
              </div>
            </div>
          ))}
        </div>
      ) : null}
      {view.notYet ? (
        <p className="settings-group__caption device-uses__not-yet">{view.notYet}</p>
      ) : null}
      {view.protectedLine ? <p className="settings-group__caption">{view.protectedLine}</p> : null}
      <p className="settings-group__caption">{deviceWords("devices.switch.footer")}</p>
      {notice ? <DeviceAccessNotice notice={notice} /> : null}
    </section>
  );
}

export function DeviceAccessNotice({ notice }: { readonly notice: Notice }) {
  return (
    <p
      className={notice.conflict ? "notice device-uses__notice" : "notice notice--error"}
      role={notice.conflict ? "status" : "alert"}
    >
      {notice.text}
    </p>
  );
}
