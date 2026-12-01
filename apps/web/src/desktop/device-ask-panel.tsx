import { useEffect, useState } from "react";
import { devicePermissionLabel, type DeviceNeed, type DevicePermissionKey } from "@opensteer/core";
import type { DesktopDeviceAsk, OpensteerDesktopBridge } from "@opensteer/protocol/desktop";
import { Icon } from "../components/icon.js";

export type DeviceAskPanelBridge = Pick<
  OpensteerDesktopBridge,
  | "deviceAsksGet"
  | "onDeviceAsksChanged"
  | "deviceAskOpenSettings"
  | "deviceAskDismiss"
  | "relaunchApp"
>;

function needHeadline(need: DeviceNeed): string {
  switch (need.kind) {
    case "os-permission":
      return `Allow ${devicePermissionLabel(need.permission)}`;
    case "app-approval":
      return `Allow ${need.appName}`;
    case "switch":
      return `Turn on ${need.capability}`;
    case "awake":
      return `Keep ${need.deviceName} awake`;
    case "update":
      return `Update Opensteer on ${need.deviceName}`;
  }
}

/**
 * Floating macOS guide panel rendered at `app://opensteer/device-ask` whenever a
 * connected Home pushes a `host.device.ask` frame to this Mac.
 */
export function DeviceAskPanel({
  appName,
  bridge,
}: {
  readonly appName: string;
  readonly bridge: DeviceAskPanelBridge;
}) {
  const [asks, setAsks] = useState<readonly DesktopDeviceAsk[]>([]);
  const [busyKey, setBusyKey] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    document.documentElement.dataset.panel = "full-access";
    return () => {
      delete document.documentElement.dataset.panel;
    };
  }, []);

  useEffect(() => {
    let active = true;
    void bridge
      .deviceAsksGet?.()
      .then((result) => {
        if (active) setAsks(result.asks);
      })
      .catch(() => undefined);
    const unsubscribe = bridge.onDeviceAsksChanged?.((result) => {
      if (active) setAsks(result.asks);
    });
    return () => {
      active = false;
      unsubscribe?.();
    };
  }, [bridge]);

  const current = asks[0] ?? null;

  async function openSettings(permission: DevicePermissionKey) {
    if (busyKey) return;
    setBusyKey(`settings:${permission}`);
    setError(null);
    try {
      const result = await bridge.deviceAskOpenSettings?.({ permission });
      if (result && !result.opened) {
        setError(
          `Open System Settings → Privacy & Security → ${devicePermissionLabel(permission)}.`,
        );
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not open System Settings.");
    } finally {
      setBusyKey(null);
    }
  }

  async function relaunch() {
    if (busyKey) return;
    setBusyKey("relaunch");
    setError(null);
    try {
      await bridge.relaunchApp?.();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not restart Opensteer.");
      setBusyKey(null);
    }
  }

  if (!current) {
    return (
      <div className="full-access-panel">
        <div className="full-access-panel__main">
          <img
            alt=""
            className="full-access-panel__icon"
            decoding="async"
            draggable={false}
            src="/opensteer.png"
          />
          <div className="full-access-panel__body">
            <p className="full-access-panel__headline">
              <Icon name="check" />
              All set on this Mac.
            </p>
          </div>
        </div>
      </div>
    );
  }

  return (
    <div className="full-access-panel">
      <div className="full-access-panel__main">
        <img
          alt=""
          className="full-access-panel__icon"
          decoding="async"
          draggable={false}
          src="/opensteer.png"
        />
        <div className="full-access-panel__body">
          <p className="full-access-panel__headline">{current.title}</p>
          <p className="full-access-panel__sub">
            {current.detail?.trim() ||
              `${current.homeName} is waiting for this permission on this Mac. Opensteer continues automatically once granted.`}
          </p>
          <ul className="unified-ask__checklist" role="list">
            {current.needs.map((need, index) => (
              <li className="unified-ask__row" key={`${need.kind}:${index}`}>
                <span aria-hidden className="unified-ask__status">
                  <Icon name="lock" />
                </span>
                <span className="unified-ask__label">{needHeadline(need)}</span>
                {need.kind === "os-permission" ? (
                  need.state === "needs_restart" ? (
                    <button
                      className="btn btn--primary btn--small"
                      disabled={busyKey !== null}
                      onClick={() => void relaunch()}
                      type="button"
                    >
                      {busyKey === "relaunch" ? "Restarting…" : `Restart ${appName}`}
                    </button>
                  ) : (
                    <button
                      className="btn btn--primary btn--small"
                      disabled={busyKey !== null}
                      onClick={() => void openSettings(need.permission)}
                      type="button"
                    >
                      {busyKey === `settings:${need.permission}`
                        ? "Opening…"
                        : "Open System Settings"}
                    </button>
                  )
                ) : null}
              </li>
            ))}
          </ul>
          {error ? <p className="full-access-panel__sub">{error}</p> : null}
        </div>
      </div>
      <div className="full-access-panel__actions">
        <button
          className="btn btn--ghost btn--small full-access-panel__dismiss"
          onClick={() =>
            void bridge.deviceAskDismiss?.({ requestId: current.requestId }).catch(() => undefined)
          }
          type="button"
        >
          Not now
        </button>
      </div>
    </div>
  );
}
