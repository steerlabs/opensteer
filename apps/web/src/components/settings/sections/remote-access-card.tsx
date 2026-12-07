import { useState, type ReactNode } from "react";

/**
 * "Remote access": one status, one sentence, one action, as the card drew it. Nothing reads
 * remote-access state into it any more: desktop main keeps it on while signed in.
 */
export interface RemoteAccessCardModel {
  readonly tone: "off" | "ok" | "busy" | "error";
  readonly title: string;
  readonly sentence: string | null;
  readonly address: string | null;
  readonly steps: readonly RemoteAccessStep[] | null;
  readonly primary: RemoteAccessAction | null;
  readonly secondary: readonly RemoteAccessAction[];
  readonly pairing: { readonly code: string; readonly expiresAt: string } | null;
  readonly advanced: RemoteAccessAdvanced | null;
}

export interface RemoteAccessStep {
  readonly label: string;
  readonly state: "done" | "now" | "failed" | "todo";
}

export interface RemoteAccessAction {
  readonly label: string;
  readonly run: () => void;
  readonly disabled?: boolean;
  readonly detail?: string | null;
  readonly destructive?: boolean;
}

/** What the shared view keeps under Advanced. */
export interface RemoteAccessAdvanced {
  readonly actions: readonly RemoteAccessAction[];
  /** Typing a private network address; null when the view doesn't offer it. */
  readonly privateNetwork: {
    readonly origin: string;
    readonly save: (origin: string) => void;
  } | null;
  /**
   * The Mac that runs this Opensteer sets up a private network itself: Tailscale, its own
   * address, and a one-time code for each phone. It replaces the typed address there.
   */
  readonly privateNetworkSetup?: ReactNode;
}

/**
 * Remote access is no longer a switch a person sets: while an account is signed in on the Mac
 * that runs Opensteer, desktop main keeps it on by itself (`MainComputerReconciler`), and a Home
 * on its own server is reached at its address. So the card draws nothing wherever it is placed;
 * its view stays for the surfaces that still describe the connection.
 */
export function RemoteAccessCard() {
  return null;
}

export function RemoteAccessCardView({ model }: { readonly model: RemoteAccessCardModel }) {
  const [copied, setCopied] = useState(false);
  return (
    <section aria-labelledby="settings-remote-access" className="settings-group">
      <h2 className="settings-group__title" id="settings-remote-access">
        Remote access
      </h2>
      <div className="card">
        <div className="card__row settings-remote">
          <span className="card__row-body">
            <span className="card__row-title">
              <span aria-hidden className={`status-dot settings-remote__dot--${model.tone}`} />
              {model.title}
            </span>
            {model.sentence ? (
              <span
                className={`card__row-detail${model.tone === "error" ? " card__row-detail--error" : ""}`}
                role={model.tone === "error" ? "alert" : undefined}
              >
                {model.sentence}
              </span>
            ) : null}
            {model.address ? (
              <span className="card__row-detail settings-remote__address">
                <code>{model.address}</code>
                <button
                  className="settings-link"
                  onClick={() =>
                    void navigator.clipboard
                      ?.writeText(model.address!)
                      .then(() => setCopied(true))
                      .catch(() => undefined)
                  }
                  type="button"
                >
                  {copied ? "Copied" : "Copy"}
                </button>
              </span>
            ) : null}
            {model.pairing ? (
              <span className="card__row-detail">
                Enter <code>{model.pairing.code}</code> on the other device. It works once, until{" "}
                {new Date(model.pairing.expiresAt).toLocaleTimeString([], {
                  hour: "numeric",
                  minute: "2-digit",
                })}
                .
              </span>
            ) : null}
            {model.steps ? (
              <ol className="settings-steps" aria-label="Progress">
                {model.steps.map((step) => (
                  <li className={`settings-steps__step is-${step.state}`} key={step.label}>
                    <span aria-hidden className="settings-steps__mark">
                      {step.state === "done" ? "✓" : step.state === "failed" ? "✕" : ""}
                    </span>
                    {step.label}
                  </li>
                ))}
              </ol>
            ) : null}
          </span>
          {model.primary || model.secondary.length > 0 ? (
            <span className="card__row-actions settings-remote__actions">
              {model.primary ? (
                <button
                  className="btn btn--primary"
                  disabled={model.primary.disabled}
                  onClick={model.primary.run}
                  type="button"
                >
                  {model.primary.label}
                </button>
              ) : null}
              {model.secondary.map((secondary) => (
                <button
                  className="btn"
                  disabled={secondary.disabled}
                  key={secondary.label}
                  onClick={secondary.run}
                  type="button"
                >
                  {secondary.label}
                </button>
              ))}
            </span>
          ) : null}
        </div>
      </div>
      {model.advanced ? <Advanced advanced={model.advanced} /> : null}
    </section>
  );
}

function Advanced({ advanced }: { readonly advanced: RemoteAccessAdvanced }) {
  const [origin, setOrigin] = useState(advanced.privateNetwork?.origin ?? "");
  // A private network reads Tailscale and makes phone codes, so it runs only while open.
  const [open, setOpen] = useState(false);
  return (
    <details
      className="settings-advanced"
      onToggle={(event) => setOpen(event.currentTarget.open)}
      open={open}
    >
      <summary>Advanced</summary>
      <div className="card">
        {advanced.privateNetworkSetup && open ? (
          <section aria-labelledby="settings-private-network" className="card__row card__form">
            <h3 className="card__row-title" id="settings-private-network">
              Private network
            </h3>
            <p className="card__row-detail">
              Reach this Opensteer on your own network instead of through your Opensteer account.
            </p>
            {advanced.privateNetworkSetup}
          </section>
        ) : null}
        {advanced.privateNetwork ? (
          <form
            className="card__row settings-remote__private"
            onSubmit={(event) => {
              event.preventDefault();
              advanced.privateNetwork?.save(origin.trim());
            }}
          >
            <input
              aria-label="Private network address"
              className="text-input"
              onChange={(event) => setOrigin(event.target.value)}
              placeholder="https://my-mac.tailnet.ts.net"
              required
              type="url"
              value={origin}
            />
            <button className="btn" type="submit">
              Use this address
            </button>
          </form>
        ) : null}
        {advanced.actions.map((action) => (
          <div className="card__row" key={action.label}>
            <span className="card__row-body">
              <span className="card__row-detail">{action.detail}</span>
            </span>
            <button
              className={action.destructive ? "settings-link settings-link--danger" : "btn"}
              disabled={action.disabled}
              onClick={action.run}
              type="button"
            >
              {action.label}
            </button>
          </div>
        ))}
      </div>
    </details>
  );
}
