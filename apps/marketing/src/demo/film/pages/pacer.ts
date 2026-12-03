import "./pacer.css";
import { agentCursor } from "./cursor.js";

const menu = ["Civil", "Criminal", "Query", "Reports", "Utilities", "Search", "Help", "Log Out"];

const docket = [
  ["07/16/2026", "1", "COMPLAINT for breach of contract filed by Kessler Home Goods, Inc."],
  ["07/17/2026", "4", "Summons issued as to Dunmore Freight LLC."],
  ["08/10/2026", "12", "ANSWER to Complaint by Dunmore Freight LLC."],
  ["09/11/2026", "22", "INITIAL DISCLOSURES filed by plaintiff Kessler Home Goods, Inc."],
  ["09/24/2026", "31", "JOINT CASE MANAGEMENT STATEMENT filed by the parties."],
  [
    "10/08/2026",
    "36",
    "CASE MANAGEMENT AND SCHEDULING ORDER. Fact discovery closes on 01/29/2027.",
  ],
  ["11/04/2026", "39", "NOTICE of appearance by Mara Ellison on behalf of Dunmore Freight LLC."],
  ["11/18/2026", "40", "JOINT DISCOVERY LETTER concerning production of freight records."],
  [
    "11/24/2026",
    "41",
    "ORDER directing the parties to meet and confer regarding the discovery dispute.",
  ],
] as const;

const columns = '<colgroup><col class="pc__date-col"><col class="pc__number-col"><col></colgroup>';
const documentLink = (label: string) => `<span class="pc__link">${label}</span>`;

export const PACER: string = `<div class="pc">
  <div class="pc__bar">
    <span class="pc__mark">CM<svg viewBox="0 0 20 20" aria-hidden="true"><path d="M1 5 10 1l9 4v1H1zM2 17h16v2H2zM4 7h2v9H4zm5 0h2v9H9zm5 0h2v9h-2z" fill="currentColor"/></svg>ECF</span>
    ${menu.map((label) => `<span>${label}</span>`).join("")}
  </div>
  <div class="pc__sheet">
    <div class="pc__head">
      <strong>U.S. District Court<br>Northern District of California (San Francisco)</strong>
      <div class="pc__case">CIVIL DOCKET FOR CASE #: 3:26-cv-04417</div>
    </div>
    <div class="pc__details">
      <div><strong>Kessler Home Goods, Inc. v. Dunmore Freight LLC</strong><br>Assigned to: Judge Laurel M. Venn<br>Cause: 28:1332 Diversity–Breach of Contract</div>
      <div>Date Filed: 07/16/2026<br>Jury Demand: Plaintiff<br>Nature of Suit: 190 Contract: Other</div>
    </div>
    <div class="pc__parties">
      <div><strong>Plaintiff</strong><span>Kessler Home Goods, Inc.</span><small>represented by</small>Adrian Keswick</div>
      <div><strong>Defendant</strong><span>Dunmore Freight LLC</span><small>represented by</small>Mara Ellison</div>
    </div>
    <div class="pc__query"><strong>Docket Sheet</strong><span>Filed</span><span class="pc__field">07/16/2026</span> to <span class="pc__field">12/11/2026</span><span class="pc__run">Run Report</span></div>
    <table class="pc__table pc__labels">${columns}<thead><tr><th>Date Filed</th><th>#</th><th>Docket Text</th></tr></thead></table>
    <div class="pc__scroll"><table aria-label="Docket entries" class="pc__table">${columns}<tbody>
      ${docket.map(([date, number, description]) => `<tr><td>${date}</td><td>${documentLink(number)}</td><td>${description}</td></tr>`).join("")}
      <tr class="pc__motion"><td>12/11/2026</td><td>${documentLink("42")}</td><td>MOTION to Compel Discovery filed by Dunmore Freight LLC. <strong class="pc__due">Responses due by 12/22/2026.</strong> (Attachments: # ${documentLink("1")} Declaration, # ${documentLink("2")} Proposed Order) (Entered: 12/11/2026)</td></tr>
      </tbody></table>
    </div>
  </div>
  ${agentCursor(
    "claude",
    [0.12],
    [
      { at: 0.04, to: 0.175, text: "Checking docket" },
      { at: 0.175, to: 0.74, text: "New filing found" },
      { at: 0.74, text: "Adding to calendar" },
    ],
  )}
</div>`;
