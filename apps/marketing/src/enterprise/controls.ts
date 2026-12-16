import { paintMark } from "../demo/marks.js";
import { ENTERPRISE_MARK } from "./marks.js";
import { mountTabs, type Tabs } from "./tabs.js";

export type Access = "read" | "write" | "approval" | "blocked";

/** Salesforce, SAP, Invoices and HR records, in that order, for every role. */
type Grants = readonly [Access, Access, Access, Access];

/** One audit entry: the time, then what happened in plain words. */
export type Entry = readonly [time: string, text: string];

export interface Role {
  readonly name: string;
  readonly title: string;
  readonly request: string;
  readonly access: Grants;
  readonly action: string;
  readonly rule: string;
  readonly approver: string;
  readonly steps: readonly (readonly [string, string])[];
  /** The one model this role's data may reach. */
  readonly model: { readonly mark: "claude" | "ollama" | "qwen"; readonly name: string };
  readonly audit: readonly [Entry, Entry];
}

export const STATE_LABEL: Record<Access, readonly [label: string, short: string]> = {
  read: ["Read", "Read"],
  write: ["Write", "Write"],
  approval: ["Needs approval", "Approval"],
  blocked: ["Blocked", "Blocked"],
};

export const ROLES: readonly Role[] = [
  {
    name: "Maya",
    title: "Sales rep",
    request: "Lakeview wants 500 cases. Update their quote with a 12% discount and send it.",
    access: ["write", "read", "read", "blocked"],
    action: "Quote Q1182 · $31,500 · 12% off",
    rule: "Discounts over 10% need Jordan, sales manager",
    approver: "Jordan",
    steps: [
      ["Read Lakeview’s account and open quote in Salesforce", "Done"],
      ["Checked stock in SAP: 320 cases here, 180 in Newark", "Done"],
      [
        "Support is already handling Lakeview’s misapplied payment. Left it out of the email.",
        "Shared note",
      ],
    ],
    model: { mark: "claude", name: "Claude on Bedrock" },
    audit: [
      ["9:41 AM", "Maya’s agent held quote Q1182 for Jordan"],
      ["9:43 AM", "Jordan approved Q1182 and it went out from Salesforce"],
    ],
  },
  {
    name: "Alex",
    title: "Operations manager",
    request: "We’re short for Lakeview. Move what Newark has and reorder from the supplier.",
    access: ["read", "write", "blocked", "blocked"],
    action: "PO 4471 · $48,000 · Keystone Packaging",
    rule: "Orders over $10,000 need Priya in Finance",
    approver: "Priya",
    steps: [
      ["Read Lakeview’s order: 500 cases due Thursday at noon", "Done"],
      ["Moved 180 cases from Newark to Jersey City in SAP", "Done"],
    ],
    model: { mark: "qwen", name: "Qwen on your servers" },
    audit: [
      ["10:02 AM", "Alex’s agent moved 180 cases and held PO 4471 for Priya"],
      ["10:06 AM", "Priya approved PO 4471 and it went to Keystone"],
    ],
  },
  {
    name: "Priya",
    title: "Finance analyst",
    request: "Pay the matched supplier invoices and draft the Q1 forecast.",
    access: ["read", "write", "approval", "blocked"],
    action: "12 supplier payments · $212,400",
    rule: "Payments need a second approver: Daniel, controller",
    approver: "Daniel",
    steps: [
      ["Matched 14 invoices to purchase orders and receipts in SAP", "Done"],
      ["2 invoices don’t match the PO amount. Set aside for review.", "Set aside"],
      ["Drafted the Q1 forecast from a summary prepared on your own model", "Done"],
    ],
    model: { mark: "ollama", name: "Llama on your servers" },
    audit: [
      ["4:15 PM", "Priya’s agent held 12 payments for Daniel and set 2 aside"],
      ["4:21 PM", "Daniel approved 12 payments and they were released in SAP"],
    ],
  },
  {
    name: "Dana",
    title: "HR partner",
    request: "Pull everyone’s PTO balance and draft year end reminders.",
    access: ["blocked", "read", "blocked", "write"],
    action: "38 PTO reminders to staff",
    rule: "Messages to staff need Morgan, HR director",
    approver: "Morgan",
    steps: [
      ["Read PTO balances for 212 employees in HR records", "Done"],
      [
        "Tried to send the balances to a cloud model. HR data only goes to your own model.",
        "Rerouted",
      ],
      ["Drafted 38 reminders for people with more than 5 days left", "Done"],
    ],
    model: { mark: "ollama", name: "Llama on your servers" },
    audit: [
      ["11:20 AM", "Dana’s agent was kept off cloud models for HR data"],
      ["11:24 AM", "Morgan approved 38 reminders and they were sent"],
    ],
  },
];

export const offLine = (name: string): Entry => [
  "Now",
  `IT turned off ${name}’s agent. Pending actions cancelled.`,
];
export const OFF_LABEL = "Turn off agent";
export const ON_LABEL = "Resume agent";

