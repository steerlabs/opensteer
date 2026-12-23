import { useEffect, useState } from "react";
import { Link } from "react-router";
import type { MachineSummary } from "@opensteer/protocol";
import {
  onThisComputerTitle,
  onThisMacRows,
  type OnThisMacInput,
} from "@opensteer/client/computers";
import { chatScreenHost, unwrapRpcResult } from "@opensteer/client/host";
import { useShell } from "../app-shell.js";
import { Icon } from "../icon.js";
import { usePopUps } from "../pop-up.js";
import { failureWords } from "../use-action.js";

/**
 * A computer's "On this Mac": its Chrome sign-ins, and on a Mac its saved passwords and cards and
 * the iMessage connection. Each is managed where it always is; this only shows where it stands.
 */
export function OnThisMacSection({
  here,
  machine,
}: {
  /** This window is Opensteer's desktop app on that Mac. */
  readonly here: boolean;
  readonly machine: MachineSummary;
}) {
  const { desktopBridge, hostClient } = useShell();
  const popUps = usePopUps();
  const [chrome, setChrome] = useState<OnThisMacInput["chrome"]>(null);
  const [imessage, setImessage] = useState<OnThisMacInput["imessage"]>(null);
  const title = onThisComputerTitle(machine);
  const mac = machine.device?.platform === "macos";

  useEffect(() => {
    if (!title) return;
    let cancelled = false;
    void hostClient.rpc["browser.sources.get"]({})
      .then((result) => {
        if (!cancelled) setChrome(unwrapRpcResult(result));
      })
      .catch(() => undefined);
    if (mac)
      void chatScreenHost(hostClient)
        .rpc["channels.get"]({})
        .then((result) => {
          if (cancelled) return;
          const dashboard = unwrapRpcResult(result);
          setImessage(dashboard.accounts.filter((account) => account.provider === "imessage"));
        })
        .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, [hostClient, mac, title]);

  const rows = onThisMacRows({ machine, here, chrome, imessage });
  if (!rows || rows.length === 0) return null;
  return (
    <section aria-labelledby="device-on-this-mac-title" className="settings-group">
      <h2 className="settings-group__title" id="device-on-this-mac-title">
        {title}
      </h2>
      <div className="card">
        {rows.map((row) => (
          <div className="card__row" key={row.id}>
            <span className="card__row-body">
              <span className="card__row-title">{row.title}</span>
              <span className="card__row-detail">{row.detail}</span>
            </span>
            {row.action?.kind === "open-passwords" && desktopBridge ? (
              <span className="card__row-actions">
                <button
                  className="btn btn--small"
                  onClick={() =>
                    void desktopBridge
                      .passwordsOpen()
                      .catch((reason: unknown) =>
                        popUps.failed(failureWords(reason) ?? "Passwords didn’t open. Try again."),
                      )
                  }
                  type="button"
                >
                  {row.action.label}
                </button>
              </span>
            ) : row.action?.kind === "go" ? (
              <span className="card__row-actions">
                <Link
                  aria-label={`${row.action.label} ${row.title}`}
                  className="btn btn--small"
                  to={row.action.to}
                >
                  {row.action.label}
                  <Icon name="chevron-right" />
                </Link>
              </span>
            ) : null}
          </div>
        ))}
      </div>
    </section>
  );
}
