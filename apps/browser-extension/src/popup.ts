import { browserSiteDomain } from "@opensteer/browser-source-wire/site";
import {
  StatusSchema,
  askWorker,
  type ConnectionState,
  type ConnectionView,
  type Status,
  type UiRequest,
} from "./messages.js";
import { h, hostOf, icon, relativeTime, requireElement } from "./ui.js";

function thisComputerLabel(): string {
  const platform =
    (navigator as Navigator & { userAgentData?: { platform?: string } }).userAgentData?.platform ??
    navigator.platform ??
    "";
  return /mac/i.test(platform) ? "this Mac" : "this computer";
}

const root = requireElement<HTMLElement>("#popup");
let current: Status | null = null;
let confirming: string | null = null;
let problem: string | null = null;
let lastRendered = "";

const stateLabels: Record<ConnectionState, { label: string; tone: string }> = {
  "different-opensteer": { label: "Connect again", tone: "warn" },
  connected: { label: "Connected", tone: "ok" },
  connecting: { label: "Connecting…", tone: "wait" },
  "waiting-for-desktop": { label: "Waiting for Opensteer", tone: "idle" },
  ended: { label: "Disconnected by Opensteer", tone: "bad" },
  offline: { label: "Offline — Chrome keeps trying", tone: "idle" },
  "route-changed": { label: "Reconnect needed", tone: "warn" },
  "update-required": { label: "Extension update needed", tone: "warn" },
  "host-outdated": { label: "Opensteer update needed", tone: "warn" },
};

function settingsUrl(connection: ConnectionView): string {
  return new URL("/settings/chrome", connection.origin).href;
}

async function openOpensteer(connection: ConnectionView): Promise<void> {
  await chrome.tabs.create({ url: settingsUrl(connection) });
  window.close();
}

async function act(request: UiRequest): Promise<void> {
  root.setAttribute("aria-busy", "true");
  const result = await askWorker(request, StatusSchema);
  root.setAttribute("aria-busy", "false");
  if (result.ok) {
    current = result.value;
    problem = null;
  } else {
    problem = "Chrome couldn’t make that change. Try again.";
  }
  render(true);
}

function button(
  classes: string,
  label: string,
  onClick: () => void,
  attributes: Record<string, string> = {},
  glyph?: Parameters<typeof icon>[0],
): HTMLButtonElement {
  const element = h(`button.${classes}` as "button", { type: "button", ...attributes });
  if (glyph) element.append(icon(glyph));
  element.append(label);
  element.addEventListener("click", onClick);
  return element;
}

function statusLabel(state: ConnectionState): HTMLElement {
  const { label, tone } = stateLabels[state];
  return h(
    "span.status",
    { "data-tone": tone, role: "status" },
    h("span.status__dot", { "aria-hidden": "true" }),
    label,
  );
}

