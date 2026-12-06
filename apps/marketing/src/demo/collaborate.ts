import "./collaborate.css";
import { CLAUDE_PATH, CLAUDE_VIEW_BOX } from "./logos.js";

/**
 * Interactive "Collaborate with your agents" showcase mounted right below `#why`:
 * a single realistic Opensteer desktop window showing PowerPoint beside the live
 * task thread. Visitors can edit slide bullets directly, drag the chart with snap
 * guides, and steer Claude mid-run while both cursors share the slide.
 */

const SYMBOLS = `<svg width="0" height="0" aria-hidden="true" focusable="false" style="position:absolute">
  <symbol id="c-cloud-check" viewBox="0 0 20 20"><path d="M10 2c2.82 0 4.41 1.92 4.65 4.25h.07a3.33 3.33 0 0 1 3.27 3.66q-.48-.6-1.12-1.07a2.3 2.3 0 0 0-2.15-1.6h-.07a1 1 0 0 1-1-.9C13.45 4.33 12.11 3 10 3S6.55 4.32 6.35 6.35a1 1 0 0 1-1 .9h-.07A2.33 2.33 0 0 0 3 9.62 2.33 2.33 0 0 0 5.28 12h2.67q-.14.49-.18 1H5.28A3.33 3.33 0 0 1 2 9.62c0-1.8 1.37-3.27 3.1-3.37h.25C5.6 3.9 7.18 2 10 2m8 11.5a4.5 4.5 0 1 1-9 0 4.5 4.5 0 0 1 9 0m-2.85-1.85-2.65 2.64-.65-.64a.5.5 0 0 0-.7.7l1 1c.2.2.5.2.7 0l3-3a.5.5 0 0 0-.7-.7"/></symbol>
  <symbol id="c-search" viewBox="0 0 20 20"><path d="M13.73 14.44a6.5 6.5 0 1 1 .7-.7l3.42 3.4a.5.5 0 0 1-.63.77l-.07-.06zm-.71-.71A5.5 5.5 0 0 0 15 9.5a5.5 5.5 0 1 0-1.98 4.23"/></symbol>
  <symbol id="c-more" viewBox="0 0 20 20"><path d="M6.25 10a1.25 1.25 0 1 1-2.5 0 1.25 1.25 0 0 1 2.5 0m5 0a1.25 1.25 0 1 1-2.5 0 1.25 1.25 0 0 1 2.5 0M15 11.25a1.25 1.25 0 1 0 0-2.5 1.25 1.25 0 0 0 0 2.5"/></symbol>
  <symbol id="c-chev" viewBox="0 0 20 20"><path d="M15.85 7.65c.2.2.2.5 0 .7l-5.46 5.49a.55.55 0 0 1-.78 0L4.15 8.35a.5.5 0 1 1 .7-.7L10 12.8l5.15-5.16c.2-.2.5-.2.7 0"/></symbol>
  <symbol id="c-shapes" viewBox="0 0 20 20"><path d="M7.5 3a4.5 4.5 0 0 0-.5 8.97v1A5.5 5.5 0 1 1 12.98 7h-1A4.5 4.5 0 0 0 7.5 3m3 5A2.5 2.5 0 0 0 8 10.5v5a2.5 2.5 0 0 0 2.5 2.5h5a2.5 2.5 0 0 0 2.5-2.5v-5A2.5 2.5 0 0 0 15.5 8zM9 10.5c0-.83.67-1.5 1.5-1.5h5c.83 0 1.5.67 1.5 1.5v5c0 .83-.67 1.5-1.5 1.5h-5A1.5 1.5 0 0 1 9 15.5z"/></symbol>
  <symbol id="c-bars" viewBox="0 0 20 20"><path d="M5 3a2 2 0 0 0-2 2v10a2 2 0 1 0 4 0V5a2 2 0 0 0-2-2M4 5a1 1 0 0 1 2 0v10a1 1 0 1 1-2 0zm4 3a2 2 0 1 1 4 0v7a2 2 0 1 1-4 0zm2-1a1 1 0 0 0-1 1v7a1 1 0 1 0 2 0V8a1 1 0 0 0-1-1m3 4a2 2 0 1 1 4 0v4a2 2 0 1 1-4 0zm2-1a1 1 0 0 0-1 1v4a1 1 0 1 0 2 0v-4a1 1 0 0 0-1-1"/></symbol>
  <symbol id="c-claude" viewBox="${CLAUDE_VIEW_BOX}"><path d="${CLAUDE_PATH}"/></symbol>
  <symbol id="c-chrome" viewBox="0 0 24 24">
    <clipPath id="c-chrome-mask"><circle cx="12" cy="12" r="10.5"/></clipPath>
    <g clip-path="url(#c-chrome-mask)">
      <path d="M1.5 1.5h21v10.5H12L6.8 3z" fill="#ea4335"/>
      <path d="M12 12l-5.3 9.2L1.5 6.8V1.5h5.3z" fill="#34a853"/>
      <path d="M12 7.2h10.5v15.3H8.7L12 12z" fill="#fbbc04"/>
    </g>
    <circle cx="12" cy="12" r="4.8" fill="#fff"/><circle cx="12" cy="12" r="3.7" fill="#4285f4"/>
  </symbol>
  <symbol id="c-ppt" viewBox="0 0 24 24">
    <circle cx="14.4" cy="11.9" r="8.7" fill="#e97952"/>
    <path d="M14.4 3.2a8.7 8.7 0 0 1 8.7 8.7h-8.7z" fill="#ffb495"/>
    <path d="M14.4 11.9h8.7a8.7 8.7 0 0 1-15.1 6z" fill="#d24726"/>
    <rect x="1" y="6.7" width="12.2" height="12.2" rx="1.5" fill="#b7472a"/>
    <path d="M5.25 16.2V9.4h2.5c1.36 0 2.2.84 2.2 2.04s-.84 2.07-2.2 2.07H6.62v2.69zm1.37-3.89h.96c.62 0 .97-.3.97-.87 0-.56-.35-.84-.97-.84h-.96z" fill="#fff"/>
  </symbol>
  <symbol id="c-excel" viewBox="0 0 24 24">
    <rect x="6" y="3" width="16" height="18" rx="2" fill="#107c41"/>
    <path d="M14 3h6a2 2 0 0 1 2 2v4h-8z" fill="#39ae70"/>
    <path d="M14 9h8v6h-8z" fill="#219653"/>
    <rect x="1" y="7" width="13" height="12" rx="1.5" fill="#176b3c"/>
    <path d="m5.2 10 2.1 3-2.2 3h1.6l1.4-2 1.4 2h1.6l-2.2-3 2.1-3H9.4l-1.3 2-1.3-2z" fill="#fff"/>
  </symbol>
  <symbol id="c-phone" viewBox="0 0 20 20"><rect x="5.4" y="2.4" width="9.2" height="15.2" rx="2.15" fill="none" stroke="currentColor" stroke-width="1.2"/><path d="M8.5 4h3m-3 11.6h3" stroke="currentColor" stroke-linecap="round"/></symbol>
  <symbol id="c-monitor" viewBox="0 0 20 20"><path d="M3.7 4.2h12.6a1 1 0 0 1 1 1v7.6a1 1 0 0 1-1 1H3.7a1 1 0 0 1-1-1V5.2a1 1 0 0 1 1-1Zm6.3 9.6v3m-3 0h6" fill="none" stroke="currentColor" stroke-width="1.2" stroke-linejoin="round" stroke-linecap="round"/></symbol>
  <symbol id="c-clipboard" viewBox="0 0 20 20"><path d="M7 4.5H5.8A1.3 1.3 0 0 0 4.5 5.8v10.4a1.3 1.3 0 0 0 1.3 1.3h8.4a1.3 1.3 0 0 0 1.3-1.3V5.8a1.3 1.3 0 0 0-1.3-1.3H13M7.5 4V3.5a1 1 0 0 1 1-1h3a1 1 0 0 1 1 1V4a1 1 0 0 1-1 1h-3a1 1 0 0 1-1-1ZM7 9.5h6m-6 3h5" fill="none" stroke="currentColor" stroke-width="1.2" stroke-linecap="round"/></symbol>
  <symbol id="c-undo" viewBox="0 0 20 20"><path d="M7.3 3.9 3.8 7.4l3.5 3.5M4 7.4h7.6a4.1 4.1 0 0 1 0 8.2H9" fill="none" stroke="currentColor" stroke-width="1.25" stroke-linecap="round" stroke-linejoin="round"/></symbol>
  <symbol id="c-align" viewBox="0 0 20 20"><path d="M3.8 4.7h12.5M3.8 8.2h8.4m-8.4 3.6h12.5M3.8 15.3h8.4" fill="none" stroke="currentColor" stroke-width="1.2" stroke-linecap="round"/></symbol>
  <symbol id="c-list" viewBox="0 0 20 20"><path d="M7.7 5h8.6m-8.6 5h8.6m-8.6 5h8.6" stroke="currentColor" stroke-width="1.2" stroke-linecap="round"/><circle cx="4.1" cy="5" r="1"/><circle cx="4.1" cy="10" r="1"/><circle cx="4.1" cy="15" r="1"/></symbol>
  <symbol id="c-view-slide" viewBox="0 0 20 20"><rect x="3" y="4.5" width="14" height="11" rx="1.2" fill="none" stroke="currentColor" stroke-width="1.2"/><path d="M7.5 5v10M8.2 8h7" fill="none" stroke="currentColor" stroke-width="1.1"/></symbol>
  <symbol id="c-notes" viewBox="0 0 20 20"><rect x="3.1" y="4.2" width="13.8" height="11.6" rx="1.2" fill="none" stroke="currentColor" stroke-width="1.2"/><path d="M6 8h8m-8 3.5h5.5" fill="none" stroke="currentColor" stroke-width="1.2" stroke-linecap="round"/></symbol>
  <symbol id="c-grid" viewBox="0 0 20 20"><path d="M3.5 4.6h5.2v4H3.5zm7.8 0h5.2v4h-5.2zm-7.8 6.8h5.2v4H3.5zm7.8 0h5.2v4h-5.2z" fill="none" stroke="currentColor" stroke-width="1.1" stroke-linejoin="round"/></symbol>
  <symbol id="c-present" viewBox="0 0 20 20"><rect x="3.2" y="4.8" width="13.6" height="10.4" rx="1.2" fill="none" stroke="currentColor" stroke-width="1.2"/><path d="m8.6 7.4 4 2.6-4 2.6z"/></symbol>
  <symbol id="c-share" viewBox="0 0 20 20"><path d="M8.1 7.1H5.4a1.3 1.3 0 0 0-1.3 1.3v6.1a1.3 1.3 0 0 0 1.3 1.3h8.7a1.3 1.3 0 0 0 1.3-1.3v-3.3M8.2 11.4c.8-3.4 2.5-5.1 6.9-5.1m-2.7-2.6 2.8 2.6-2.8 2.8" fill="none" stroke="currentColor" stroke-width="1.3" stroke-linecap="round" stroke-linejoin="round"/></symbol>
  <symbol id="c-fit" viewBox="0 0 20 20"><path d="M3.8 8V3.8H8m4 0h4.2V8m0 4v4.2H12m-4 0H3.8V12" fill="none" stroke="currentColor" stroke-width="1.2" stroke-linecap="round" stroke-linejoin="round"/></symbol>
  <symbol id="c-plus" viewBox="0 0 20 20"><path d="M10 4v12M4 10h12" stroke="currentColor" stroke-width="1.3" stroke-linecap="round"/></symbol>
  <symbol id="c-minus" viewBox="0 0 20 20"><path d="M4 10h12" stroke="currentColor" stroke-width="1.3" stroke-linecap="round"/></symbol>
  <symbol id="c-up" viewBox="0 0 20 20"><path d="M10 16V4m-4.5 4.5L10 4l4.5 4.5" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round"/></symbol>
  <symbol id="c-refresh" viewBox="0 0 20 20"><path d="M15.7 7.8a6 6 0 1 0 .1 4.5M15.9 4v4h-4" fill="none" stroke="currentColor" stroke-width="1.3" stroke-linecap="round" stroke-linejoin="round"/></symbol>
</svg>`;

