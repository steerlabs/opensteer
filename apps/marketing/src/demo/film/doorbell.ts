import "./doorbell.css";

const panels = ["glass", "glass", "glass", "panel", "panel", "panel"]
  .map((material) => `<i class="porch__${material}"></i>`)
  .join("");

// The cross sections give the rounded housing a continuous edge in the opening close-up.
const housing = Array.from(
  { length: 8 },
  (_, index) =>
    `<div class="bell__slice" style="--slice:${index}"><i class="bell__edge fl-shade"></i></div>`,
).join("");

const doorbell = `<div class="bell">${housing}<div class="bell__front"><div class="bell__face fl-shade">
  <div class="bell__glass"><i class="bell__lens"></i><i class="bell__mic"></i></div>
  <div class="bell__button"><i class="bell__led"></i><i class="bell__press"></i></div>
  <svg class="bell__mark" viewBox="0 0 53 32" fill="none" stroke="currentColor" stroke-width="2.8" stroke-linecap="round" aria-label="Ring">
    <path d="M2 23V12c0-5 4-8 8-6m5 1v16m6 0V12a6.3 6.3 0 0 1 12.6 0v11m17-9V12c0-9-13-9-13 0v4c0 9 13 9 13 0v7c0 7-8 10-12 5"/><circle cx="15" cy="2" r="1.8" fill="currentColor" stroke="none"/>
  </svg>
</div></div></div>`;

const smile = `<svg class="porch__smile" viewBox="0 0 100 40" fill="currentColor" aria-hidden="true"><path d="M3 12c24 16 55 18 79 4 4-2 6 0 3 3-20 21-62 17-83-4-2-2-1-4 1-3Zm68 0c5-5 17-6 22-3 2 4-2 15-8 19 2-5 5-13 3-15-2-2-11-1-17-1Z"/></svg>`;

const parcel = `<div class="porch__delivery">
  <div class="porch__carton">
    <div class="porch__side porch__side--left"><div class="porch__paper fl-half fl-shade"></div></div>
    <div class="porch__side porch__side--right"><div class="porch__paper fl-half fl-shade"></div></div>
    <div class="porch__front"><div class="porch__paper fl-half fl-shade"><i class="porch__tape"></i>${smile}<i class="porch__handling">↑↑</i></div></div>
    <div class="porch__lid"><div class="porch__paper fl-half fl-shade"><i class="porch__tape"></i><i class="porch__label"><b>GND</b><i></i></i></div></div>
  </div>
</div>
<div class="porch__target"><div class="porch__focus fl-half fl-shade"><i class="porch__tag">Package</i></div></div>`;

export const DOORSTEP: string = `<div class="porch">
  <div class="porch__elevation fl-coarse">
    <div class="porch__wall fl-shade"></div>
    <div class="porch__frame fl-shade"></div>
    <div class="porch__door fl-shade"><div class="porch__joinery">${panels}</div><i class="porch__lock"></i><i class="porch__lever"></i></div>
    <div class="porch__threshold fl-shade"></div>
    <div class="porch__sconce fl-shade"><i></i></div>
    <div class="porch__number fl-shade">184</div>
    <div class="porch__mount fl-shade"></div>
  </div>
  ${doorbell}
  <div class="porch__view"><svg class="porch__rays fl-half fl-shade" viewBox="0 0 130 182" aria-hidden="true">
    <defs><linearGradient id="porch-field" x2=".2" y2="1"><stop stop-color="#c5f4ff" stop-opacity=".05"/><stop offset=".72" stop-color="#b4edfa" stop-opacity=".19"/><stop offset="1" stop-color="#a3eafa" stop-opacity=".36"/></linearGradient></defs>
    <path fill="url(#porch-field)" d="M116 0 79 179Q43 185 0 182Z"/>
  </svg></div>
  <div class="porch__floor"><div class="porch__boards fl-coarse fl-shade"></div>
    <div class="porch__rug"><div class="porch__coir fl-half fl-shade"></div></div>
    <div class="porch__cast"><div class="porch__shadow fl-half fl-shade"></div></div>
    <div class="porch__scan"><div class="porch__sweep fl-half fl-shade"></div></div>
  </div>
  ${parcel}
</div>`;
