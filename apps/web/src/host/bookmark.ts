export function browserHomeWake() {
  const hint = document.querySelector<HTMLMetaElement>(
    'meta[name="opensteer-home-portal"]',
  )?.content;
  if (!hint) return {};
  const portal = decodeURIComponent(hint);
  const bookmark = () => {
    try {
      sessionStorage.setItem(
        "opensteer:bookmark",
        location.pathname + location.search + location.hash,
      );
    } catch {}
    const target = new URL("/home-return", portal);
    target.searchParams.set("origin", location.origin);
    location.replace(target.href);
  };
  let wake: string | null = null;
  try {
    wake = sessionStorage.getItem("homeWake");
  } catch {}
  if (!wake) return { bookmark };
  return {
    homeWake: async () => {
      const response = await fetch(new URL("/home-wake", portal), {
        method: "POST",
        body: wake,
        credentials: "omit",
        redirect: "error",
        referrerPolicy: "no-referrer",
        signal: AbortSignal.timeout(10000),
      });
      if (response.ok) return response.json();
    },
  };
}
