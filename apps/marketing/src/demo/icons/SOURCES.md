# Demo icon sources

The demo uses selected artwork from `brands.ts` (product marks only the enterprise page shows live in `products.ts`), the SVGs in `lucide.ts`, and the Opensteer PNG beside them. The browser loads them locally. SVGs are optimized with SVGO and brand gradient IDs are prefixed. The WebGL ribbon rasterizes the same artwork into textures.

The private portals and offline tools are illustrative. Their original icons live in `portals.ts`.

## Product and model marks

The license column describes the source collection or the file's published copyright designation. Trademark rights and individual app artwork rights are separate. The marks identify the applications, providers, and devices shown in this draft. Verify the linked brand terms and applicable permissions before publishing the demo.

| Asset              | Source                                                                                                                                                                 | License and brand terms                                                                                                                                                                                                                                               |
| ------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Adobe InDesign     | [SVG Logos](https://github.com/gilbarbara/logos/blob/main/logos/adobe-indesign.svg)                                                                                    | CC0-1.0 collection. Adobe retains rights in the product icon. [Adobe icon terms](https://www.adobe.com/legal/permissions/icons-web-logos.html).                                                                                                                       |
| Airtable           | [SVG Logos](https://github.com/gilbarbara/logos/blob/main/logos/airtable.svg)                                                                                          | CC0-1.0 collection. Airtable retains trademark rights.                                                                                                                                                                                                                |
| DigiKey            | [DigiKey artwork, via Wikimedia Commons](https://commons.wikimedia.org/wiki/File:DigiKey_logo.svg)                                                                     | Commons labels the vector PD-textlogo. DigiKey retains trademark rights.                                                                                                                                                                                              |
| Dropbox            | [SVG Logos](https://github.com/gilbarbara/logos/blob/main/logos/dropbox.svg)                                                                                           | CC0-1.0 collection. [Dropbox branding](https://www.dropbox.com/branding).                                                                                                                                                                                             |
| Eventbrite         | [SVG Logos](https://github.com/gilbarbara/logos/blob/main/logos/eventbrite-icon.svg)                                                                                   | CC0-1.0 collection. Eventbrite retains trademark rights.                                                                                                                                                                                                              |
| Google Analytics   | [SVG Logos](https://github.com/gilbarbara/logos/blob/main/logos/google-analytics.svg)                                                                                  | CC0-1.0 collection. [Google icon guidance](https://about.google/brand-resource-center/guidance/).                                                                                                                                                                     |
| Google Sheets      | [Google August 2026 artwork, via Wikimedia Commons](<https://commons.wikimedia.org/wiki/File:Google_Sheets_icon_(August_2026).svg>)                                    | Commons labels the vector PD-textlogo. [Google icon guidance](https://about.google/brand-resource-center/guidance/).                                                                                                                                                  |
| Gusto              | [Gusto 2026 wordmark archived by Rebrand Log](https://rebrandlog.com/rebrand/gusto/)                                                                                   | Rebrand Log offers the asset with attribution. Gusto retains trademark rights.                                                                                                                                                                                        |
| Android            | [Simple Icons](https://github.com/simple-icons/simple-icons/blob/develop/icons/android.svg)                                                                            | CC0-1.0 collection. Google Android robot artwork is CC BY 3.0. The demo uses Google green. Google also requires credit for the Android word mark in marketing. [Android brand guidelines](https://developer.android.com/distribute/marketing-tools/brand-guidelines). |
| Apple              | [Simple Icons](https://github.com/simple-icons/simple-icons/blob/develop/icons/apple.svg)                                                                              | CC0-1.0 collection. Apple's published guidelines require express written permission for promotional use of the Apple logo. [Apple trademark guidelines](https://www.apple.com/legal/intellectual-property/guidelinesfor3rdparties.html).                              |
| Arrow Electronics  | [Arrow artwork, via Wikimedia Commons](https://commons.wikimedia.org/wiki/File:Arrow_Electronics_logo.svg), minified with svgo, in `../assets/arrow-logo.svg`          | Commons marks the file public domain. Arrow Electronics retains trademark rights.                                                                                                                                                                                     |
| Chrome             | [SVG Logos](https://github.com/gilbarbara/logos/blob/main/logos/chrome.svg)                                                                                            | CC0-1.0 collection. Google product mark. [Google icon guidance](https://about.google/brand-resource-center/guidance/).                                                                                                                                                |
| Claude             | [Lobe Icons](https://unpkg.com/@lobehub/icons-static-svg@1.107.0/icons/claude.svg)                                                                                     | MIT collection. [Anthropic trademark guidelines](https://assets.claude.com/f7874b435aabdaee5f836e888b4439b9b56a934b.pdf).                                                                                                                                             |
| Claude Code        | [Lobe Icons](https://unpkg.com/@lobehub/icons-static-svg@1.107.0/icons/claudecode.svg)                                                                                 | MIT collection. [Anthropic trademark guidelines](https://assets.claude.com/f7874b435aabdaee5f836e888b4439b9b56a934b.pdf).                                                                                                                                             |
| Copilot            | [Lobe Icons](https://unpkg.com/@lobehub/icons-static-svg@1.107.0/icons/copilot-color.svg)                                                                              | MIT collection. Microsoft product mark. Gradient IDs prefixed with `demo-copilot-`. [Microsoft trademark and brand guidelines](https://www.microsoft.com/en-us/legal/intellectualproperty/trademarks).                                                                |
| DeepSeek           | [Lobe Icons](https://unpkg.com/@lobehub/icons-static-svg@1.107.0/icons/deepseek-color.svg)                                                                             | MIT collection. DeepSeek's mark terms call for permission. [DeepSeek terms](https://cdn.deepseek.com/policies/en-US/deepseek-terms-of-use.html).                                                                                                                      |
| Excel              | [Microsoft 2025 artwork, via Wikimedia Commons](<https://commons.wikimedia.org/wiki/File:Microsoft_Office_Excel_(2025%E2%80%93present).svg>)                           | Commons labels the vector PD-textlogo. Microsoft retains trademark rights. [Microsoft 365 branding guidelines](https://learn.microsoft.com/en-us/microsoft-365/cloud-storage-partner-program/online/branding).                                                        |
| Gemini             | [Lobe Icons](https://unpkg.com/@lobehub/icons-static-svg@1.107.0/icons/gemini-color.svg)                                                                               | MIT collection. Google product mark. [Google icon guidance](https://about.google/brand-resource-center/guidance/).                                                                                                                                                    |
| GitHub             | [Simple Icons](https://github.com/simple-icons/simple-icons/blob/develop/icons/github.svg)                                                                             | CC0-1.0 collection. [GitHub logos and usage](https://github.com/logos).                                                                                                                                                                                               |
| Google Docs        | [Google 2026 artwork, via Wikimedia Commons](<https://commons.wikimedia.org/wiki/File:Google_Docs_icon_(2026).svg>)                                                    | Commons labels the vector PD-textlogo. Google product mark. [Google icon guidance](https://about.google/brand-resource-center/guidance/).                                                                                                                             |
| Grok               | [Lobe Icons](https://unpkg.com/@lobehub/icons-static-svg@1.107.0/icons/grok.svg)                                                                                       | MIT collection. xAI mark. The collection license gives no separate brand permission.                                                                                                                                                                                  |
| MCP                | [Lobe Icons](https://unpkg.com/@lobehub/icons-static-svg@1.107.0/icons/mcp.svg)                                                                                        | MIT collection. The [MCP project](https://modelcontextprotocol.io/) owns its identity. The collection license gives no separate brand permission.                                                                                                                     |
| Microsoft          | [SVG Logos](https://github.com/gilbarbara/logos/blob/main/logos/microsoft-icon.svg)                                                                                    | CC0-1.0 collection. [Microsoft trademark and brand guidelines](https://www.microsoft.com/en-us/legal/intellectualproperty/trademarks).                                                                                                                                |
| Mouser Electronics | [Mouser artwork, via Wikimedia Commons](https://commons.wikimedia.org/wiki/File:Mouser_Electronics_logo_newer.svg), minified with svgo, in `../assets/mouser-logo.svg` | Commons marks the file public domain. Mouser Electronics retains trademark rights.                                                                                                                                                                                    |
| Ollama             | [Lobe Icons](https://unpkg.com/@lobehub/icons-static-svg@1.107.0/icons/ollama.svg)                                                                                     | MIT collection. Ollama mark. The collection license gives no separate brand permission.                                                                                                                                                                               |
| OpenAI / ChatGPT   | [Lobe Icons](https://unpkg.com/@lobehub/icons-static-svg@1.107.0/icons/openai.svg)                                                                                     | MIT collection. OpenAI's Blossom terms may require permission. [OpenAI brand guidelines](https://openai.com/brand/).                                                                                                                                                  |
| Opensteer          | [Mobile app icon](../../../../mobile/assets/icon.png)                                                                                                                  | Existing Opensteer project artwork, resized to 96×96 for the demo.                                                                                                                                                                                                    |
| Opensteer for Mac  | [Desktop app icon](../../../../desktop/build/icon.icns) and the [menu bar renderer](../../../../desktop/src/app/menu-bar.ts).                                          | Opensteer project artwork.                                                                                                                                                                                                                                            |
| PowerPoint         | [Microsoft 2025 artwork, via Wikimedia Commons](<https://commons.wikimedia.org/wiki/File:Microsoft_Office_PowerPoint_(2025%E2%80%93present).svg>)                      | Commons labels the vector PD-textlogo. Microsoft retains trademark rights. [Microsoft 365 branding guidelines](https://learn.microsoft.com/en-us/microsoft-365/cloud-storage-partner-program/online/branding).                                                        |
| Qwen               | [Lobe Icons](https://unpkg.com/@lobehub/icons-static-svg@1.107.0/icons/qwen-color.svg)                                                                                 | MIT collection. Alibaba/Qwen mark. The collection license gives no separate brand permission.                                                                                                                                                                         |
| Salesforce         | [SVG Logos](https://github.com/gilbarbara/logos/blob/main/logos/salesforce.svg)                                                                                        | CC0-1.0 collection. Salesforce limits logo usage to specified contexts. [Salesforce IP guidelines](https://www.salesforce.com/company/legal/intellectual-property/).                                                                                                  |
| SAP                | [Simple Icons](https://github.com/simple-icons/simple-icons/blob/develop/icons/sap.svg), via `simple-icons@14`                                                         | CC0-1.0 collection. Rendered in SAP blue `#0FAAFF` with a white fill behind the letters to match the published logo. [SAP trademark guidance](https://www.sap.com/about/legal/trademark.html).                                                                        |
| Slack              | [SVG Logos](https://github.com/gilbarbara/logos/blob/main/logos/slack-icon.svg)                                                                                        | CC0-1.0 collection. [Slack brand terms](https://slack.com/terms-of-service/slack-brand).                                                                                                                                                                              |
| Zoom               | [SVG Logos](https://github.com/gilbarbara/logos/blob/main/logos/zoom-icon.svg)                                                                                         | CC0-1.0 collection. [Zoom brand guidelines](https://www.zoom.com/en/brand-guidelines/).                                                                                                                                                                               |
| Statuspage         | [SVG Logos](https://github.com/gilbarbara/logos/blob/main/logos/statuspage.svg)                                                                                        | CC0-1.0 collection. [Atlassian trademark guidelines](https://www.atlassian.com/legal/trademark).                                                                                                                                                                      |
| Vercel             | [Simple Icons](https://github.com/simple-icons/simple-icons/blob/develop/icons/vercel.svg), via `simple-icons@14`                                                      | CC0-1.0 collection. Rendered in the text color, as the white mark on dark grounds. [Vercel brand assets](https://vercel.com/geist/brands).                                                                                                                            |
| Y Combinator       | [Simple Icons](https://github.com/simple-icons/simple-icons/blob/develop/icons/ycombinator.svg), via `simple-icons@14`                                                 | CC0-1.0 collection. Rendered in Y Combinator orange `#F0652F` with a white fill behind the Y to match the published logo. [Y Combinator press resources](https://www.ycombinator.com/press).                                                                          |

SVG Logos was downloaded through [`@iconify-json/logos` 1.2.21](https://www.npmjs.com/package/@iconify-json/logos/v/1.2.21). Simple Icons was downloaded through [`@iconify-json/simple-icons` 1.2.106](https://www.npmjs.com/package/@iconify-json/simple-icons/v/1.2.106). See the [Iconify collection licenses](https://github.com/iconify/icon-sets/blob/master/collections.md) and the [Simple Icons trademark disclaimer](https://github.com/simple-icons/simple-icons/blob/develop/DISCLAIMER.md). The Lobe Icons license is included in [LICENSE-lobe.txt](LICENSE-lobe.txt).

Android attribution required by Google:

> The Android robot is reproduced or modified from work created and shared by Google and used according to terms described in the [Creative Commons 3.0 Attribution License](https://creativecommons.org/licenses/by/3.0/).
>
> Android is a trademark of Google LLC.

## Publishing demo and platform icons

The parallel tasks use the existing mountain and Berlin photographs listed below. Roam, its publishing tools, the release form and the print invoices are illustrative. The local task uses the Preview icon. Raster app icons are in `public/demo/`.

Keynote, Preview and Photos use the Mac app icons from their application bundles. The iPhone Home Screen uses Apple’s App Store icons for [Keynote](https://apps.apple.com/us/app/keynote/id361285480), [Safari](https://apps.apple.com/us/app/safari/id1146562112), [Files](https://apps.apple.com/us/app/files/id1232058109), [Phone](https://apps.apple.com/us/app/phone/id1146562108), [Messages](https://apps.apple.com/us/app/messages/id1146560473), [Photos](https://apps.apple.com/us/app/photos/id1584215428), [Maps](https://apps.apple.com/us/app/maps/id915056765) and [Notes](https://apps.apple.com/us/app/notes/id1110145109). The Android Photos icon comes from [Google Play](https://play.google.com/store/apps/details?id=com.google.android.apps.photos).

The eye in the agent activity view uses Opensteer’s own `eye` icon from `apps/web/src/components/icon.tsx`. Product photos and marks remain the property of their respective owners.

## Scene artwork

These four WebP illustrations were generated with OpenAI ImageGen for the demos.

- `assets/northstar.webp` appears on the board deck and Android home screen.
- `assets/alpenglow.webp` is the same photograph in Photos and the offline field journal.
- `assets/team-call.webp` depicts four fictional call participants.
- `assets/cloud.webp` illustrates the hosted Cloud Computer service.

| Asset                      | Source                                                                                                                                                   | License                                                                                           |
| -------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------- |
| `assets/press-facade.webp` | [Marcus Lenk, concrete facade in Berlin](https://unsplash.com/photos/concrete-apartment-building-facade-with-numerous-windows-and-balconies-c8izqQqxjPQ) | [Unsplash License](https://unsplash.com/license). Cropped and resized for the Berlin cover proof. |

## Controls, task icons, and illustrated apps

The External agents button (`ui-agents`) uses the same Opensteer artwork as the desktop and mobile apps from `@opensteer/shared/productIcons`.

The interface controls and task glyphs use [Lucide Static 1.89.0](https://www.npmjs.com/package/lucide-static/v/1.89.0). See [LICENSE-lucide.txt](LICENSE-lucide.txt) for the ISC notice and the upstream MIT notice covering Feather-derived glyphs. Agents' pointers draw Opensteer's own arrow, the same path the product uses (`apps/web` cursor motion).

| Demo symbol        | Lucide SVG                                                                                        |
| ------------------ | ------------------------------------------------------------------------------------------------- |
| `task-chart`       | [chart-no-axes-combined](https://unpkg.com/lucide-static@1.89.0/icons/chart-no-axes-combined.svg) |
| `task-document`    | [file-text](https://unpkg.com/lucide-static@1.89.0/icons/file-text.svg)                           |
| `task-receipt`     | [receipt-text](https://unpkg.com/lucide-static@1.89.0/icons/receipt-text.svg)                     |
| `task-rocket`      | [rocket](https://unpkg.com/lucide-static@1.89.0/icons/rocket.svg)                                 |
| `ui-app`           | [app-window](https://unpkg.com/lucide-static@1.89.0/icons/app-window.svg)                         |
| `ui-arrow-left`    | [arrow-left](https://unpkg.com/lucide-static@1.89.0/icons/arrow-left.svg)                         |
| `ui-arrow-right`   | [arrow-right](https://unpkg.com/lucide-static@1.89.0/icons/arrow-right.svg)                       |
| `ui-arrow-up`      | [arrow-up](https://unpkg.com/lucide-static@1.89.0/icons/arrow-up.svg)                             |
| `ui-battery`       | [battery-full](https://unpkg.com/lucide-static@1.89.0/icons/battery-full.svg)                     |
| `ui-bell`          | [bell](https://unpkg.com/lucide-static@1.89.0/icons/bell.svg)                                     |
| `ui-bold`          | [bold](https://unpkg.com/lucide-static@1.89.0/icons/bold.svg)                                     |
| `ui-browser`       | [panel-top](https://unpkg.com/lucide-static@1.89.0/icons/panel-top.svg)                           |
| `ui-chart-column`  | [chart-column](https://unpkg.com/lucide-static@1.89.0/icons/chart-column.svg)                     |
| `ui-check`         | [check](https://unpkg.com/lucide-static@1.89.0/icons/check.svg)                                   |
| `ui-check-circle`  | [circle-check](https://unpkg.com/lucide-static@1.89.0/icons/circle-check.svg)                     |
| `ui-chevron-down`  | [chevron-down](https://unpkg.com/lucide-static@1.89.0/icons/chevron-down.svg)                     |
| `ui-chevron-left`  | [chevron-left](https://unpkg.com/lucide-static@1.89.0/icons/chevron-left.svg)                     |
| `ui-chevron-right` | [chevron-right](https://unpkg.com/lucide-static@1.89.0/icons/chevron-right.svg)                   |
| `ui-clipboard`     | [clipboard](https://unpkg.com/lucide-static@1.89.0/icons/clipboard.svg)                           |
| `ui-close`         | [x](https://unpkg.com/lucide-static@1.89.0/icons/x.svg)                                           |
| `ui-collapse`      | [panel-left](https://unpkg.com/lucide-static@1.89.0/icons/panel-left.svg)                         |
| `ui-compass`       | [compass](https://unpkg.com/lucide-static@1.89.0/icons/compass.svg)                               |
| `ui-compose`       | [square-pen](https://unpkg.com/lucide-static@1.89.0/icons/square-pen.svg)                         |
| `ui-desktop`       | [monitor](https://unpkg.com/lucide-static@1.89.0/icons/monitor.svg)                               |
| `ui-dot`           | [dot](https://unpkg.com/lucide-static@1.89.0/icons/dot.svg)                                       |
| `ui-download`      | [download](https://unpkg.com/lucide-static@1.89.0/icons/download.svg)                             |
| `ui-file`          | [file](https://unpkg.com/lucide-static@1.89.0/icons/file.svg)                                     |
| `ui-globe`         | [globe](https://unpkg.com/lucide-static@1.89.0/icons/globe.svg)                                   |
| `ui-grid`          | [grid-3x3](https://unpkg.com/lucide-static@1.89.0/icons/grid-3x3.svg)                             |
| `ui-home`          | [house](https://unpkg.com/lucide-static@1.89.0/icons/house.svg)                                   |
| `ui-image`         | [image](https://unpkg.com/lucide-static@1.89.0/icons/image.svg)                                   |
| `ui-italic`        | [italic](https://unpkg.com/lucide-static@1.89.0/icons/italic.svg)                                 |
| `ui-key`           | [key-round](https://unpkg.com/lucide-static@1.89.0/icons/key-round.svg)                           |
| `ui-layers`        | [layers](https://unpkg.com/lucide-static@1.89.0/icons/layers.svg)                                 |
| `ui-layout`        | [layout-template](https://unpkg.com/lucide-static@1.89.0/icons/layout-template.svg)               |
| `ui-list`          | [list](https://unpkg.com/lucide-static@1.89.0/icons/list.svg)                                     |
| `ui-message`       | [message-circle](https://unpkg.com/lucide-static@1.89.0/icons/message-circle.svg)                 |
| `ui-mic`           | [mic](https://unpkg.com/lucide-static@1.89.0/icons/mic.svg)                                       |
| `ui-mic-off`       | [mic-off](https://unpkg.com/lucide-static@1.89.0/icons/mic-off.svg)                               |
| `ui-minus`         | [minus](https://unpkg.com/lucide-static@1.89.0/icons/minus.svg)                                   |
| `ui-more`          | [ellipsis](https://unpkg.com/lucide-static@1.89.0/icons/ellipsis.svg)                             |
| `ui-more-vertical` | [ellipsis-vertical](https://unpkg.com/lucide-static@1.89.0/icons/ellipsis-vertical.svg)           |
| `ui-note`          | [notebook-pen](https://unpkg.com/lucide-static@1.89.0/icons/notebook-pen.svg)                     |
| `ui-package`       | [package](https://unpkg.com/lucide-static@1.89.0/icons/package.svg)                               |
| `ui-panel`         | [panel-right](https://unpkg.com/lucide-static@1.89.0/icons/panel-right.svg)                       |
| `ui-pencil`        | [pencil](https://unpkg.com/lucide-static@1.89.0/icons/pencil.svg)                                 |
| `ui-phone`         | [smartphone](https://unpkg.com/lucide-static@1.89.0/icons/smartphone.svg)                         |
| `ui-phone-call`    | [phone](https://unpkg.com/lucide-static@1.89.0/icons/phone.svg)                                   |
| `ui-play`          | [play](https://unpkg.com/lucide-static@1.89.0/icons/play.svg)                                     |
| `ui-plus`          | [plus](https://unpkg.com/lucide-static@1.89.0/icons/plus.svg)                                     |
| `ui-reload`        | [rotate-cw](https://unpkg.com/lucide-static@1.89.0/icons/rotate-cw.svg)                           |
| `ui-screen-share`  | [screen-share](https://unpkg.com/lucide-static@1.89.0/icons/screen-share.svg)                     |
| `ui-search`        | [search](https://unpkg.com/lucide-static@1.89.0/icons/search.svg)                                 |
| `ui-settings`      | [settings](https://unpkg.com/lucide-static@1.89.0/icons/settings.svg)                             |
| `ui-share`         | [share-2](https://unpkg.com/lucide-static@1.89.0/icons/share-2.svg)                               |
| `ui-shield`        | [shield](https://unpkg.com/lucide-static@1.89.0/icons/shield.svg)                                 |
| `ui-signal`        | [signal](https://unpkg.com/lucide-static@1.89.0/icons/signal.svg)                                 |
| `ui-sliders`       | [sliders-horizontal](https://unpkg.com/lucide-static@1.89.0/icons/sliders-horizontal.svg)         |
| `ui-smile`         | [smile](https://unpkg.com/lucide-static@1.89.0/icons/smile.svg)                                   |
| `ui-star`          | [star](https://unpkg.com/lucide-static@1.89.0/icons/star.svg)                                     |
| `ui-stop`          | [square](https://unpkg.com/lucide-static@1.89.0/icons/square.svg)                                 |
| `ui-table`         | [table-2](https://unpkg.com/lucide-static@1.89.0/icons/table-2.svg)                               |
| `ui-tabs`          | [copy](https://unpkg.com/lucide-static@1.89.0/icons/copy.svg)                                     |
| `ui-type`          | [type](https://unpkg.com/lucide-static@1.89.0/icons/type.svg)                                     |
| `ui-underline`     | [underline](https://unpkg.com/lucide-static@1.89.0/icons/underline.svg)                           |
| `ui-undo`          | [undo-2](https://unpkg.com/lucide-static@1.89.0/icons/undo-2.svg)                                 |
| `ui-users`         | [users-round](https://unpkg.com/lucide-static@1.89.0/icons/users-round.svg)                       |
| `ui-video`         | [video](https://unpkg.com/lucide-static@1.89.0/icons/video.svg)                                   |
| `ui-waveform`      | [audio-lines](https://unpkg.com/lucide-static@1.89.0/icons/audio-lines.svg)                       |
| `ui-wifi`          | [wifi](https://unpkg.com/lucide-static@1.89.0/icons/wifi.svg)                                     |
