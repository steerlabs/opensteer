import "./why.css";
import { ICON } from "./icons.js";

/**
 * Side-by-side live animation for `#why`:
 * Left  — Cloud sandbox starting from zero (popup avalanche -> "Access blocked.").
 * Right — Your Mac with Opensteer (already signed in, Claude & Codex working live).
 */
export function mountWhy(root: HTMLElement): void {
  root.innerHTML = `
    <div class="why-sbs">
      <div class="why-col">
        <div class="why-lbl">
          <span class="why-lbl__name">Cloud sandbox</span>
          <span class="why-lbl__pill why-lbl__pill--bad">0 apps connected</span>
        </div>

        <div class="why-vp">
          <div class="why-sb-bg"></div>
          <div class="why-sb-bar">
            <span class="why-tl"><i></i><i></i><i></i></span>
            <span class="why-sb-tab">New task</span>
            <span class="why-sb-zero">Fresh VM</span>
          </div>

          <div class="why-sb-empty" aria-hidden="true">
            <div class="why-sb-prompt">Send October invoices…</div>
          </div>

          <div class="why-pop why-pop--signin" data-pop="0">
            <p class="why-pop__t">Sign in</p>
            <div class="why-pop__in">Email or phone</div>
            <div class="why-pop__in">Password</div>
            <div class="why-pop__blue">Next</div>
          </div>

          <div class="why-pop why-pop--connect" data-pop="1">
            <div class="why-crow">
              <span class="why-crow__l"><span class="why-crow__dot" style="background:#ea4335;">M</span>Gmail</span>
              <span class="why-crow__btn" data-role="gmail">Connect</span>
            </div>
            <div class="why-crow">
              <span class="why-crow__l"><span class="why-crow__dot" style="background:#4a154b;">#</span>Slack</span>
              <span class="why-crow__btn">Connect</span>
            </div>
            <div class="why-crow">
              <span class="why-crow__l"><span class="why-crow__dot" style="background:#0f9d58;">D</span>Drive</span>
              <span class="why-crow__btn">Connect</span>
            </div>
          </div>

          <div class="why-pop why-pop--2fa" data-pop="2">
            <p class="why-pop__t">Verification code</p>
            <p class="why-pop__sub">Sent to •••• 42</p>
            <div class="why-otp">
              <span>4</span><span>8</span><span class="is-cur" data-role="otp3"></span><span></span><span></span><span></span>
            </div>
          </div>

          <div class="why-pop why-pop--oauth" data-pop="3">
            <p class="why-pop__t">Allow access?</p>
            <p class="why-pop__sub">Read, send &amp; delete mail</p>
            <div class="why-oa-btns">
              <span class="why-oa-no">Deny</span>
              <span class="why-oa-yes">Allow</span>
            </div>
          </div>

          <div class="why-pop why-pop--cookie" data-pop="4">
            <span>Accept cookies &amp; verify browser</span>
            <span class="why-ck-btn">Accept all</span>
          </div>

          <div class="why-pop why-pop--blocked" data-pop="5">
            <span class="why-blk__ico" aria-hidden="true">
              <svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.8">
                <circle cx="8" cy="8" r="6"/><path d="M3.8 3.8l8.4 8.4"/>
              </svg>
            </span>
            <p class="why-blk__h">Access blocked.</p>
            <p class="why-blk__p">Unrecognized cloud browser. Session expired.</p>
            <div class="why-blk__btn">Try again</div>
          </div>

          <div class="why-cur" data-role="sb-cur" style="transform:translate3d(54%,66%,0)" aria-hidden="true">
            <svg viewBox="0 0 16 19"><path d="M2 2 2 15.2 5.6 11.9 8.1 17.3 10.4 16.3 8 11 13 10.7Z" fill="#18181b" stroke="#fff" stroke-width="1.5" stroke-linejoin="round"/></svg>
            <span class="why-cur__pill" style="background:#18181b;">You</span>
          </div>
        </div>

        <p class="why-cap"><strong>Connect this. Sign in to that.</strong> Then get blocked.</p>
      </div>

      <div class="why-col">
        <div class="why-lbl">
          <span class="why-lbl__name why-lbl__name--os"><span class="orb"></span>Opensteer</span>
          <span class="why-lbl__pill why-lbl__pill--good">Already signed in</span>
        </div>

        <div class="why-vp why-vp--os">
          <div class="why-os-bg"></div>
          <div class="why-os-bar">
            <span class="why-os-bar__l"><span class="orb"></span>Your Mac</span>
            <span class="why-os-bar__r"><i></i>2 agents live</span>
          </div>

          <div class="why-win1">
            <div class="why-ow-top">
              <span class="why-ow-tl"><i></i><i></i><i></i></span>
              <span class="why-ow-url">
                <span>billing.lumen.co</span>
                <span class="why-ok-tag">Signed in</span>
              </span>
            </div>
            <div class="why-ow-body">
              <div class="why-ow-h">October Invoices <span>$48,200</span></div>
              <div class="why-ow-row"><span>Halcyon Labs</span><b>Ready</b></div>
              <div class="why-ow-row is-hi"><span>Brightline Health</span><b data-role="os-inv">Filling…</b></div>
              <div class="why-ow-row"><span>Kestrel Robotics</span><b>Ready</b></div>
            </div>
          </div>

          <div class="why-win2">
            <div class="why-ow-top">
              <span class="why-ow-tl"><i></i><i></i><i></i></span>
              <span>Q3_Board_Deck.pptx</span>
            </div>
            <div class="why-pp">
              <div class="why-pp__t">Regional Q3 <span>+31% West</span></div>
              <div class="why-pp__bars">
                <div class="why-pp__bar" style="transform:scaleY(0.44)"></div>
                <div class="why-pp__bar" style="transform:scaleY(0.6)"></div>
                <div class="why-pp__bar is-hi" data-role="os-west" style="transform:scaleY(0.84)"></div>
                <div class="why-pp__bar" style="transform:scaleY(0.52)"></div>
              </div>
            </div>
          </div>

          <div class="why-dock" aria-hidden="true">
            <span class="sq">${ICON.chrome()}</span>
            <span class="sq">${ICON.powerpoint()}</span>
            <span class="sq">${ICON.excel()}</span>
            <span class="sq">${ICON.iphone()}</span>
          </div>

          <div class="why-cur" data-role="os-cur1" style="transform:translate3d(23%,47%,0)" aria-hidden="true">
            <svg viewBox="0 0 16 19"><path d="M2 2 2 15.2 5.6 11.9 8.1 17.3 10.4 16.3 8 11 13 10.7Z" fill="#d97757" stroke="#fff" stroke-width="1.5" stroke-linejoin="round"/></svg>
            <span class="why-cur__pill" style="background:#d97757;">Claude</span>
          </div>
          <div class="why-cur" data-role="os-cur2" style="transform:translate3d(74%,68%,0)" aria-hidden="true">
            <svg viewBox="0 0 16 19"><path d="M2 2 2 15.2 5.6 11.9 8.1 17.3 10.4 16.3 8 11 13 10.7Z" fill="#10a37f" stroke="#fff" stroke-width="1.5" stroke-linejoin="round"/></svg>
            <span class="why-cur__pill" style="background:#10a37f;">Codex</span>
          </div>
        </div>

        <p class="why-cap why-cap--os"><strong>Your browser, apps, and logins.</strong> Agents pick up where you left off.</p>
      </div>
    </div>
  `;

  const pops = Array.from(root.querySelectorAll<HTMLElement>("[data-pop]"));
  const gmailBtn = root.querySelector<HTMLElement>('[data-role="gmail"]');
  const otp3 = root.querySelector<HTMLElement>('[data-role="otp3"]');
  const sbCur = root.querySelector<HTMLElement>('[data-role="sb-cur"]');
  const osCur1 = root.querySelector<HTMLElement>('[data-role="os-cur1"]');
  const osCur2 = root.querySelector<HTMLElement>('[data-role="os-cur2"]');
  const osInv = root.querySelector<HTMLElement>('[data-role="os-inv"]');
  const osWest = root.querySelector<HTMLElement>('[data-role="os-west"]');

  const SB_LOOP = 5600;
  // Exact timestamps (in seconds) within the 5.6s cycle where visual state changes.
  const SB_MARKS = [0, 0.25, 0.3, 0.85, 1.05, 1.3, 1.4, 1.7, 1.9, 2.25, 2.65] as const;
  const POP_THRESHOLDS = [0.3, 0.85, 1.4, 1.9, 2.25, 2.65] as const;
  const moveCur = (el: HTMLElement | null, x: number, y: number): void => {
    if (el) el.style.transform = `translate3d(${x}%, ${y}%, 0)`;
  };

  let sbTime = 2900; // Start at climax for immediate visual readability
  let osTime = 0;
  let lastSbStage = -1;
  let lastShakenCycle = 0; // Don't shake on initial static paint before scrolled into view
  let lastOsStep = -1;

  const updateSandbox = (ms: number): void => {
    const cycle = Math.floor(ms / SB_LOOP);
    const t = (ms % SB_LOOP) / 1000;
    let stage = 0;
    for (let i = SB_MARKS.length - 1; i >= 0; i--) {
      if (t >= SB_MARKS[i]!) {
        stage = i;
        break;
      }
    }
    const stageKey = cycle * 100 + stage;
    if (stageKey === lastSbStage) return;
    lastSbStage = stageKey;

    if (t < 0.25) {
      for (const p of pops) p.classList.remove("is-in", "is-dim");
      if (gmailBtn) {
        gmailBtn.textContent = "Connect";
        gmailBtn.classList.remove("is-wait");
      }
      if (otp3) otp3.textContent = "";
      moveCur(sbCur, 76, 36);
      return;
    }

    const blk = t >= 2.65;
    pops.forEach((p, i) => {
      p.classList.toggle("is-in", t >= (POP_THRESHOLDS[i] ?? 99));
      if (i < 5) p.classList.toggle("is-dim", blk);
    });

    if (blk && lastShakenCycle !== cycle) {
      lastShakenCycle = cycle;
      pops[5]?.animate(
        [
          { transform: "translate(-50%, -50%) translateX(0)" },
          { transform: "translate(-50%, -50%) translateX(-8px)", offset: 0.22 },
          { transform: "translate(-50%, -50%) translateX(7px)", offset: 0.45 },
          { transform: "translate(-50%, -50%) translateX(-4px)", offset: 0.68 },
          { transform: "translate(-50%, -50%) translateX(0)" },
        ],
        { duration: 420, easing: "ease" },
      );
    }

    if (t < 1.3) {
      moveCur(sbCur, 82, 35);
      if (gmailBtn) {
        const waiting = t >= 1.05;
        gmailBtn.textContent = waiting ? "Waiting…" : "Connect";
        gmailBtn.classList.toggle("is-wait", waiting);
      }
    } else if (t < 2.25) {
      moveCur(sbCur, 36, 74);
      if (otp3) otp3.textContent = t >= 1.7 ? "1" : "";
    } else {
      moveCur(sbCur, 54, 66);
    }
  };

  const updateOs = (ms: number): void => {
    const step = Math.floor((ms / 1500) % 3);
    if (step === lastOsStep) return;
    lastOsStep = step;
    if (step === 0) {
      moveCur(osCur1, 23, 47);
      moveCur(osCur2, 74, 68);
      if (osInv) osInv.textContent = "Filling…";
      if (osWest) osWest.style.transform = "scaleY(0.8)";
    } else if (step === 1) {
      moveCur(osCur1, 28, 56);
      moveCur(osCur2, 80, 60);
      if (osInv) osInv.textContent = "Synced ✓";
      if (osWest) osWest.style.transform = "scaleY(0.92)";
    } else {
      moveCur(osCur1, 20, 39);
      moveCur(osCur2, 68, 73);
      if (osInv) osInv.textContent = "Ready";
      if (osWest) osWest.style.transform = "scaleY(0.86)";
    }
  };

  // Paint initial frame immediately
  updateSandbox(sbTime);
  updateOs(osTime);

  if (window.matchMedia("(prefers-reduced-motion: reduce)").matches) return;

  // Event-driven timer that wakes ONLY when the next state transition is due, and stops
  // completely when scrolled off-screen or when the browser tab is hidden.
  let visible = false;
  let timer = 0;
  let lastT = 0;

  const msUntilNextChange = (): number => {
    const sbInCycle = sbTime % SB_LOOP;
    let nextSb = SB_LOOP - sbInCycle;
    for (const mark of SB_MARKS) {
      const markMs = mark * 1000;
      if (markMs > sbInCycle + 1) {
        nextSb = markMs - sbInCycle;
        break;
      }
    }
    const nextOs = 1500 - (osTime % 1500);
    return Math.max(40, Math.min(nextSb, nextOs));
  };

  const scheduleNext = (): void => {
    window.clearTimeout(timer);
    if (!visible || document.hidden) {
      timer = 0;
      return;
    }
    lastT = performance.now();
    timer = window.setTimeout(() => {
      if (!visible || document.hidden) return;
      const now = performance.now();
      const dt = Math.min(2000, now - lastT);
      sbTime += dt;
      osTime += dt;
      updateSandbox(sbTime);
      updateOs(osTime);
      scheduleNext();
    }, msUntilNextChange());
  };

  const sync = (): void => {
    if (visible && !document.hidden) {
      if (!timer) scheduleNext();
    } else {
      window.clearTimeout(timer);
      timer = 0;
    }
  };

  if ("IntersectionObserver" in window) {
    const io = new IntersectionObserver(
      (entries) => {
        visible = entries[0]?.isIntersecting === true;
        sync();
      },
      { threshold: 0.05 },
    );
    io.observe(root);
  } else {
    visible = true;
    sync();
  }
  document.addEventListener("visibilitychange", sync);
}
