import "./retaillink.css";
import { shareOf } from "../clock.js";
import { fileKeyframes, pointerPath } from "../pointer.js";
import { agentCursor } from "./cursor.js";

/** A moment of the scene, in milliseconds from the start of its work, as a share of it. */
const at = (ms: number): number => shareOf("sales", ms);

/**
 * The sales agent's cursor on the page. The film opens with it already here, and its first moves
 * are made under the film's first two lines ("Meet Opensteer.", "Your agents use your real
 * browser."): over to the report's dates, then to rest on Run Now.
 * As the second line leaves it clicks, goes up to Status and across to Retrieve. When the file is
 * down it goes to the file itself and opens it, which takes the agent out of the browser.
 */
fileKeyframes(
  "rl-cursor",
  pointerPath(
    "rl-cursor",
    [15.2, 8.2],
    [
      [at(1350), at(1900), 14.3, 7.05],
      [at(2900), at(3450), 12.6, 10.05],
      [at(4250), at(4800), 19.9, 10.99],
      [0.35, 0.3906, 12.2, 5.1],
      [0.4281, 0.4625, 12.78, 6.25, 0.3],
      [at(8250), at(8750), 5.7, 19.05],
    ],
    (x, y) => `transform: translate(${x}, ${y})`,
  ),
);

const globe = `<svg class="rl__globe" viewBox="0 0 28 28" fill="none" stroke="currentColor" aria-hidden="true">
  <g transform="rotate(-19 14 14)">
    <circle cx="14" cy="14" r="12"/>
    <ellipse cx="14" cy="14" rx="6.5" ry="12"/>
    <path d="M14 2v24M2 14h24M4.5 7.5c5 3 14 3 19 0m-19 13c5-3 14-3 19 0"/>
  </g>
</svg>`;

const folder = `<span class="rl__folder" aria-hidden="true"></span>`;
const reportIcon = `<span class="rl__document" aria-hidden="true"></span>`;

const sheet = `<svg class="rl__sheet" viewBox="0 0 24 24" aria-hidden="true">
  <path d="M5 2h10l5 5v15H5Z" fill="#e3f1e7" stroke="#227447"/>
  <path d="M15 2v5h5m-8 3h5m-5 3h5m-5 3h5" fill="none" stroke="#227447"/>
  <path d="M2 8h10v10H2Z" fill="#227447"/><path d="m5 10 4 6m0-6-4 6" stroke="#fff" stroke-width="1.2"/>
</svg>`;

const history = [
  ["71482036", "Daily POS by Store", "12/10/2026", "7:00 AM"],
  ["71468192", "Daily POS by Store", "12/09/2026", "7:00 AM"],
  ["71468061", "Store On Hand", "12/09/2026", "6:45 AM"],
] as const;

const templates = [
  "Price Management",
  "Market Basket Analysis",
  "Sales and Margin",
  "Scorecards and Summaries",
  "Supply Chain",
];

const columns = ["Store Nbr", "Item Nbr", "POS Qty", "POS Sales", "Store On Hand Qty"];

const dateField = (label: "From" | "To") => `
  <div class="rl__date">
    <span>${label}</span>
    <span class="rl__input rl__input--${label.toLowerCase()}">12/10/2026</span>
  </div>`;