function fix(connection: ConnectionView): HTMLElement | null {
  const name = connection.deploymentName;
  const key = connection.sourceId;
  switch (connection.state) {
    case "connected":
    case "connecting":
      return null;
    case "offline":
      return h(
        "div.notice",
        {},
        icon("globe"),
        h(
          "div.notice__body",
          {},
          h(
            "p",
            {},
            `Chrome can't reach ${name}. Make sure Opensteer is running on that computer.`,
          ),
          h(
            "div.notice__actions",
            {},
            button(
              "btn.btn--small",
              "Try now",
              () => void act({ sourceId: key, type: "ui.retry" }),
              { "data-key": `retry:${key}` },
              "reload",
            ),
          ),
        ),
      );
    case "update-required":
      return h(
        "div.notice.notice--warn",
        {},
        icon("alert-circle"),
        h(
          "div.notice__body",
          {},
          h(
            "p",
            {},
            "Keep your browser open. Extensions loaded from Opensteer’s folder update automatically.",
          ),
          h(
            "details.update-help",
            {},
            h("summary", { "data-key": `zip:${key}` }, "Installed from a ZIP?"),
            h("p", {}, "Download the update and unzip it into the same folder."),
            h(
              "a.btn.btn--small",
              {
                href: new URL("/browser-extension.zip", connection.origin).href,
                target: "_blank",
                "data-key": `download:${key}`,
              },
              icon("download"),
              "Download update",
            ),
          ),
          h(
            "div.notice__actions",
            {},
            button(
              "btn.btn--small",
              "Try again",
              () => void act({ sourceId: key, type: "ui.retry" }),
              { "data-key": `retry:${key}` },
            ),
          ),
        ),
      );
    case "host-outdated":
      // Downloading from an older Opensteer would install an older extension.
      return h(
        "div.notice.notice--warn",
        {},
        icon("alert-circle"),
        h(
          "div.notice__body",
          {},
          h(
            "p",
            {},
            `This Opensteer needs an update before Chrome can connect. Update Opensteer on the computer that runs ${name}; this reconnects by itself once it has.`,
          ),
          h(
            "div.notice__actions",
            {},
            button(
              "btn.btn--small",
              "Try again",
              () => void act({ sourceId: key, type: "ui.retry" }),
              { "data-key": `retry:${key}` },
              "reload",
            ),
          ),
        ),
      );
    case "different-opensteer":
      return h(
        "div.notice.notice--warn",
        {},
        h(
          "div.notice__body",
          {},
          h(
            "p",
            {},
            `A different Opensteer answered at this address. Open Opensteer on ${thisComputerLabel()} and sign in to reconnect.`,
          ),
          h(
            "div.notice__actions",
            {},
            button(
              "btn.btn--small",
              "Try again",
              () => void act({ type: "ui.connect.local" }),
              { "data-key": `reconnect:${key}` },
              "reload",
            ),
          ),
        ),
      );
    case "waiting-for-desktop":
    case "route-changed":
    case "ended":
      return h(
        `div.notice.${connection.state === "ended" ? "notice--bad" : "notice--warn"}` as "div",
        {},
        icon("alert-circle"),
        h(
          "div.notice__body",
          {},
          h(
            "p",
            {},
            connection.state === "waiting-for-desktop"
              ? `Sign in to ${name} in Opensteer on ${thisComputerLabel()}. This browser will try again automatically.`
              : connection.state === "ended"
                ? `To reconnect to ${name}, sign in to Opensteer on ${thisComputerLabel()}, then choose Try again.`
                : `${name} moved to a new address. Sign in to Opensteer on ${thisComputerLabel()}, then choose Try again.`,
          ),
          h(
            "div.notice__actions",
            {},
            button(
              "btn.btn--small.btn--primary",
              "Try again",
              () =>
                void act(
                  connection.state === "waiting-for-desktop"
                    ? { sourceId: key, type: "ui.retry" }
                    : { type: "ui.connect.local" },
                ),
              { "data-key": `fix:${key}` },
              "reload",
            ),
          ),
        ),
      );
  }
}

function budgetNotice(connection: ConnectionView): HTMLElement | null {
  const { budget } = connection;
  if (budget.used < budget.limit) return null;
  let until: string | null = null;
  if (budget.nextAt) {
    const at = new Date(budget.nextAt);
    const time = at.toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit" });
    until = at.toDateString() === new Date().toDateString() ? time : `tomorrow at ${time}`;
  }
  return h(
    "div.notice.notice--warn",
    {},
    icon("alert-circle"),
    h(
      "div.notice__body",
      {},
      h(
        "p",
        {},
        h("strong", {}, `${budget.limit} new sites shared today.`),
        ` ${connection.deploymentName} can't use another new site${until ? ` until ${until}` : ""} unless you allow more.`,
      ),
      h(
        "div.notice__actions",
        {},
        button(
          "btn.btn--small",
          "Allow more today",
          () => void act({ sourceId: connection.sourceId, type: "ui.budget.reset" }),
          { "data-key": `budget:${connection.sourceId}` },
        ),
      ),
    ),
  );
}

function siteRow(connection: ConnectionView, site: ConnectionView["sites"][number]): HTMLElement {
  let host: string;
  try {
    host = browserSiteDomain(site.site);
  } catch {
    host = hostOf(site.site);
  }
  const key = `${site.stopped ? "share" : "stop"}:${connection.sourceId}:${site.site}`;
  return h(
    "li.site",
    { "data-stopped": site.stopped },
    h("span.site__glyph", { "aria-hidden": "true" }, host.charAt(0)),
    h(
      "span.site__text",
      {},
      h("span.site__host", {}, host),
      h(
        "span.site__meta",
        {},
        site.stopped ? "Sharing stopped" : `Shared ${relativeTime(site.lastSharedAt)}`,
      ),
    ),
    site.stopped
      ? button(
          "site__action.site__action--share",
          "Share again",
          () => void act({ site: site.site, sourceId: connection.sourceId, type: "ui.site.share" }),
          { "aria-label": `Share ${host} again`, "data-key": key },
        )
      : button(
          "site__action",
          "Stop sharing",
          () => void act({ site: site.site, sourceId: connection.sourceId, type: "ui.site.stop" }),
          { "aria-label": `Stop sharing ${host}`, "data-key": key },
        ),
  );
}

