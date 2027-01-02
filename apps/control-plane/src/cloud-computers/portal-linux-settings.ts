import {
  CloudComputerIdSchema,
  formatPlanHours,
  formatPlanMoment,
  growthTitle,
  LinuxWorkspaceChangeRequestSchema,
  restartDetail,
  sizeView,
  updateRestartNotice,
  workersDayTitle,
  workersTitle,
  workersView,
  type LinuxWorkspace,
  type LinuxWorkspaceChangeRequest,
} from "@opensteer/control-plane-protocol";
import { escapeHtml } from "@opensteer/shared/browserPage";
import { z } from "zod";

type Change = LinuxWorkspaceChangeRequest["change"];
type Fields = Readonly<Record<string, string | number>>;

export const linuxSettingsAnchor = "linux-settings";

const number = z
  .string()
  .regex(/^(?:0|[1-9][0-9]{0,15})$/u)
  .transform(Number)
  .pipe(z.int().nonnegative());
const at = { id: CloudComputerIdSchema, revision: number };

/** Each change of Linux that this website's forms can ask for. Keys stay in the app. */
const FormSchema = z.discriminatedUnion("action", [
  z.strictObject({
    ...at,
    action: z.enum([
      "start",
      "stop",
      "connect",
      "resize",
      "keep-size",
      "allow-growth",
      "end-growth",
    ]),
  }),
  z.strictObject({
    ...at,
    action: z.literal("allow-workers"),
    accessRevision: number,
    limit: number,
  }),
  z.strictObject({ ...at, action: z.literal("stop-workers"), accessRevision: number }),
  z.strictObject({ ...at, action: z.literal("worker-day"), usd: number }),
]);

/** Reads such a form as the request an app would send for it. */
export function readLinuxForm(form: unknown) {
  const { id, revision, ...asked } = FormSchema.parse(form);
  const change = (): Change => {
    switch (asked.action) {
      case "allow-growth":
      case "end-growth":
        return { kind: "growth", big: asked.action === "allow-growth" };
      case "allow-workers":
        return {
          kind: asked.action,
          accessRevision: asked.accessRevision,
          limit: asked.limit,
          durationHours: null,
        };
      case "stop-workers":
        return { kind: asked.action, accessRevision: asked.accessRevision };
      case "worker-day":
        return { kind: asked.action, usd: asked.usd };
      default:
        return { kind: asked.action };
    }
  };
  return {
    id,
    power: asked.action === "start" || asked.action === "stop" || asked.action === "connect",
    request: LinuxWorkspaceChangeRequestSchema.parse({ revision, change: change() }),
  };
}

function fieldsOf(change: Change): Fields {
  switch (change.kind) {
    case "growth":
      return { action: change.big ? "allow-growth" : "end-growth" };
    case "allow-workers":
      return {
        action: change.kind,
        accessRevision: change.accessRevision,
        limit: change.limit,
      };
    case "stop-workers":
      return { action: change.kind, accessRevision: change.accessRevision };
    default:
      return { action: change.kind };
  }
}

