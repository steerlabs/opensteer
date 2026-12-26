/**
 * A person's own interface: the Home marks the page it serves one on before the page's own code
 * runs, and Desktop serves one from an origin of its Home's.
 */
export function customInterface(): boolean {
  return (
    !!document.documentElement.dataset.customInterface || location.hostname.startsWith("home-ui-")
  );
}

/**
 * Marks the page as Opensteer's own release, whose surfaces' promises hold (`--solid-holds` in
 * tokens.css). A release names its revision as it is built; a build that names none, or that a Home
 * or Desktop serves as a person's own, stays unmarked and draws what suits any background. Called
 * before anything is rendered, so no mark is ever drawn the other way first.
 */
export function markStandardInterface(): void {
  if (/^[0-9a-f]{40}$/u.test(import.meta.env.OPENSTEER_SOURCE_REVISION) && !customInterface())
    document.documentElement.dataset.standardInterface = "";
}
