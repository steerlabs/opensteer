import { productIconPaths } from "@opensteer/shared/productIcons";
import lobeLicense from "../icons/LICENSE-lobe.txt?raw";
import lucideLicense from "../icons/LICENSE-lucide.txt?raw";
import { BRAND_SVG } from "../icons/brands.js";
import { LUCIDE_SYMBOLS } from "../icons/lucide.js";

const brands = Object.entries(BRAND_SVG).map(([name, svg]) =>
  svg
    .replace("<svg ", `<symbol id="os-brand-${name}" stroke="none" `)
    .replace("</svg>", "</symbol>"),
);

const agentMarks = {
  "agent-chatgpt": "openai",
  "agent-claude-code": "claudeCode",
} as const;

const agents = Object.entries(agentMarks).map(
  ([name, brand]) =>
    `<symbol id="os-${name}" viewBox="0 0 24 24"><use href="#os-brand-${brand}"/></symbol>`,
);

const notices = `${lucideLicense}
${lobeLicense}
The Android robot is reproduced or modified from work created and shared by Google and used
according to terms described in the Creative Commons 3.0 Attribution License.
https://creativecommons.org/licenses/by/3.0/
Android is a trademark of Google LLC.`;

export const SPRITE = `<svg width="0" height="0" style="position:absolute" aria-hidden="true">
<metadata>${notices.replaceAll("&", "&amp;").replaceAll("<", "&lt;")}</metadata>
${LUCIDE_SYMBOLS}
<symbol id="os-ui-agents" viewBox="0 0 24 24"><path d="${productIconPaths.agents}"/></symbol>
<symbol id="os-ui-eye" viewBox="0 0 24 24"><path d="M2.5 12S6 5.5 12 5.5 21.5 12 21.5 12 18 18.5 12 18.5 2.5 12 2.5 12Z"/><circle cx="12" cy="12" r="2.8"/></symbol>
${brands.join("")}
${agents.join("")}
</svg>`;