const el = <T extends HTMLElement = HTMLElement>(root: ParentNode, selector: string) =>
  root.querySelector<T>(selector)!;

function setState(target: HTMLElement, access: Access, label = STATE_LABEL[access][0]) {
  target.dataset["state"] = access;
  target.dataset["short"] = STATE_LABEL[access][1];
  target.textContent = label;
}

/** The control surface: role switcher, access rows, the approval, model boundary, audit, off. */
export function mountControls(sheet: HTMLElement): Tabs {
  const rows = [...sheet.querySelectorAll<HTMLElement>(".rows li")];
  const gate = el(sheet, ".gate");
  const route = el(gate, ".gate__route");
  const args = el(gate, ".gate__args");
  const inspect = el<HTMLButtonElement>(gate, ".gate__inspect");
  const approve = el<HTMLButtonElement>(gate, ".gate__approve");
  const reset = el<HTMLButtonElement>(gate, ".gate__reset");
  const audit = el(sheet, ".audit");
  const off = el<HTMLButtonElement>(sheet, ".off");
  const body = el(sheet, ".sheet__body");
  const tile = el(sheet, ".model .tile");
  let role = ROLES[0]!;
  let approved = false;
  let stopped = false;

  const line = ([time, text]: Entry) => {
    const item = document.createElement("li");
    const stamp = document.createElement("time");
    stamp.textContent = time;
    item.append(stamp, ` ${text}`);
    audit.append(item);
  };

  const showRows = (grants: Grants, animate: boolean) => {
    rows.forEach((row, i) => {
      const state = el(row, ".state");
      const next = grants[i]!;
      if (state.dataset["state"] === next) return;
      setState(state, next);
      if (animate) row.dataset["changed"] = "";
    });
  };

  const showGate = () => {
    const pill = document.createElement("span");
    pill.className = "state";
    if (stopped && !approved) {
      gate.dataset["status"] = "stopped";
      setState(pill, "blocked", "Cancelled by IT");
    } else if (approved) {
      gate.dataset["status"] = "done";
      setState(pill, "write", `Approved by ${role.approver}`);
    } else {
      gate.dataset["status"] = "waiting";
      setState(pill, "approval", `Waiting on ${role.approver}`);
    }
    route.replaceChildren(pill);
    const waiting = !approved && !stopped;
    inspect.hidden = stopped;
    approve.hidden = !waiting;
    reset.hidden = !approved || stopped;
  };

  const showAudit = () => {
    audit.replaceChildren();
    line(role.audit[0]);
    if (approved) line(role.audit[1]);
    if (stopped) line(offLine(role.name));
  };

  const render = (animate: boolean) => {
    el(sheet, "[data-initial]").textContent = role.name[0]!;
    el(sheet, "[data-who]").textContent = role.name;
    el(sheet, "[data-title]").textContent = role.title;
    el(sheet, "[data-request]").textContent = role.request;
    showRows(stopped ? ["blocked", "blocked", "blocked", "blocked"] : role.access, animate);
    el(gate, ".gate__what").textContent = role.action;
    el(gate, ".gate__rule").textContent = role.rule;
    approve.textContent = `Approve as ${role.approver}`;
    const list = document.createElement("ol");
    for (const [text, status] of role.steps) {
      const item = document.createElement("li");
      item.dataset["kind"] = status === "Done" ? "done" : "note";
      const span = document.createElement("span");
      span.textContent = text;
      const b = document.createElement("b");
      b.textContent = status;
      item.append(span, b);
      list.append(item);
    }
    args.replaceChildren(list);
    showGate();
    el(sheet, "[data-model]").textContent = role.model.name;
    if (tile.dataset["mark"] !== role.model.mark) {
      tile.dataset["mark"] = role.model.mark;
      paintMark(tile, ENTERPRISE_MARK);
    }
    showAudit();
    off.textContent = stopped ? ON_LABEL : OFF_LABEL;
    off.setAttribute("aria-pressed", String(stopped));
    sheet.toggleAttribute("data-off", stopped);
  };

  const closeArgs = () => {
    args.hidden = true;
    inspect.setAttribute("aria-expanded", "false");
  };

  for (const row of rows) row.addEventListener("animationend", () => delete row.dataset["changed"]);

  inspect.addEventListener("click", () => {
    const open = args.hidden;
    args.hidden = !open;
    inspect.setAttribute("aria-expanded", String(open));
  });
  approve.addEventListener("click", () => {
    approved = true;
    showGate();
    line(role.audit[1]);
    reset.focus();
  });
  reset.addEventListener("click", () => {
    approved = false;
    closeArgs();
    render(false);
    approve.focus();
  });
  off.addEventListener("click", () => {
    stopped = !stopped;
    if (!stopped) {
      approved = false;
      closeArgs();
    }
    render(true);
  });

  const tabs = mountTabs(el(sheet, ".seg"), (index) => {
    role = ROLES[index]!;
    approved = false;
    stopped = false;
    closeArgs();
    body.setAttribute("aria-labelledby", tabs.tabs[index]!.id);
    render(true);
  });
  render(false);
  return tabs;
}