/** The fictional supplier's morning report in the film's Retail Link scene. */
export const RETAILLINK: string = `
<div class="rl">
  <header class="rl__header">
    <div class="rl__brand">Retail Link${globe}</div>
    <div class="rl__session">Kessler Home Goods <span>US · English ▾</span> <span>Logout</span></div>
  </header>
  <nav class="rl__nav" aria-label="Decision Support">
    <strong>Decision Support</strong>
    <span class="rl__nav-item">Quick View</span>
    <span class="rl__nav-item rl__nav-status">Status</span>
    <span class="rl__nav-item rl__nav-reports">My Reports</span>
    <span class="rl__nav-item">Custom Groups</span>
    <span class="rl__nav-item">Help</span>
  </nav>
  <div class="rl__body">
    <aside class="rl__rail">
      <h3>Report Wizard</h3>
      <dl>
        <dt>Applications</dt><dd>New Decision Support</dd>
        <dt>Countries</dt><dd>United States</dd>
        <dt>Divisions</dt><dd>Wal-Mart Stores</dd>
      </dl>
      <strong>Templates</strong>
      <ul>${templates.map((title) => `<li>${folder}${title}</li>`).join("")}</ul>
    </aside>
    <div class="rl__workspace">
      <section class="rl__pane rl__status">
        <h3>Status</h3>
        <div class="rl__toolbar">
          <span>Total reports: <span class="rl__count"><span class="rl__count-before">3</span><span class="rl__count-after">4</span></span></span>
          <div class="rl__tools">
            <span class="rl__control rl__retrieve">Retrieve</span>
            <span class="rl__control">Modify</span>
            <span class="rl__control">Delete</span>
            <span class="rl__control">Refresh</span>
          </div>
        </div>
        <table class="rl__runs" aria-label="Recent report runs">
          <thead><tr><th scope="col">Job ID</th><th scope="col">Status</th><th scope="col">Request Title</th><th scope="col">Submitted</th></tr></thead>
          <tbody>
            <tr class="rl__new">
              <td><span class="rl__check" aria-hidden="true"></span>71496318</td>
              <td><span class="rl__result"><span class="rl__waiting">Waiting</span><span class="rl__active">Active</span><strong class="rl__done">Done</strong></span></td>
              <th scope="row">Daily POS by Store</th>
              <td>12/11/2026 <span>7:02 AM</span></td>
            </tr>
            ${history
              .map(
                ([job, title, date, time]) =>
                  `<tr><td><span class="rl__check" aria-hidden="true"></span>${job}</td><td>Done</td><th scope="row">${title}</th><td>${date} <span>${time}</span></td></tr>`,
              )
              .join("")}
          </tbody>
        </table>
      </section>
      <section class="rl__pane rl__reports">
        <h3>My Reports</h3>
        <div class="rl__tools"><span class="rl__control">Search</span><span class="rl__control">Refresh Reports</span></div>
        <ul class="rl__tree">
          <li><span class="rl__expand" aria-hidden="true">+</span>${folder}Recycle Bin</li>
          <li>
            <span class="rl__expand" aria-hidden="true">−</span>${folder}<strong>Reports</strong>
            <ul>
              <li>${reportIcon}<span class="rl__daily">Daily POS by Store</span></li>
              <li>${reportIcon}<span>Store On Hand</span></li>
              <li>${reportIcon}<span>Weekly Item Sales</span></li>
              <li>${reportIcon}<span>Open Purchase Orders</span></li>
            </ul>
          </li>
        </ul>
      </section>
      <section class="rl__pane rl__criteria">
        <h3>Daily POS by Store</h3>
        <div class="rl__steps"><span>Columns</span><span>Items</span><span>Locations</span><strong>Times</strong><span>Options</span><span>Submit</span></div>
        <div class="rl__criteria-panel">
          <fieldset class="rl__dates">
            <legend>POS Date (mm/dd/yyyy)</legend>
            ${dateField("From")}${dateField("To")}
          </fieldset>
          <div class="rl__actions"><span class="rl__control rl__run">Run Now</span></div>
          <div class="rl__selections">
            <fieldset>
              <legend>Selected Columns</legend>
              <ol>${columns.map((column) => `<li>${column}</li>`).join("")}</ol>
            </fieldset>
            <fieldset>
              <legend>Options</legend>
              <dl><dt>Locations</dt><dd>All Stores</dd><dt>Delivery</dt><dd>Browser</dd><dt>Format</dt><dd>Excel 2007</dd></dl>
            </fieldset>
          </div>
        </div>
      </section>
    </div>
  </div>
  <footer class="rl__footer">Powered by Walmart Inc. · Terms of Use · Feedback</footer>
  <div class="rl__downloads">
    <div class="rl__file">${sheet}<strong>Daily_POS_by_Store.xlsx</strong></div>
  </div>
  ${agentCursor(
    "sales",
    [0.3281, 0.4757, at(8900)],
    [
      { at: at(1100), to: 0.3281, text: "Checking the dates" },
      { at: 0.3281, to: 0.4312, text: "Running" },
      { at: 0.4312, to: at(8700), text: "Downloading" },
      { at: at(8700), text: "Opening in Excel" },
    ],
  )}
</div>`;
