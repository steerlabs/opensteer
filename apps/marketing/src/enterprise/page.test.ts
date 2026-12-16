// @vitest-environment happy-dom
import { beforeEach, describe, expect, it } from "vitest";
import markup from "../../enterprise.html?raw";
import css from "./page.css?raw";
import { OFF_LABEL, ON_LABEL, ROLES, STATE_LABEL, offLine } from "./controls.js";
import { CYCLE } from "./models.js";
import { mountPage } from "./page.js";

// Hyphen, non breaking hyphen, figure dash, en dash, em dash, horizontal bar and minus.
const DASH = /[-‐-―−]/u;
const STATES = new Set(Object.values(STATE_LABEL).map(([label]) => label));

function load() {
  const parsed = new DOMParser().parseFromString(
    markup.replace(/<script[\s\S]*?<\/script>/gu, ""),
    "text/html",
  );
  document.head.innerHTML = parsed.head.innerHTML;
  document.body.className = parsed.body.className;
  document.body.innerHTML = parsed.body.innerHTML;
  return mountPage(document);
}

const $ = <T extends Element = HTMLElement>(selector: string, root: ParentNode = document) =>
  root.querySelector<T>(selector)!;
const $$ = <T extends Element = HTMLElement>(selector: string, root: ParentNode = document) => [
  ...root.querySelectorAll<T>(selector),
];
const text = (el: Element | null) => (el?.textContent ?? "").replace(/\s+/gu, " ").trim();
const key = (target: Element, name: string) =>
  target.dispatchEvent(new KeyboardEvent("keydown", { key: name, bubbles: true }));

const sheet = () => $("#controls .sheet");
const rowStates = () => $$(".rows .state", sheet()).map(text);
const auditLines = () => $$(".audit li", sheet()).map(text);
const entry = ([time, words]: readonly [string, string]) => `${time} ${words}`;
const roleTabs = () => $$<HTMLButtonElement>(".seg [role=tab]");
const roiTabs = () => $$<HTMLButtonElement>(".utabs [role=tab]");
const modelTabs = () => $$<HTMLButtonElement>(".captabs [role=tab]");
const node = (name: string) => $(`.node[data-node="${name}"]`);

/** Every string a visitor can read or hear right now. */
function readable(): string[] {
  const strings = [
    document.body.textContent ?? "",
    document.title,
    $("meta[name=description]").getAttribute("content") ?? "",
  ];
  for (const el of $$("[aria-label], [alt], [title], [data-short]")) {
    for (const name of ["aria-label", "alt", "title", "data-short"]) {
      const value = el.getAttribute(name);
      if (value) strings.push(value);
    }
  }
  return strings;
}

function expectNoDashes(state: string) {
  const bad = readable()
    .flatMap((s) => s.split("\n"))
    .filter((line) => DASH.test(line))
    .map((line) => line.trim());
  expect(bad, state).toEqual([]);
}

