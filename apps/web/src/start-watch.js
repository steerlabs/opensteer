// Loaded by index.html apart from the app and before it (`vite.config.ts`), as a plain script: the
// page allows none written into it, and the app's own "couldn't start" screen is one of the scripts
// that can go missing. `main.tsx` marks the document once everything it needs has arrived.
(() => {
  const check = () => {
    const page = document.documentElement.dataset;
    // A person's own interface is watched by who serves it, the Home or the desktop app.
    if (page.opensteerWebBuild || page.customInterface || location.hostname.startsWith("home-ui-"))
      return;
    // The browser says whether this page is itself a reload: nothing to store, and never a loop.
    const [visit] = performance.getEntriesByType("navigation");
    if (visit && visit.type !== "reload") return location.reload();
    const add = (parent, tag, className, text = "") => {
      const element = parent.appendChild(document.createElement(tag));
      element.className = className;
      element.textContent = text;
      return element;
    };
    const root = document.getElementById("root");
    // The start picture has nothing left to wait for.
    root.replaceChildren();
    const card = add(add(root, "main", "onboarding"), "section", "onboarding__card");
    add(card, "h1", "onboarding__title", "Opensteer couldn’t load");
    add(card, "p", "onboarding__body", "Check your connection, then reload.");
    const reload = add(card, "button", "btn btn--primary onboarding__primary", "Reload");
    reload.addEventListener("click", () => location.reload());
  };
  // By then every script of the page has run or failed, however slow the connection.
  if (document.readyState === "complete") check();
  else addEventListener("load", check);
})();