const MARKUP = `${SYMBOLS}
<div class="collab__win" aria-label="Opensteer collaboration demo">
  <div class="collab__bar" aria-label="Opensteer app tabs">
    <span class="collab__traffic" aria-hidden="true"><i></i><i></i><i></i></span>
    <span class="collab__brand">Opensteer</span>
    <span class="collab__tab"><svg class="c-icon" aria-hidden="true"><use href="#c-chrome"/></svg><span>Chrome<span class="collab__tab-ctx"> · Retail Link</span></span></span>
    <span class="collab__tab"><svg class="c-icon" aria-hidden="true"><use href="#c-excel"/></svg><span>Excel<span class="collab__tab-ctx"> · Forecast.xlsx</span></span></span>
    <span class="collab__tab" aria-current="true"><svg class="c-icon" aria-hidden="true"><use href="#c-ppt"/></svg><span>PowerPoint<span class="collab__tab-ctx"> · Q4 Board Deck.pptx</span></span></span>
    <span class="collab__tab"><svg class="c-icon collab__phone-icon" aria-hidden="true"><use href="#c-phone"/></svg>iPhone<i class="collab__live-dot" aria-label="Connected"></i></span>
    <svg class="c-icon collab__add" aria-hidden="true"><use href="#c-plus"/></svg>
    <svg class="c-icon collab__monitor" aria-hidden="true"><use href="#c-monitor"/></svg>
  </div>

  <div class="collab__split">
    <div class="collab__ppt" aria-label="PowerPoint">
      <div class="collab__office-head">
        <svg class="c-icon collab__office-brand" data-part="office-brand" aria-hidden="true"><use href="#c-ppt"/></svg>
        <span class="collab__office-file">Q4 Board Deck.pptx</span>
        <span class="collab__save-state"><span aria-hidden="true">·</span> Saved <svg class="c-icon" aria-hidden="true"><use href="#c-cloud-check"/></svg></span>
        <span class="collab__search" aria-hidden="true"><svg class="c-icon"><use href="#c-search"/></svg>Search</span>
        <div class="collab__coauthors" aria-label="PowerPoint profile">
          <span class="collab__avatar" role="img" aria-label="Your profile">Y</span>
        </div>
        <span class="collab__share" aria-hidden="true"><svg class="c-icon"><use href="#c-share"/></svg><span class="collab__share-lbl">Share</span></span>
      </div>
      <div class="collab__rtabs" aria-label="PowerPoint ribbon tabs">
        <span>File</span><span aria-current="true">Home</span><span>Insert</span><span>Design</span><span>Transitions</span><span>Animations</span><span class="c-wide-tab">Slide Show</span><span class="c-wide-tab">Review</span><span class="c-wide-tab">View</span>
      </div>
      <div class="collab__ribbon" aria-hidden="true">
        <div class="collab__rgroup">
          <span class="collab__cmd collab__sec-tool"><svg class="c-icon"><use href="#c-undo"/></svg></span>
          <span class="collab__cmd"><svg class="c-icon"><use href="#c-clipboard"/></svg><span class="collab__rlabel">Paste</span><svg class="c-icon c-chev"><use href="#c-chev"/></svg></span>
        </div>
        <div class="collab__rgroup">
          <span class="collab__picker">Aptos <svg class="c-icon c-chev"><use href="#c-chev"/></svg></span>
          <span class="collab__picker collab__picker--size">14 <svg class="c-icon c-chev"><use href="#c-chev"/></svg></span>
          <span class="collab__ttool collab__ttool--b">B</span><span class="collab__ttool collab__ttool--i">I</span><span class="collab__ttool collab__ttool--u">U</span>
        </div>
        <div class="collab__rgroup">
          <svg class="c-icon collab__tlist"><use href="#c-list"/></svg>
          <span class="collab__cmd"><svg class="c-icon"><use href="#c-align"/></svg><svg class="c-icon c-chev"><use href="#c-chev"/></svg></span>
        </div>
        <div class="collab__rgroup">
          <span class="collab__cmd"><svg class="c-icon"><use href="#c-bars"/></svg><span class="collab__rlabel">Chart</span></span>
          <span class="collab__cmd"><svg class="c-icon"><use href="#c-shapes"/></svg><span class="collab__rlabel">Shapes</span></span>
        </div>
        <svg class="c-icon collab__rend"><use href="#c-more"/></svg>
      </div>

      <div class="collab__editor">
        <div class="collab__filmstrip" aria-label="Slide thumbnails">
          <div class="collab__thumb" aria-label="Slide 1, Q4 Business Review">
            <span class="collab__thumb-num" aria-hidden="true">1</span>
            <svg viewBox="0 0 160 90" aria-hidden="true">
              <rect width="160" height="90" fill="#f8fafb"/>
              <path d="M113 0h47v90H98z" fill="#153b51"/><path d="M136 0h24v90h-40z" fill="#246688"/>
              <path d="M13 24h13" stroke="#498ba5" stroke-width="2.6"/>
              <text x="13" y="39" fill="#153849" font-size="11" font-weight="700">Q4 Business</text>
              <text x="13" y="51" fill="#153849" font-size="11" font-weight="700">Review</text>
              <text x="13" y="67" fill="#526b79" font-size="6.4">Board of directors</text>
            </svg>
          </div>
          <div class="collab__thumb" aria-label="Slide 2, Quarter at a glance">
            <span class="collab__thumb-num" aria-hidden="true">2</span>
            <svg viewBox="0 0 160 90" aria-hidden="true">
              <text x="12" y="21" fill="#153849" font-size="10.5" font-weight="700">Quarter at a glance</text>
              <path d="M12 28h135M12 73h135" stroke="#d1dfe5"/>
              <g fill="#226384" font-size="11.4" font-weight="700"><text x="12" y="48">$11.6M</text><text x="65" y="48">+12%</text><text x="111" y="48">24%</text></g>
              <g fill="#526b79" font-size="6.5"><text x="12" y="60">Revenue</text><text x="65" y="60">Year over year</text><text x="111" y="60">Margin</text></g>
              <path d="M57 37v26m46-26v26" stroke="#e4ebef"/>
            </svg>
          </div>
          <div class="collab__thumb" aria-label="Slide 3, Operating margin">
            <span class="collab__thumb-num" aria-hidden="true">3</span>
            <svg viewBox="0 0 160 90" aria-hidden="true">
              <text x="12" y="21" fill="#153849" font-size="10.5" font-weight="700">Operating margin</text>
              <path d="M17 39h125M17 51h125M17 63h125" stroke="#d1dfe5"/>
              <path d="m24 62 36-12 36 4 37-17v26H24z" fill="#dcebf1"/>
              <path d="m24 62 36-12 36 4 37-17" fill="none" stroke="#226384" stroke-width="2"/>
              <g fill="#226384"><circle cx="24" cy="62" r="2"/><circle cx="60" cy="50" r="2"/><circle cx="96" cy="54" r="2"/><circle cx="133" cy="37" r="2"/></g>
              <g fill="#526b79" font-size="6.5"><text x="20" y="77">Q1</text><text x="56" y="77">Q2</text><text x="92" y="77">Q3</text><text x="129" y="77">Q4</text></g>
            </svg>
          </div>
          <div class="collab__thumb" aria-label="Slide 4, Revenue by region" aria-current="true">
            <span class="collab__thumb-num" aria-hidden="true">4</span>
            <svg viewBox="0 0 160 90" aria-hidden="true">
              <text x="10" y="12" fill="#446376" font-size="4.5" letter-spacing=".3">FINANCIAL PERFORMANCE</text>
              <path d="M10 15h140M10 81h140" stroke="#dce5e9"/>
              <text x="10" y="28" fill="#153849" font-size="11" font-weight="700">Revenue by region</text>
              <text x="10" y="49" fill="#153849" font-size="11" font-weight="700">$11.6M</text>
              <g data-part="mini-bullets" fill="#8498a2" font-size="3.2">
                <text x="12" y="56"></text><text x="12" y="63"></text><text x="12" y="70"></text>
              </g>
              <g data-part="mini-chart" transform="translate(71.2 30.6) scale(.25)"><use href="#c-chart-art"/></g>
            </svg>
          </div>
        </div>

        <div class="collab__canvas">
          <div class="collab__paper" data-part="slide">
            <header class="collab__paper-head">
              <div class="collab__paper-kicker"><span>Financial performance</span><span>Q4 board review</span></div>
              <h3>Revenue by region</h3>
            </header>
            <div class="collab__notes">
              <div class="collab__kpi">$11.6M <span>+12% YoY</span></div>
              <div class="collab__kpi-label">Total Q4 net revenue</div>
              <ul class="collab__bullets">
                <li><span role="textbox" aria-label="Slide bullet 1" contenteditable="plaintext-only" spellcheck="false">West led at $4.2M, up 31%.</span></li>
                <li><span role="textbox" aria-label="Slide bullet 2" contenteditable="plaintext-only" spellcheck="false">East held steady at $3.1M.</span></li>
                <li><span role="textbox" aria-label="Slide bullet 3" contenteditable="plaintext-only" spellcheck="false">Central is flat heading into Q1.</span></li>
              </ul>
            </div>
            <div class="collab__chart" data-part="chart" role="group" tabindex="0" aria-label="Q4 net revenue chart. Drag or use the arrow keys to move it." data-owner="agent">
              <svg class="collab__chart-fig" viewBox="0 0 320 182" role="img" aria-label="Central $2.4M, East $3.1M, South $1.9M, West $4.2M">
                <g id="c-chart-art">
                  <g class="collab__chart-grid">
                    <path d="M42 30H309 M42 55H309 M42 80H309 M42 105H309 M42 130H309"/>
                    <path class="collab__baseline" d="M42 155H309"/>
                  </g>
                  <g class="collab__chart-text">
                    <text class="collab__chart-title" x="160" y="19" text-anchor="middle">Q4 net revenue</text>
                    <g text-anchor="end">
                      <text x="35" y="34">$5M</text><text x="35" y="59">$4M</text><text x="35" y="84">$3M</text>
                      <text x="35" y="109">$2M</text><text x="35" y="134">$1M</text><text x="35" y="159">$0</text>
                    </g>
                    <g text-anchor="middle">
                      <text x="75" y="172">Central</text><text x="141" y="172">East</text>
                      <text x="207" y="172">South</text><text x="273" y="172">West</text>
                    </g>
                  </g>
                  <rect class="collab__bar-rect" data-region="central" x="58" y="95" width="34" height="60"/>
                  <rect class="collab__bar-rect" data-region="east" x="124" y="77.5" width="34" height="77.5"/>
                  <rect class="collab__bar-rect" data-region="south" x="190" y="107.5" width="34" height="47.5"/>
                  <rect class="collab__bar-rect" data-region="west" x="256" y="50" width="34" height="105"/>
                  <g class="collab__chart-labels" text-anchor="middle">
                    <text x="75" y="89">$2.4M</text><text x="141" y="71.5">$3.1M</text>
                    <text x="207" y="101.5">$1.9M</text><text x="273" y="44">$4.2M</text>
                  </g>
                  <g data-part="west-callout" display="none" aria-hidden="true">
                    <path d="M295 25v14l-7 8" fill="none" stroke="#a33c17" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"/>
                    <rect x="247" y="4" width="52" height="23" rx="4" fill="#a33c17"/>
                    <text class="collab__chart-text collab__callout-text" x="273" y="20" text-anchor="middle">+31%</text>
                  </g>
                </g>
              </svg>
              <div class="collab__handles" aria-hidden="true">
                <i style="left:0;top:0"></i><i style="left:50%;top:0"></i><i style="left:100%;top:0"></i>
                <i style="left:0;top:50%"></i><i style="left:100%;top:50%"></i>
                <i style="left:0;top:100%"></i><i style="left:50%;top:100%"></i><i style="left:100%;top:100%"></i>
                <span class="collab__rotate"><svg class="c-icon"><use href="#c-refresh"/></svg></span>
              </div>
            </div>
            <i class="collab__guide collab__guide--x" data-part="guide-x" aria-hidden="true" hidden></i>
            <i class="collab__guide collab__guide--y" data-part="guide-y" aria-hidden="true" hidden></i>
            <footer class="collab__paper-foot"><span>Q4 Board Deck</span><span>04</span></footer>
            <span class="collab__caret" data-part="caret" aria-hidden="true" hidden></span>
            <div class="collab__acur collab__acur--you" data-part="you-pointer" aria-hidden="true">
              <svg class="collab__acur-ptr" viewBox="0 0 16 18"><path d="M2 2 2 15.2 5.6 11.9 8.1 17.3 10.4 16.3 8 11 13 10.7Z" fill="currentColor" stroke="#fff" stroke-linejoin="round" stroke-width="1.5"/></svg>
              <span class="collab__acur-name">You</span>
            </div>
            <div class="collab__acur collab__acur--agent" data-part="agent-pointer" aria-hidden="true">
              <i class="collab__ring"></i>
              <svg class="collab__acur-ptr" viewBox="0 0 16 18"><path d="M2 2 2 15.2 5.6 11.9 8.1 17.3 10.4 16.3 8 11 13 10.7Z" fill="currentColor" stroke="#fff" stroke-linejoin="round" stroke-width="1.5"/></svg>
              <span class="collab__acur-name"><svg class="c-icon" aria-hidden="true"><use href="#c-claude"/></svg><span>Claude</span><span class="collab__acur-act" data-part="cursor-action" hidden></span></span>
            </div>
          </div>
        </div>
      </div>

      <div class="collab__status" aria-label="PowerPoint status">
        <span>Slide 4 of 12</span><span>English (US)</span>
        <span class="collab__views">
          <span class="collab__notes-btn"><svg class="c-icon" aria-hidden="true"><use href="#c-notes"/></svg>Notes</span>
          <span class="collab__view-cur" title="Normal view"><svg class="c-icon" aria-hidden="true"><use href="#c-view-slide"/></svg></span>
          <span class="collab__vextra" title="Slide sorter"><svg class="c-icon" aria-hidden="true"><use href="#c-grid"/></svg></span>
          <span class="collab__vextra" title="Slide show"><svg class="c-icon" aria-hidden="true"><use href="#c-present"/></svg></span>
        </span>
        <span class="collab__zoom" aria-label="Zoom 84%">
          <svg class="c-icon" aria-hidden="true"><use href="#c-minus"/></svg><span class="collab__zoom-track" aria-hidden="true"><i></i></span>
          <svg class="c-icon" aria-hidden="true"><use href="#c-plus"/></svg><span>84%</span>
        </span>
        <svg class="c-icon collab__fit" aria-hidden="true"><use href="#c-fit"/></svg>
      </div>
    </div>

    <aside class="collab__thread" aria-label="Opensteer task thread">
      <header class="collab__thead">
        <div class="collab__ttitle">
          <span class="collab__tmark"><svg class="c-icon" aria-hidden="true"><use href="#c-claude"/></svg></span>
          <strong>Q4 Board Deck</strong>
          <svg class="c-icon c-chev" aria-hidden="true"><use href="#c-chev"/></svg>
          <button class="collab__reset" data-part="reset" type="button" hidden>Reset</button>
        </div>
        <div class="collab__tmeta">
          <span class="collab__tengine">Claude</span>
          <span class="collab__tstatus"><i class="collab__live-dot"></i>Working</span>
          <span class="collab__taccess" title="Auto access">Auto</span>
        </div>
      </header>
      <div class="collab__flow" data-part="log" role="log" aria-label="Task activity" aria-live="polite">
        <p class="collab__msg collab__msg--you">Add the regional revenue chart to Slide 4.</p>
        <p class="collab__tool"><svg class="c-icon" aria-hidden="true"><use href="#c-excel"/></svg><span>Read Forecast.xlsx <small>· Q4_Regional</small></span></p>
        <p class="collab__tool"><svg class="c-icon" aria-hidden="true"><use href="#c-ppt"/></svg><span>Inserted column chart <small>on Slide 4</small></span></p>
        <p class="collab__msg">Chart’s in from Forecast.xlsx. I’ll keep formatting while you finish the bullets.</p>
      </div>
      <form class="collab__composer" data-part="composer">
        <div class="collab__sugg" data-part="suggestions" hidden>
          <button type="button" data-prompt="Make West orange" aria-label="Make West orange">West orange</button>
          <button type="button" data-prompt="Add +31% callout on West" aria-label="Add +31% callout">+31% callout</button>
        </div>
        <div class="collab__cbox">
          <input class="collab__prompt" data-part="prompt" aria-label="Message Claude" maxlength="160" autocomplete="off" spellcheck="false" value="Make West orange" placeholder="Reply to Claude…">
          <div class="collab__cbar">
            <svg class="c-icon collab__cadd" aria-hidden="true"><use href="#c-plus"/></svg>
            <span class="collab__cctx" aria-label="Model: Claude Opus 4.6"><svg class="c-icon" aria-hidden="true"><use href="#c-claude"/></svg><span>Claude<span class="collab__mver"> Opus 4.6</span></span><svg class="c-icon c-chev" aria-hidden="true"><use href="#c-chev"/></svg></span>
            <button class="collab__send" data-part="send" type="submit" title="Send" aria-label="Send"><svg class="c-icon" aria-hidden="true"><use href="#c-up"/></svg></button>
          </div>
        </div>
      </form>
    </aside>
  </div>
</div>`;