describe("enterprise page", () => {
  beforeEach(() => {
    load();
  });

  it("links the nav to the four sections in order, with nothing else between hero and closing", () => {
    const links = $$<HTMLAnchorElement>(".nav__link");
    expect(links.map((a) => a.getAttribute("href"))).toEqual([
      "#results",
      "#controls",
      "#models",
      "#deployment",
    ]);
    expect(links.map(text)).toEqual(["Results", "Controls", "Models", "Deployment"]);
    for (const link of links) expect($(link.getAttribute("href")!).tagName).toBe("SECTION");
    const sections = $$("main > section");
    expect(sections[0]!.classList.contains("intro")).toBe(true);
    expect(sections.at(-1)!.classList.contains("closing")).toBe(true);
    expect(sections.slice(1, -1).map((s) => s.id)).toEqual([
      "results",
      "controls",
      "models",
      "deployment",
    ]);
    expect(text($(".nav .btn"))).toBe("Talk to us");
    expect($(".actions a").getAttribute("href")).toBe("#results");
    expect($$(".actions a").map(text)).toEqual(["See how it works", "Talk to us"]);
    expect(text($("#title"))).toBe("Make your entire company AI native.");
  });

  it("sells how Opensteer works and the results, never a pilot or a start small pitch", () => {
    const copy = readable().join(" ").replace(/\s+/gu, " ");
    for (const phrase of [
      /\bpilots?\b/iu,
      /expand/iu,
      /\bweeks?\b/iu,
      /start with/iu,
      /for its own sake/iu,
    ])
      expect(copy).not.toMatch(phrase);
    for (const link of $$<HTMLAnchorElement>("a[href^='mailto:']"))
      expect(link.getAttribute("href")).toBe(
        "mailto:tim@opensteer.com?subject=Opensteer%20Enterprise",
      );
    const calLinks = $$<HTMLAnchorElement>("a[href='https://cal.com/tim-opensteer/30min']");
    expect(calLinks).toHaveLength(3);
    for (const link of calLinks) {
      expect(link.getAttribute("target")).toBe("_blank");
      expect(link.getAttribute("rel")).toBe("noopener");
    }
    expect(text($("#results h2"))).toBe("Real results across every department.");
    expect(text($("#deployment h2"))).toBe("Built for your infrastructure.");
    expect($(".steps", document)).toBeNull();
    const pillars = $$(".pillars li");
    expect(pillars.map((li) => text($("h3", li)))).toEqual([
      "Works in every app",
      "Stays inside your network",
      "One shared layer",
    ]);
    for (const li of pillars) {
      expect($(".vis", li).getAttribute("aria-hidden")).toBe("true");
      expect(text($("p", li)).length).toBeLessThan(110);
    }
    expect($(".pillars__label")).toBeNull();
    expect(text($(".pillars"))).not.toMatch(/\b[123]\b/u);
    expect($$("details summary").map(text)).toEqual([
      "How do teams measure ROI?",
      "Can sensitive patient or HR data stay inside our network?",
      "Do permissions hold when agents hand off work or switch models?",
      "We already pay for Microsoft Copilot. How does Opensteer fit?",
      "How does licensing and pricing work?",
      "What will our security team review?",
    ]);
    expect(text($(".closing h2"))).toBe("See Opensteer on your own stack.");
    expect(text($(".closing .btn"))).toBe("Talk to the founder");
  });

  it("paints every mark and never hides one with display none or the hidden attribute", () => {
    const marks = $$("[data-mark]");
    expect(marks.length).toBeGreaterThan(20);
    for (const mark of marks) {
      expect(mark.querySelector("svg"), mark.getAttribute("data-mark")!).not.toBeNull();
      expect(mark.closest("[hidden]")).toBeNull();
      expect(mark.closest<HTMLElement>("[style*='display']")).toBeNull();
    }
    expect(marks.map((m) => m.getAttribute("data-mark"))).toEqual(
      expect.arrayContaining(["copilot", "sap", "salesforce", "excel", "ollama", "invoice", "pdf"]),
    );
  });

  it("gives every painted copy of a mark its own SVG ids, and keeps references inside it", () => {
    const excel = $$("[data-mark=excel]");
    expect(excel.length).toBeGreaterThan(1);
    const ids = $$("[data-mark] [id]").map((el) => el.id);
    expect(ids.length).toBeGreaterThan(0);
    expect(new Set(ids).size).toBe(ids.length);
    for (const mark of $$("[data-mark]")) {
      const own = new Set($$("[id]", mark).map((el) => el.id));
      for (const ref of mark.innerHTML.matchAll(/url\(#([^)]+)\)/gu))
        expect(own.has(ref[1]!), `${mark.getAttribute("data-mark")} ${ref[1]}`).toBe(true);
    }
  });

  it("switches the results scenarios with clicks and arrow keys, one live panel at a time", () => {
    const tabs = roiTabs();
    const panels = $$(".scenario");
    expect(tabs.map(text)).toEqual(["Quotes", "ERP entry", "Clinic intake", "Lead follow up"]);
    expect(panels).toHaveLength(4);
    for (const panel of panels) {
      // One picture of the work, one number that moved, one sentence. No tags or side notes.
      expect($(".scene", panel).getAttribute("role")).toBe("img");
      expect($(".scene", panel).getAttribute("aria-label")).toBeTruthy();
      expect($$(".impact p", panel).map((p) => p.className)).toEqual([
        "impact__what",
        "metric",
        "impact__line",
      ]);
      expect($(".bars", panel)).not.toBeNull();
      for (const gone of [".scenario__tag", ".pearls", ".cost", ".ledger", ".metric__label"])
        expect(panel.querySelector(gone), gone).toBeNull();
    }
    expect($(".note")).toBeNull();
    const live = () => panels.map((p) => p.hasAttribute("data-on"));
    const inert = () => panels.map((p) => p.hasAttribute("inert"));
    expect(live()).toEqual([true, false, false, false]);
    expect(inert()).toEqual([false, true, true, true]);

    key(tabs[0]!, "ArrowRight");
    expect(live()).toEqual([false, true, false, false]);
    expect(inert()).toEqual([true, false, true, true]);
    expect(tabs[1]!.getAttribute("aria-selected")).toBe("true");
    expect(tabs.map((t) => t.tabIndex)).toEqual([-1, 0, -1, -1]);
    expect(text($(".to", panels[1]!))).toBe("Under 1 hour");

    key(tabs[1]!, "End");
    expect(live()).toEqual([false, false, false, true]);
    key(tabs[3]!, "ArrowRight");
    expect(live()).toEqual([true, false, false, false]);
    key(tabs[0]!, "ArrowLeft");
    expect(live()).toEqual([false, false, false, true]);
    key(tabs[3]!, "Home");
    expect(live()).toEqual([true, false, false, false]);

    tabs[2]!.click();
    expect(live()).toEqual([false, false, true, false]);
    expect(text($(".from", panels[2]!))).toBe("4 days");
    expect(text($(".to", panels[2]!))).toBe("1 day");
    expect(panels.map((p) => [text($(".from", p)), text($(".to", p))])).toEqual([
      ["2 days", "Same day"],
      ["5 hours", "Under 1 hour"],
      ["4 days", "1 day"],
      ["1 in 20", "None"],
    ]);
    expect(text($(".scene", panels[0]!))).toContain("RFQ 4418");
    expect(text($(".scene", panels[0]!))).toContain("Review & send");
    expect(text($(".flag", panels[1]!))).toContain("Qty mismatch");
    expect(text($(".scene", panels[1]!))).toContain("98 matched");
    expect(text($(".scene", panels[2]!))).toContain("BlueCross PPO");
    expect($$("[data-mark]", panels[3]!).map((m) => m.getAttribute("data-mark"))).toEqual(
      expect.arrayContaining(["salesforce", "slack"]),
    );
  });

  it("ships the Sales role in the static markup exactly as the script renders it", () => {
    const parsed = new DOMParser().parseFromString(markup, "text/html");
    const sales = ROLES[0]!;
    expect(text(parsed.querySelector("[data-request]"))).toBe(sales.request);
    expect(text(parsed.querySelector(".gate__what"))).toBe(sales.action);
    expect(text(parsed.querySelector(".gate__rule"))).toBe(sales.rule);
    expect(text(parsed.querySelector("[data-model]"))).toBe(sales.model.name);
    expect(text(parsed.querySelector("[data-who]"))).toBe(sales.name);
    expect(text(parsed.querySelector("[data-title]"))).toBe(sales.title);
    expect(text(parsed.querySelector(".audit li"))).toBe(entry(sales.audit[0]));
    expect(text(parsed.querySelector(".off"))).toBe(OFF_LABEL);
    expect(
      [...parsed.querySelectorAll(".rows .state")].map((s) => s.getAttribute("data-state")),
    ).toEqual([...sales.access]);
    expect([...parsed.querySelectorAll(".gate__args li span")].map(text)).toEqual(
      sales.steps.map(([step]) => step),
    );
  });

  it("switches all four roles and resets approvals and the off switch on every switch", () => {
    const tabs = roleTabs();
    expect(tabs.map(text)).toEqual(["Sales", "Operations", "Finance", "HR"]);
    ROLES.forEach((role, i) => {
      tabs[i]!.click();
      expect($(".sheet__body").getAttribute("aria-labelledby")).toBe(tabs[i]!.id);
      expect(text($("[data-who]"))).toBe(role.name);
      expect(text($("[data-title]"))).toBe(role.title);
      expect(text($("[data-initial]"))).toBe(role.name[0]);
      expect(text($("[data-request]"))).toBe(role.request);
      expect(rowStates()).toEqual(role.access.map((a) => STATE_LABEL[a][0]));
      for (const state of rowStates()) expect(STATES.has(state)).toBe(true);
      expect($(".gate").dataset["status"]).toBe("waiting");
      expect(text($(".gate__route"))).toBe(`Waiting on ${role.approver}`);
      expect(text($(".gate__approve"))).toBe(`Approve as ${role.approver}`);
      expect(auditLines()).toEqual([entry(role.audit[0])]);
      expect($(".model .tile").getAttribute("data-mark")).toBe(role.model.mark);
      expect($(".model .tile svg")).not.toBeNull();
      expect(text($("[data-model]"))).toBe(role.model.name);
      expect(text($(".off"))).toBe(OFF_LABEL);

      // Approve, then switching away and back starts clean.
      $<HTMLButtonElement>(".gate__approve").click();
      expect($(".gate").dataset["status"]).toBe("done");
      const next = tabs[(i + 1) % tabs.length]!;
      next.click();
      tabs[i]!.click();
      expect($(".gate").dataset["status"]).toBe("waiting");
      expect(auditLines()).toEqual([entry(role.audit[0])]);
    });
  });

  it("inspects the run, approves as the named owner and logs it", () => {
    const inspect = $<HTMLButtonElement>(".gate__inspect");
    const args = $(".gate__args");
    expect(args.hidden).toBe(true);
    inspect.click();
    expect(args.hidden).toBe(false);
    expect(inspect.getAttribute("aria-expanded")).toBe("true");
    expect($$(".gate__args li").map((li) => text($("span", li)))).toEqual(
      ROLES[0]!.steps.map(([step]) => step),
    );
    expect(text($(".gate__args"))).toContain("Shared note");
    inspect.click();
    expect(args.hidden).toBe(true);

    $<HTMLButtonElement>(".gate__approve").click();
    expect($(".gate").dataset["status"]).toBe("done");
    expect(text($(".gate__route"))).toBe("Approved by Jordan");
    expect(auditLines()).toEqual(ROLES[0]!.audit.map(entry));
    expect($<HTMLButtonElement>(".gate__approve").hidden).toBe(true);
    const reset = $<HTMLButtonElement>(".gate__reset");
    expect(reset.hidden).toBe(false);
    reset.click();
    expect($(".gate").dataset["status"]).toBe("waiting");
    expect(auditLines()).toEqual([entry(ROLES[0]!.audit[0])]);
    expect(reset.hidden).toBe(true);
  });

  it("turns an agent off, blocks every resource, cancels the pending action and turns it back on", () => {
    roleTabs()[2]!.click();
    const finance = ROLES[2]!;
    const off = $<HTMLButtonElement>(".off");
    off.click();
    expect(rowStates()).toEqual(["Blocked", "Blocked", "Blocked", "Blocked"]);
    expect($(".gate").dataset["status"]).toBe("stopped");
    expect($<HTMLButtonElement>(".gate__approve").hidden).toBe(true);
    expect(auditLines()).toEqual([entry(finance.audit[0]), entry(offLine("Priya"))]);
    expect(auditLines().at(-1)).toBe("Now IT turned off Priya’s agent. Pending actions cancelled.");
    expect(text($(".gate__route"))).toBe("Cancelled by IT");
    expect(text(off)).toBe(ON_LABEL);
    expect(off.getAttribute("aria-pressed")).toBe("true");

    off.click();
    expect(rowStates()).toEqual(finance.access.map((a) => STATE_LABEL[a][0]));
    expect($(".gate").dataset["status"]).toBe("waiting");
    expect(auditLines()).toEqual([entry(finance.audit[0])]);
    expect(text(off)).toBe(OFF_LABEL);

    off.click();
    roleTabs()[3]!.click();
    expect(rowStates()).toEqual(ROLES[3]!.access.map((a) => STATE_LABEL[a][0]));
    expect(text($(".off"))).toBe(OFF_LABEL);
    expect(sheet().hasAttribute("data-off")).toBe(false);
  });

  it("lights the model architecture for each pattern and marks lit nodes as current", () => {
    const { models } = load();
    const tabs = modelTabs();
    const arch = $(".arch");
    expect(tabs.map((t) => text($("b", t)))).toEqual([
      "Copilot in your apps",
      "Chain local and cloud",
      "Switch any time",
    ]);
    expect(arch.dataset["pattern"]).toBe("licenses");
    for (const name of ["copilot", "openai", "claude", "gemini", "salesforce", "window"]) {
      expect(node(name).hasAttribute("data-lit")).toBe(true);
      expect(node(name).getAttribute("aria-current")).toBe("true");
    }
    for (const name of ["ollama", "qwen", "deepseek"]) {
      expect(node(name).hasAttribute("data-dim")).toBe(true);
      expect(node(name).hasAttribute("aria-current")).toBe(false);
    }

    tabs[1]!.click();
    expect(arch.dataset["pattern"]).toBe("hybrid");
    expect(arch.getAttribute("aria-labelledby")).toBe("m-tab-hybrid");
    for (const name of ["ollama", "qwen", "deepseek", "claude", "sap", "excel"])
      expect(node(name).getAttribute("aria-current")).toBe("true");
    for (const name of ["copilot", "openai", "gemini", "slack", "salesforce", "chrome"])
      expect(node(name).hasAttribute("data-dim")).toBe(true);

    key(tabs[1]!, "ArrowRight");
    expect(arch.dataset["pattern"]).toBe("switch");
    expect(tabs[2]!.getAttribute("aria-selected")).toBe("true");
    const litModels = () =>
      $$(".arch__models .node[data-lit]").map((n) => n.getAttribute("data-node"));
    expect(litModels()).toEqual([CYCLE[0]]);
    models.advance();
    expect(litModels()).toEqual([CYCLE[1]]);
    models.advance();
    expect(litModels()).toEqual([CYCLE[2]]);
    expect($$(".arch__apps .node[data-lit]")).toHaveLength(6);
  });

  it("keeps the model diagram to nodes and one hub, with no group labels, file chips or notes", () => {
    expect($(".arch__group")).toBeNull();
    expect($(".spine__file")).toBeNull();
    expect($(".models__note")).toBeNull();
    expect($$(".arch__spine li").map(text)).toEqual([
      "Permissions",
      "Approvals",
      "Playbooks",
      "Audit",
    ]);
    expect($$(".arch__models ul")).toHaveLength(2);
    for (const span of $$(".captabs span"))
      expect(text(span).split(". ").length).toBeLessThanOrEqual(2);
  });

  it("has no hyphen or dash anywhere a visitor reads or hears, in every state", () => {
    const { models } = load();
    expectNoDashes("initial");
    roiTabs().forEach((tab, i) => {
      tab.click();
      expectNoDashes(`results ${i}`);
    });
    roleTabs().forEach((tab, i) => {
      tab.click();
      $<HTMLButtonElement>(".gate__inspect").click();
      expectNoDashes(`role ${i} inspect`);
      $<HTMLButtonElement>(".gate__approve").click();
      expectNoDashes(`role ${i} approved`);
      $<HTMLButtonElement>(".off").click();
      expectNoDashes(`role ${i} off`);
      $<HTMLButtonElement>(".off").click();
      expectNoDashes(`role ${i} back on`);
      $<HTMLButtonElement>(".off").click();
      $<HTMLButtonElement>(".off").click();
      $<HTMLButtonElement>(".gate__approve").click();
      $<HTMLButtonElement>(".gate__reset").click();
      expectNoDashes(`role ${i} reset`);
    });
    modelTabs().forEach((tab, i) => {
      tab.click();
      expectNoDashes(`model ${i}`);
    });
    for (const _ of CYCLE) {
      models.advance();
      expectNoDashes("switch cycle");
    }
    for (const detail of $$<HTMLDetailsElement>("details")) detail.open = true;
    expectNoDashes("all questions open");
  });

  it("keeps the page free of uppercase text transforms", () => {
    expect(css).not.toMatch(/uppercase/iu);
    expect(css).not.toMatch(/text-transform/iu);
  });
});