function actions(connection: ConnectionView): HTMLElement {
  const key = connection.sourceId;
  if (confirming === key) {
    return h(
      "div.confirm",
      { role: "group", "aria-label": `Disconnect from ${connection.deploymentName}` },
      h(
        "p",
        {},
        h("strong", {}, `Disconnect Chrome from ${connection.deploymentName}?`),
        connection.state === "connected"
          ? ` ${connection.deploymentName} removes this Chrome too. Agents there can't use your Chrome sign-ins until you connect again.`
          : " Agents there can't use your Chrome sign-ins until you connect again. Opensteer will show this Chrome as offline until you remove it there.",
      ),
      h(
        "div.confirm__actions",
        {},
        button(
          "btn.btn--small.btn--danger",
          "Disconnect",
          () => {
            confirming = null;
            void act({ sourceId: key, type: "ui.disconnect" });
          },
          { "data-key": `confirm:${key}` },
          "log-out",
        ),
        button(
          "btn.btn--small.btn--ghost",
          "Cancel",
          () => {
            confirming = null;
            render(true, `disconnect:${key}`);
          },
          { "data-key": `cancel:${key}` },
        ),
      ),
    );
  }
  return h(
    "div.deployment__actions",
    {},
    button(
      "btn.btn--small",
      "Open Opensteer",
      () => void openOpensteer(connection),
      { "data-key": `open:${key}` },
      "external-link",
    ),
    button(
      "btn.btn--small.btn--ghost",
      "Disconnect",
      () => {
        confirming = key;
        render(true, `confirm:${key}`);
      },
      { "data-key": `disconnect:${key}` },
    ),
  );
}

function deployment(connection: ConnectionView): HTMLElement {
  const sharing = connection.sites.filter((site) => !site.stopped).length;
  return h(
    "section.deployment",
    { "aria-label": connection.deploymentName },
    h(
      "div.deployment__head",
      {},
      h("h2.deployment__name", {}, connection.deploymentName),
      h("span.deployment__origin.mono", { title: connection.origin }, hostOf(connection.origin)),
      statusLabel(connection.state),
    ),
    fix(connection),
    budgetNotice(connection),
    h(
      "div.sites",
      {},
      h(
        "div.sites__head",
        {},
        h("h3.sites__title", {}, "Shared sites"),
        connection.sites.length ? h("span", {}, `${sharing} sharing`) : null,
      ),
      connection.sites.length
        ? h(
            "ul.sites__list",
            {
              tabindex: connection.sites.length > 6 ? "0" : undefined,
              "aria-label": "Shared sites",
            },
            ...connection.sites.map((site) => siteRow(connection, site)),
          )
        : h(
            "p.sites__empty",
            {},
            `None yet. A site appears here the first time ${connection.deploymentName} uses your sign-in for it.`,
          ),
    ),
    actions(connection),
  );
}

function empty(nativeState: Status["nativeState"]): HTMLElement {
  return h(
    "section.empty",
    {},
    h(
      "p.empty__lead",
      {},
      nativeState === "connecting"
        ? "Connecting to Opensteer…"
        : nativeState === "busy"
          ? "Too many connection attempts. Wait a minute and try again."
          : `Open Opensteer on ${thisComputerLabel()} and sign in.`,
    ),
    nativeState === "connecting"
      ? null
      : h(
          "div.notice__actions",
          {},
          button(
            "btn.btn--small",
            "Try again",
            () => void act({ type: "ui.connect.local" }),
            { "data-key": "connect-local" },
            "reload",
          ),
        ),
  );
}

function render(force = false, focusKey?: string): void {
  if (!current) return;
  const active = focusKey ?? (document.activeElement as HTMLElement | null)?.dataset.key;
  const children: HTMLElement[] = current.connections.length
    ? current.connections.map(deployment)
    : [empty(current.nativeState)];
  for (const id of current.quarantined)
    children.push(
      h(
        "section.notice.notice--warn",
        {},
        h("p", {}, "A saved connection couldn't be read. Connect again."),
        button("btn.btn--small", "Forget", () => void act({ type: "ui.quarantine.forget", id })),
      ),
    );
  if (problem) {
    children.unshift(
      h("p.notice.notice--bad.popup__problem", { role: "alert" }, icon("alert-circle"), problem),
    );
  }
  // Only what the popup shows decides whether it is redrawn. A status that
  // changes nothing visible, such as another reconnect attempt, must not
  // replace the button under the person's cursor.
  const markup = children.map((child) => child.outerHTML).join("");
  if (!force && markup === lastRendered) return;
  lastRendered = markup;
  root.replaceChildren(...children);
  root.setAttribute("aria-busy", "false");
  if (active) root.querySelector<HTMLElement>(`[data-key="${CSS.escape(active)}"]`)?.focus();
}

async function refresh(): Promise<void> {
  const result = await askWorker({ type: "ui.status" }, StatusSchema);
  if (result.ok) {
    current = result.value;
    render();
  } else if (!current) {
    current = { connections: [], nativeState: "idle", quarantined: [] };
    problem = "Opensteer's extension isn't responding. Close this and try again.";
    render(true);
  }
}

void refresh();
setInterval(() => void refresh(), 1_500);
