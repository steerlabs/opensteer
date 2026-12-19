import contract from "../../../protocol/fixtures/control-v1/front-tab.json" with { type: "json" };

function row(tab: (typeof contract.tabs)[number] & { isPopup?: boolean; openerId?: string }) {
  return {
    id: tab.id,
    url: tab.url,
    title: tab.title,
    icon: "",
    canGoBack: false,
    canGoForward: false,
    crashed: false,
    unresponsive: false,
    popup: !!tab.isPopup,
    openerId: tab.openerId ?? null,
  };
}

// Replay the same control-link cases through both app carriers. The frame
// publishes rows on creation and closure, and carries front-tab verbatim.
export const frontTabCases = contract.cases.map(({ what, front, hears, then }) => {
  let tabs = contract.tabs.map(row);
  if (hears[0]?.t === "tab-closed")
    tabs.push(row({ id: "tab-3", url: "https://a.example/3", title: "" }));
  let active = front;
  const list = () => ({ t: "tabs", active, tabs });
  const initial = list();
  const messages = hears.map((message) => {
    if (message.t === "front-tab") return message;
    if ("tab" in message && message.tab) tabs = [...tabs, row(message.tab)];
    else {
      tabs = tabs.filter((tab) => tab.id !== message.id);
      if (active === message.id) active = tabs[0]!.id;
    }
    return list();
  });
  return { what, front, initial, messages, expected: then, selects: then === active ? [] : [then] };
});
