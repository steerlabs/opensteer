/** Firms up the sticky bar once content slides under it and marks the link for the section in view. */
export function mountNav(doc: Document = document): void {
  const nav = doc.querySelector<HTMLElement>(".nav");
  const sentinel = doc.querySelector<HTMLElement>(".navSentinel");
  if (!nav || typeof IntersectionObserver !== "function") return;
  if (sentinel) {
    new IntersectionObserver(([entry]) => {
      nav.toggleAttribute("data-scrolled", !entry?.isIntersecting);
    }).observe(sentinel);
  }
  const links = new Map<Element, HTMLAnchorElement>();
  for (const link of nav.querySelectorAll<HTMLAnchorElement>(".nav__link")) {
    // Only in page anchors; a link to another page is never a section to track.
    const href = link.getAttribute("href") ?? "";
    const target = href.startsWith("#") ? doc.getElementById(href.slice(1)) : null;
    if (target) links.set(target, link);
  }
  const visible = new Set<Element>();
  const mark = () => {
    const current = [...links.keys()].find((section) => visible.has(section));
    for (const [section, link] of links) {
      if (section === current) link.setAttribute("aria-current", "true");
      else link.removeAttribute("aria-current");
    }
  };
  const observer = new IntersectionObserver(
    (entries) => {
      for (const entry of entries) {
        if (entry.isIntersecting) visible.add(entry.target);
        else visible.delete(entry.target);
      }
      mark();
    },
    { rootMargin: "-35% 0px -60% 0px" },
  );
  for (const section of links.keys()) observer.observe(section);
}