/** The computer's size and its extra computers, in the words of the apps. */
export function linuxSettings(input: {
  readonly id: string;
  /** Where its forms post. */
  readonly path: string;
  readonly workspace: LinuxWorkspace;
  readonly summary: "given" | "personal" | "linux";
  readonly guest?: boolean;
}): string {
  const { id, path, workspace, summary } = input;
  const planTimeZone = workspace.plan?.timeZone ?? null;
  const size = sizeView(workspace, summary === "given");
  const extra = workersView(workspace, summary, workspace.plan ? planTimeZone : undefined);
  const update = updateRestartNotice(workspace);
  if (!size && !extra && !update) return "";

  // The revision its person saw goes along, so a change never lands on a computer that is another.
  const form = (fields: Fields, content: string) => {
    const hidden = Object.entries({ id, revision: workspace.revision, ...fields })
      .map(([name, value]) => {
        const said = escapeHtml(String(value));
        return `<input type="hidden" name="${name}" value="${said}">`;
      })
      .join("");
    return `<form method="post" action="${path}">${hidden}${content}</form>`;
  };
  const button = (change: Change, label: string, title = "") => {
    const says = title ? ` aria-label="${escapeHtml(`${label}: ${title}`)}"` : "";
    const press = `<button class="btn" type="submit"${says}>${escapeHtml(label)}</button>`;
    return form(fieldsOf(change), press);
  };
  const flip = (on: boolean, title: string, change: Change | undefined) =>
    change ? button(change, on ? "Turn off" : "Turn on", title) : "";
  const setting = (title: string, detail: string | null, trailing: string, on?: boolean) => {
    const standing =
      on === undefined ? "" : `<span class="row__status">${on ? "On" : "Off"}</span>`;
    const more = detail ? `<span class="row__detail">${escapeHtml(detail)}</span>` : "";
    const end = trailing ? `<span class="row__trailing">${trailing}</span>` : "";
    return `<li class="row"><span class="row__text"><span class="row__title">${escapeHtml(title)}${standing}</span>${more}</span>${end}</li>`;
  };
  const confirm = (label: string, ends: string, change: Change) =>
    `<details class="confirm"><summary class="btn btn--block">${escapeHtml(label)}</summary>
      <p class="lead">${escapeHtml(ends)}</p>
      ${form(fieldsOf(change), `<button class="btn btn--block btn--destructive" type="submit">${escapeHtml(label)}</button>`)}</details>`;

  const rows: string[] = [];
  const confirmations: string[] = [];
  if (size) {
    const keep = size.keep && size.keepLabel ? button(size.keep, size.keepLabel) : "";
    rows.push(setting(size.title, size.detail, keep));
    if (size.growth)
      rows.push(
        setting(
          growthTitle,
          size.growthDetail,
          flip(size.growthOn, growthTitle, size.growth),
          size.growthOn,
        ),
      );
    if (size.restart)
      confirmations.push(
        confirm(
          "Restart now",
          `${size.detail} ${restartDetail}${input.guest ? "" : " Opensteer on your Mac or PC lists what runs there now."}`,
          size.restart,
        ),
      );
  }
  if (workspace.plan && workspace.plan.alone.included > 0) {
    const used = formatPlanHours(workspace.plan.alone.usedSeconds / 3600);
    const included = formatPlanHours(workspace.plan.alone.included / 3600);
    const until = formatPlanMoment(workspace.plan.alone.resetsAt, { timeZone: planTimeZone });
    const detail = workspace.aloneUsedUpUntil
      ? `This month’s hours of running with nobody there are used up. Until ${formatPlanMoment(workspace.aloneUsedUpUntil, { timeZone: planTimeZone })}, your main computer sleeps after ${workspace.idleMinutes ? `${workspace.idleMinutes} quiet minutes` : "a quiet time"} with everything left open, and wakes when you need it.`
      : `For your own programs, like a website or a bot, that should go on when nobody’s there. New hours from ${until}.`;
    rows.push(setting(`On by itself: ${used} of ${included} hours this month`, detail, ""));
  }
  if (extra) {
    const title = extra.title ?? workersTitle;
    const offTitle = extra.offTitle ?? "Turn off extra computers";
    const asks = extra.warning && extra.change;
    rows.push(
      setting(title, extra.detail, asks ? "" : flip(extra.on, title, extra.change), extra.on),
    );
    if (extra.day) {
      const { choices, usd: now } = extra.day;
      const options = choices
        .map((usd) => `<option value="${usd}"${usd === now ? " selected" : ""}>$${usd}</option>`)
        .join("");
      const pick = `<label class="field"><select name="usd" aria-label="${escapeHtml(workersDayTitle)}">${options}</select></label><button class="btn" type="submit">Save</button>`;
      rows.push(setting(workersDayTitle, extra.day.detail, form({ action: "worker-day" }, pick)));
    }
    if (extra.warning && extra.change)
      confirmations.push(confirm(offTitle, extra.warning, extra.change));
  }
  const sandboxList = extra?.sandboxes?.length
    ? `<h3 class="section-title">Your sandboxes</h3><ul class="panel">${extra.sandboxes
        .map(
          (box) =>
            `<li class="row"><span class="row__text"><span class="row__title">${escapeHtml(box.name)}<span class="row__status">${escapeHtml(box.status)}</span></span><span class="row__detail">${escapeHtml(box.detail)}</span></span></li>`,
        )
        .join("")}</ul>`
    : "";
  const heading = workspace.plan
    ? extra
      ? "Main computer and sandboxes"
      : "Main computer"
    : "Size and extra computers";
  return `<section class="stack" aria-labelledby="${linuxSettingsAnchor}">
    <h2 class="section-title" id="${linuxSettingsAnchor}">${heading}</h2>
    ${rows.length ? `<ul class="panel">${rows.join("")}</ul>` : ""}
    ${sandboxList}
    ${update ? `<p class="lead" role="status">${escapeHtml(update)}</p>` : ""}
    ${confirmations.join("")}
  </section>`;
}
