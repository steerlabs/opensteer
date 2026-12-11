import facade from "../assets/press-facade.webp";
import { brandIcon } from "../icons/brands.js";
import { ic, type StoryTask } from "../story/kit.js";
import { agentPointer } from "../story/sites.js";
import { appLogo, demoPage, demoTable, pill } from "./work.js";

export const eventbriteIcon = appLogo("eventbrite");
export const airtableIcon = appLogo("airtable");
export const dropboxIcon = appLogo("dropbox");
export const statusIcon = appLogo("statuspage");

export const orders = (task: StoryTask): string =>
  demoPage("event-orders", {
    icon: eventbriteIcon,
    brand: "Eventbrite",
    user: "Fieldwork Forum",
    task,
    body: `<div class="demo-meta">Events / Fieldwork Forum / Reporting</div><h3>Orders report</h3>
      <div class="event-totals"><strong>684</strong><span>ticket orders</span><span>Feb 18, 2027</span></div>
      <button class="demo-action orders-export" type="button" tabindex="-1">${ic("ui-file")} Export CSV</button>
      ${demoTable(
        ["Order", "Buyer", "Tickets"],
        [
          ["#149420618", "Lena Ortiz", "4"],
          ["#149422507", "Kellan Park", "2"],
          ["#149429086", "Ava Leung", "6"],
        ],
      )}
      <p class="demo-result demo-state orders-result" hidden>684 orders exported</p>`,
  });

export const sponsors = (task: StoryTask): string =>
  demoPage("sponsor-page", {
    icon: airtableIcon,
    brand: "Fieldwork Forum",
    user: "Airtable",
    task,
    body: `<nav aria-label="Event tables"><b>Sponsors</b><span>Speakers</span><span>Run of show</span></nav>
    <h3>Exhibitor assignments</h3>
    <div class="sponsor-tools">${ic("ui-table")} Grid view <span>${ic("ui-sliders")} Filter</span></div>
    ${demoTable(
      ["Sponsor", "Booth", "Status"],
      [
        ["Oxbow Audio", "A-12", pill("Confirmed", "blue")],
        ["Marsh Electric", "A-14", pill("Confirmed", "blue")],
        [
          "Commonbeam",
          '<span class="sponsor-placement">—</span>',
          '<span class="sponsor-status">' + pill("Needs booth", "amber") + "</span>",
        ],
      ],
    )}
    <p class="demo-result demo-state sponsor-result" hidden>18 of 18 booths assigned</p>`,
  });

const pressPhoto = `<img src="${facade}" alt="Concrete facade with a grid of windows and balconies" width="800" height="600">`;

export const pressLibrary = (task: StoryTask): string =>
  demoPage("press-library", {
    icon: dropboxIcon,
    brand: "Dropbox",
    user: "Atelier Vale",
    task,
    body: `<div class="demo-meta">All files / Press / Berlin housing study</div>
      <div class="press-file">
        <div><b class="press-file-name">berlin-facade.jpg</b><small>2400 × 1800 px · JPG</small></div>
        <button class="demo-action press-download" type="button" tabindex="-1">${ic("ui-file")} Download</button>
      </div>
      <figure class="press-asset">${pressPhoto}</figure>`,
  });

/** Preview on the Mac, streamed: the app as it is, with no pointer drawn over it. What the agent
 * does shows as the app's own changes. */
export const previewCrop = (): string => `<div class="site press-preview">
  <header class="preview-title"><b>berlin-facade.jpg</b><span class="press-dimensions">2400 × 1800</span></header>
  <div class="press-tools">
    <span>${ic("ui-pencil")} Markup</span><span>${ic("ui-grid")} Rectangular selection</span>
    <button class="press-crop" type="button" tabindex="-1">Crop</button>
  </div>
  <figure class="press-preview-art">
    ${pressPhoto}
    <span class="crop-outline"><b>2400 × 1350</b></span>
  </figure>
  <p class="demo-result demo-state press-result" hidden>Press cover cropped to 16:9</p>
</div>`;

/** Google Docs, drawn as Docs draws itself: the title with its menus, the toolbar, and the page. */
export const cutover = (task: StoryTask): string => `<div class="site gdoc cutover-doc">
  <header class="gdoc__head">
    <span class="gdoc__logo">${brandIcon("docs")}</span>
    <div class="gdoc__title">
      <div><b>Warehouse cutover</b>${ic("ui-star")}<span class="gdoc__saved cutover-result" hidden>${ic("ui-check")}Saved to Drive</span></div>
      <nav><span>File</span><span>Edit</span><span>View</span><span>Insert</span><span>Format</span><span>Tools</span><span>Extensions</span><span>Help</span></nav>
    </div>
    <span class="gdoc__share">${ic("ui-share")}Share</span>
  </header>
  <div class="doc-tools gdoc__tools">
    <span>${ic("ui-undo")}</span><span>100%${ic("ui-chevron-down")}</span><i></i><span>Normal text${ic("ui-chevron-down")}</span><i></i><span>Arial${ic("ui-chevron-down")}</span><i></i><span>${ic("ui-bold")}${ic("ui-italic")}${ic("ui-underline")}</span>
  </div>
  <div class="gdoc__canvas">
    <article class="doc-paper">
      <p class="gdoc__kicker">Northline Logistics · Operations</p>
      <h3>Warehouse cutover</h3>
      <p>Switch order routing to the Reno warehouse after the last carrier pickup.</p>
      <table class="gdoc__table">
        <tr><th>Maintenance window</th><td class="cutover-window">Choose a time</td></tr>
        <tr><th>First step</th><td class="cutover-next">Pending window</td></tr>
        <tr><th>Owner</th><td>Maya Chen</td></tr>
      </table>
    </article>
  </div>
  ${agentPointer(task.tone, task.glyph, task.title)}
</div>`;

export const notice = (): string =>
  demoPage("status-page", {
    icon: statusIcon,
    brand: "Statuspage",
    user: "Northline",
    body: `<div class="status-breadcrumb">Incidents / Update incident</div>
      <div class="status-title"><h3>Delayed order confirmations</h3><span class="status-pill">${pill("Monitoring", "gray")}</span></div>
      <article class="status-letter">
        <div class="status-fields"><span>New status</span><b>Resolved ${ic("ui-chevron-down")}</b></div>
        <p>Messages queued between 9:14 and 9:37 AM ET have been delivered.</p>
        <div class="status-notify"><span class="status-box">${ic("ui-check")}</span> Notify 12,400 subscribers</div>
        <span class="demo-action status-post">Update incident</span>
      </article>
      <p class="demo-result demo-state status-result" hidden>Incident resolved · 12,400 subscribers notified</p>`,
  });
