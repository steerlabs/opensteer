import { byId } from "./dom.js";

/** The home page's two scroll behaviours: the nav stays out of the hero and slides down once most
 * of it has scrolled away, and each card's words fade up the first time they come into view. */
export function startLanding(): void {
  document.documentElement.classList.add("js");

  const nav = document.getElementById("nav");
  const end = document.querySelector(".hero__end");
  if (nav && end) {
    new IntersectionObserver(([entry]) =>
      nav.classList.toggle(
        "is-shown",
        entry !== undefined && !entry.isIntersecting && entry.boundingClientRect.top < 0,
      ),
    ).observe(end);
  }

  const seen = new IntersectionObserver(
    (entries) => {
      for (const entry of entries) {
        if (!entry.isIntersecting) continue;
        entry.target.classList.add("is-in");
        seen.unobserve(entry.target);
      }
    },
    { rootMargin: "0px 0px -8% 0px" },
  );
  document.querySelectorAll(".reveal").forEach((el) => seen.observe(el));
}

/** Mounts a below the fold drawing shortly before it scrolls into view. */
export function deferMount(el: HTMLElement, mount: () => Promise<void>, ahead = 480): void {
  let done = false;
  const run = (): void => {
    if (done) return;
    done = true;
    void mount();
  };
  if (!("IntersectionObserver" in window)) return run();
  const io = new IntersectionObserver(
    ([entry]) => {
      if (!entry?.isIntersecting) return;
      io.disconnect();
      run();
    },
    { rootMargin: `${ahead}px 0px` },
  );
  io.observe(el);
}

/** Open the example attachment in place, without leaving the landing page. */
export function mountInvoicePreview(): void {
  const invoice = byId<HTMLDialogElement>("invoice");
  const review = byId<HTMLButtonElement>("review-draft");
  const sheet = invoice.querySelector(".invoice__sheet");
  if (sheet) review.querySelector(".routine__thumb")?.append(sheet.cloneNode(true));

  review.addEventListener("click", () => {
    invoice.showModal();
    invoice.scrollTop = 0;
  });
  invoice.addEventListener("close", () => review.focus({ preventScroll: true }));
  invoice.addEventListener("click", (event) => {
    if (event.target === invoice) invoice.close();
  });
}