const COLORS: Record<string, string> = {
  orange: "#d86327",
  blue: "#236487",
  green: "#3b8258",
  red: "#be4045",
  purple: "#7657a6",
  teal: "#257c80",
  gray: "#727d87",
  grey: "#727d87",
};

const DIRECTIONS: Record<string, readonly [number, number]> = {
  ArrowLeft: [-1, 0],
  ArrowRight: [1, 0],
  ArrowUp: [0, -1],
  ArrowDown: [0, 1],
};

function part<T extends Element>(root: HTMLElement, name: string): T {
  const el = root.querySelector<T>(`[data-part="${name}"]`);
  if (!el) throw new Error(`Missing collaborate part: ${name}`);
  return el;
}

export function mountCollaborate(root: HTMLElement): void {
  root.innerHTML = MARKUP;

  const slide = part<HTMLElement>(root, "slide");
  const bullets = [...slide.querySelectorAll<HTMLElement>("[contenteditable]")];
  const initialBullets = bullets.map((bullet) => bullet.textContent ?? "");
  const miniBullets = [...root.querySelectorAll<SVGTextElement>('[data-part="mini-bullets"] text')];
  const chart = part<HTMLElement>(root, "chart");
  const chartFig = chart.querySelector<SVGSVGElement>(".collab__chart-fig");
  const miniChart = part<SVGGElement>(root, "mini-chart");
  const officeBrand = part<SVGSVGElement>(root, "office-brand");
  const bars = [...chart.querySelectorAll<SVGRectElement>("[data-region]")];
  const west = bars.find((bar) => bar.dataset["region"] === "west");
  const callout = part<SVGGElement>(root, "west-callout");
  const guideX = part<HTMLElement>(root, "guide-x");
  const guideY = part<HTMLElement>(root, "guide-y");
  const you = part<HTMLElement>(root, "you-pointer");
  const agent = part<HTMLElement>(root, "agent-pointer");
  const caret = part<HTMLElement>(root, "caret");
  const ring = agent.querySelector<HTMLElement>(".collab__ring");
  const action = part<HTMLElement>(root, "cursor-action");
  const log = part<HTMLElement>(root, "log");
  const initialLogLength = log.children.length;
  const form = part<HTMLFormElement>(root, "composer");
  const prompt = part<HTMLInputElement>(root, "prompt");
  const suggestions = part<HTMLElement>(root, "suggestions");
  const send = part<HTMLButtonElement>(root, "send");
  const reset = part<HTMLButtonElement>(root, "reset");

  const motion = window.matchMedia("(prefers-reduced-motion: reduce)");
  const initialPrompt = prompt.defaultValue;
  const followupPrompt = "Add +31% callout on West";
  const initialPosition = { x: 44.5, y: 34 };

  let chartPosition = { ...initialPosition };
  let drag: {
    id: number;
    clientX: number;
    clientY: number;
    x: number;
    y: number;
    moved: boolean;
    bounds: DOMRect;
    chartW: number;
    chartH: number;
  } | null = null;
  let userHover = false;
  let hoverRaf = 0;
  let pendingHover: { clientX: number; clientY: number } | null = null;
  let dragRaf = 0;
  let pendingDrag: { clientX: number; clientY: number; altKey: boolean } | null = null;
  const labelDims = new WeakMap<HTMLElement, { w: number; h: number }>();
  let agentTarget: { element: Element; x: number; y: number } | null = null;
  let activeCommand: string | null = null;
  let commandTimer = 0;
  let alignTimer = 0;
  let alignPending = false;

  const clamp = (value: number, min: number, max: number): number =>
    Math.max(min, Math.min(value, max));
  const glideTime = (): number => (motion.matches ? 20 : 480);

  function measureLabel(pointer: HTMLElement): { w: number; h: number } | null {
    const label = pointer.querySelector<HTMLElement>(".collab__acur-name");
    if (!label) return null;
    const cached = labelDims.get(pointer);
    if (cached && pointer === you) return cached;
    const dims = { w: label.offsetWidth, h: label.offsetHeight };
    labelDims.set(pointer, dims);
    return dims;
  }

  function placePointer(
    pointer: HTMLElement,
    clientX: number,
    clientY: number,
    existingBounds?: DOMRect,
  ): void {
    const bounds = existingBounds ?? slide.getBoundingClientRect();
    if (!bounds.width || !bounds.height) return;

    const dims = measureLabel(pointer);
    const x = clamp(clientX - bounds.left, 2, bounds.width - 15);
    const y = clamp(clientY - bounds.top, 2, bounds.height - 18);
    if (dims) {
      pointer.classList.toggle("collab__acur--flip-x", x + 11 + dims.w > bounds.width - 2);
      pointer.classList.toggle("collab__acur--flip-y", y + 15 + dims.h > bounds.height - 2);
    }
    pointer.style.setProperty("--tip-x", `${x}px`);
    pointer.style.setProperty("--tip-y", `${y}px`);
    pointer.classList.add("collab__acur--on");
    if (pointer === you) slide.classList.add("is-custom-cursor");
  }

  function positionAgent(): void {
    if (!agentTarget) return;
    const { element, x, y } = agentTarget;
    const bounds = slide.getBoundingClientRect();
    const rect = element.getBoundingClientRect();
    placePointer(agent, rect.left + rect.width * x, rect.top + rect.height * y, bounds);
  }

  function aimAgent(element: Element, x: number, y: number, label = "", animate = true): void {
    agent.classList.toggle("collab__acur--moving", animate);
    action.textContent = label;
    action.hidden = !label;
    labelDims.delete(agent);
    agentTarget = { element, x, y };
    positionAgent();
  }

  function clickAtTip(): void {
    if (!ring) return;
    ring.animate(
      [
        { opacity: 0.92, transform: "scale(0.28)" },
        { opacity: 0, transform: "scale(1.8)" },
      ],
      { duration: 460, easing: "ease-out" },
    );
  }

  function parkAgent(): void {
    aimAgent(chart, 0.11, 0, "", false);
  }

  function positionCaret(): void {
    const active = document.activeElement as HTMLElement | null;
    const selected = active && bullets.includes(active) ? active : null;
    const bullet = selected ?? bullets[2];
    if (!bullet) return;
    const selection = document.getSelection();
    const range = document.createRange();
    if (
      selected &&
      selection?.rangeCount &&
      selection.focusNode &&
      bullet.contains(selection.focusNode)
    ) {
      range.setStart(selection.focusNode, selection.focusOffset);
    } else if (bullet.firstChild?.nodeType === Node.TEXT_NODE) {
      const len = bullet.firstChild.textContent?.length ?? 0;
      range.setStart(bullet.firstChild, Math.min(selected ? len : 15, len));
    } else {
      range.selectNodeContents(bullet);
    }
    range.collapse(false);
    let rect = range.getBoundingClientRect();
    if (!rect.height) rect = bullet.getBoundingClientRect();
    const atEnd = rect.left;
    const bounds = slide.getBoundingClientRect();

    caret.hidden = Boolean(selected) || userHover;
    caret.style.left = `${atEnd - bounds.left + 1}px`;
    caret.style.top = `${rect.top - bounds.top}px`;
    caret.style.height = `${rect.height}px`;
    placePointer(you, atEnd + 4, rect.top + rect.height * 0.6);
  }

  function syncBullet(index: number): void {
    const bullet = bullets[index];
    const target = miniBullets[index];
    if (!bullet || !target) return;
    const text = (bullet.textContent ?? "").trim();
    target.textContent = `• ${text.length > 30 ? `${text.slice(0, 29)}…` : text}`;
  }

  function setChartPosition(x: number, y: number): void {
    chartPosition = { x, y };
    chart.style.setProperty("--chart-x", `${x}%`);
    chart.style.setProperty("--chart-y", `${y}%`);
    miniChart.setAttribute("transform", `translate(${x * 1.6} ${y * 0.9}) scale(.25)`);
    if (activeCommand) positionAgent();
  }

  function hideGuides(): void {
    guideX.hidden = true;
    guideY.hidden = true;
  }

  function moveChart(
    x: number,
    y: number,
    snap: boolean,
    existingBounds?: DOMRect,
    chartW?: number,
    chartH?: number,
  ): void {
    const bounds = existingBounds ?? slide.getBoundingClientRect();
    if (!bounds.width || !bounds.height) return;
    const w = chartW ?? chart.offsetWidth;
    const h = chartH ?? chart.offsetHeight;
    const maxX = 97 - (w / bounds.width) * 100;
    const maxY = 91 - (h / bounds.height) * 100;
    let nextX = clamp(x, 41, maxX);
    let nextY = clamp(y, 30, maxY);
    const snapTo = (value: number, targets: readonly number[], size: number): number | undefined =>
      targets.find((target) => (Math.abs(target - value) * size) / 100 < 4);

    const alignX = snap ? snapTo(nextX, [44.5, 46.5], bounds.width) : undefined;
    const alignY = snap ? snapTo(nextY, [32.5, 36.5, 39], bounds.height) : undefined;
    guideX.hidden = alignX === undefined;
    guideY.hidden = alignY === undefined;
    if (alignX !== undefined) {
      nextX = alignX;
      guideX.style.setProperty("--guide-x", `${nextX}%`);
    }
    if (alignY !== undefined) {
      nextY = alignY;
      guideY.style.setProperty("--guide-y", `${nextY}%`);
    }
    setChartPosition(nextX, nextY);
  }

  function markModified(): void {
    reset.hidden = false;
  }

  function revealLatest(): void {
    log.scrollTop = log.scrollHeight;
  }

  function addMessage(text: string, className: string): HTMLParagraphElement {
    const entry = document.createElement("p");
    entry.className = className;
    entry.textContent = text;
    log.append(entry);
    revealLatest();
    return entry;
  }

  function addToolStep(text: string): HTMLSpanElement {
    const step = addMessage("", "collab__tool");
    const officeMark = officeBrand.cloneNode(true) as SVGSVGElement;
    officeMark.classList.remove("collab__office-brand");
    officeMark.removeAttribute("data-part");
    const label = document.createElement("span");
    label.textContent = text;
    step.append(officeMark, label);
    revealLatest();
    return label;
  }

  function scheduleAlignment(): void {
    window.clearTimeout(alignTimer);
    if (!alignPending || drag || activeCommand) return;

    aimAgent(chart, 0.11, 0, "Aligning");
    alignTimer = window.setTimeout(() => {
      alignPending = false;
      chart.dataset["owner"] = "agent";
      aimAgent(chart, 0.11, 0);
      addToolStep("Kept your chart alignment");
    }, glideTime());
  }

  slide.addEventListener("pointermove", (event) => {
    const active = document.activeElement as HTMLElement | null;
    if (event.pointerType !== "mouse" || drag || (active && bullets.includes(active))) return;
    userHover = true;
    pendingHover = { clientX: event.clientX, clientY: event.clientY };
    if (!hoverRaf) {
      hoverRaf = requestAnimationFrame(() => {
        hoverRaf = 0;
        if (!pendingHover || drag || !userHover) return;
        const { clientX, clientY } = pendingHover;
        pendingHover = null;
        caret.hidden = true;
        placePointer(you, clientX, clientY);
      });
    }
  });

  slide.addEventListener("pointerleave", () => {
    userHover = false;
    pendingHover = null;
    if (!drag) positionCaret();
  });

  chart.addEventListener("pointerdown", (event) => {
    if (!event.isPrimary || event.button !== 0) return;
    event.preventDefault();
    window.clearTimeout(alignTimer);
    const bounds = slide.getBoundingClientRect();
    const chartW = chart.offsetWidth;
    const chartH = chart.offsetHeight;
    chart.focus({ preventScroll: true });
    chart.dataset["owner"] = "you";
    chart.dataset["dragging"] = "";
    drag = {
      id: event.pointerId,
      clientX: event.clientX,
      clientY: event.clientY,
      ...chartPosition,
      moved: false,
      bounds,
      chartW,
      chartH,
    };
    chart.setPointerCapture(event.pointerId);
    caret.hidden = true;
    placePointer(you, event.clientX, event.clientY, bounds);
  });

  function flushDrag(): void {
    if (!pendingDrag || !drag) return;
    const { clientX, clientY, altKey } = pendingDrag;
    pendingDrag = null;
    const dx = clientX - drag.clientX;
    const dy = clientY - drag.clientY;
    if (!drag.moved && Math.hypot(dx, dy) < 3) return;
    drag.moved = true;
    // Reuse bounds captured at pointerdown so dragging performs zero read-after-write reflows.
    moveChart(
      drag.x + (dx / drag.bounds.width) * 100,
      drag.y + (dy / drag.bounds.height) * 100,
      !altKey,
      drag.bounds,
      drag.chartW,
      drag.chartH,
    );
    placePointer(you, clientX, clientY, drag.bounds);
  }

  chart.addEventListener("pointermove", (event) => {
    if (drag?.id !== event.pointerId) return;
    pendingDrag = { clientX: event.clientX, clientY: event.clientY, altKey: event.altKey };
    if (!dragRaf) {
      dragRaf = requestAnimationFrame(() => {
        dragRaf = 0;
        flushDrag();
      });
    }
  });

  function releaseChart(event: PointerEvent): void {
    if (drag?.id !== event.pointerId) return;
    cancelAnimationFrame(dragRaf);
    dragRaf = 0;
    if (event.type === "pointerup") flushDrag();
    pendingDrag = null;
    alignPending = alignPending || drag.moved;
    drag = null;
    if (chart.hasPointerCapture(event.pointerId)) chart.releasePointerCapture(event.pointerId);
    delete chart.dataset["dragging"];
    hideGuides();
    userHover = false;
    positionCaret();
    if (alignPending) markModified();
    scheduleAlignment();
  }
  for (const eventName of ["pointerup", "pointercancel", "lostpointercapture"] as const) {
    chart.addEventListener(eventName, releaseChart);
  }

  chart.addEventListener("keydown", (event) => {
    const direction = DIRECTIONS[event.key];
    if (!direction || drag) return;
    event.preventDefault();
    const amount = event.shiftKey ? 2 : 0.65;
    chart.dataset["owner"] = "you";
    moveChart(
      chartPosition.x + direction[0] * amount,
      chartPosition.y + direction[1] * amount,
      false,
    );
    markModified();
    alignPending = true;
    scheduleAlignment();
  });

  bullets.forEach((bullet, index) => {
    bullet.addEventListener("focus", () => requestAnimationFrame(positionCaret));
    bullet.addEventListener("input", () => {
      syncBullet(index);
      markModified();
      positionCaret();
    });
    bullet.addEventListener("keydown", (event) => {
      if (event.key === "Enter" && !event.isComposing) {
        event.preventDefault();
        bullets[index + 1]?.focus();
      }
    });
    bullet.addEventListener("blur", () => requestAnimationFrame(positionCaret));
  });

  document.addEventListener("selectionchange", () => {
    const active = document.activeElement as HTMLElement | null;
    if (active && bullets.includes(active)) positionCaret();
  });

  function updateComposer(): void {
    const hasPrompt = Boolean(prompt.value.trim());
    send.disabled = Boolean(activeCommand) || !hasPrompt;
    suggestions.hidden = hasPrompt || Boolean(activeCommand);
  }
  prompt.addEventListener("input", updateComposer);
  suggestions.addEventListener("click", (event) => {
    const suggestion = (event.target as Element).closest<HTMLElement>("[data-prompt]");
    if (!suggestion) return;
    prompt.value = suggestion.dataset["prompt"] ?? "";
    prompt.focus({ preventScroll: true });
    updateComposer();
  });

  form.addEventListener("submit", (event) => {
    event.preventDefault();
    const message = prompt.value.trim();
    if (!message || activeCommand) return;

    const command = message.toLowerCase();
    const isCallout =
      /\bcallout\b/.test(command) &&
      /\+?31\s*%/.test(command) &&
      !/\b(central|east|south)\b/.test(command);
    const region = command.match(/\b(central|east|south|west)\b/)?.[0];
    const color = command.match(/\b(orange|blue|green|red|purple|teal|gray|grey)\b/)?.[0];
    const bar = isCallout ? west : bars.find((item) => item.dataset["region"] === region);

    addMessage(message, "collab__msg collab__msg--you");
    prompt.value = "";
    markModified();
    if (!isCallout && (!bar || !color)) {
      addMessage("Try “Make West orange” or “Add +31% callout on West.”", "collab__msg");
      updateComposer();
      return;
    }
    if (!bar) return;

    window.clearTimeout(alignTimer);
    window.clearTimeout(commandTimer);
    activeCommand = message;
    updateComposer();
    const name = isCallout ? "West" : `${region![0]!.toUpperCase()}${region!.slice(1)}`;
    const step = addToolStep(
      isCallout ? "Adding a callout to West" : `Formatting ${name} in PowerPoint`,
    );
    step.parentElement?.setAttribute("aria-busy", "true");
    aimAgent(bar, isCallout ? 0.22 : 0.82, isCallout ? 0.49 : 0.34);

    commandTimer = window.setTimeout(() => {
      clickAtTip();
      if (isCallout) {
        callout.removeAttribute("display");
        chartFig?.setAttribute(
          "aria-label",
          "Central $2.4M, East $3.1M, South $1.9M, West $4.2M, with a +31% callout for West",
        );
        step.textContent = "Added +31% callout on West";
      } else if (color) {
        const fill = COLORS[color];
        if (fill) bar.style.fill = fill;
        step.textContent = `Changed ${name} fill to ${color}`;
        if (
          bar === west &&
          color === "orange" &&
          callout.hasAttribute("display") &&
          !prompt.value
        ) {
          prompt.value = followupPrompt;
        }
      }
      step.parentElement?.removeAttribute("aria-busy");
      chart.dataset["owner"] = drag ? "you" : "agent";
      activeCommand = null;
      updateComposer();
      revealLatest();
      if (alignPending) alignTimer = window.setTimeout(scheduleAlignment, glideTime());
    }, glideTime());
  });

  reset.addEventListener("click", () => {
    window.clearTimeout(alignTimer);
    window.clearTimeout(commandTimer);
    activeCommand = null;
    alignPending = false;
    const capture = drag?.id;
    drag = null;
    if (capture !== undefined && chart.hasPointerCapture(capture)) {
      chart.releasePointerCapture(capture);
    }
    delete chart.dataset["dragging"];
    hideGuides();
    setChartPosition(initialPosition.x, initialPosition.y);
    chart.dataset["owner"] = "agent";
    bullets.forEach((bullet, index) => {
      bullet.textContent = initialBullets[index] ?? "";
      syncBullet(index);
    });
    bars.forEach((bar) => bar.style.removeProperty("fill"));
    callout.setAttribute("display", "none");
    chartFig?.setAttribute("aria-label", "Central $2.4M, East $3.1M, South $1.9M, West $4.2M");
    ring?.classList.remove("is-clicking");
    while (log.children.length > initialLogLength) log.lastElementChild?.remove();
    log.scrollTop = 0;
    prompt.value = initialPrompt;
    prompt.focus({ preventScroll: true });
    reset.hidden = true;
    userHover = false;
    positionCaret();
    parkAgent();
    updateComposer();
  });

  new ResizeObserver(() => {
    labelDims.delete(you);
    labelDims.delete(agent);
    if (!drag && !userHover) positionCaret();
    positionAgent();
  }).observe(slide);

  if ("IntersectionObserver" in window) {
    new IntersectionObserver(
      (entries) => {
        root.classList.toggle("is-visible", entries[0]?.isIntersecting === true);
      },
      { threshold: 0.05 },
    ).observe(root);
  } else {
    root.classList.add("is-visible");
  }

  bullets.forEach((_, index) => syncBullet(index));
  updateComposer();
  requestAnimationFrame(() => {
    parkAgent();
    positionCaret();
  });
}
