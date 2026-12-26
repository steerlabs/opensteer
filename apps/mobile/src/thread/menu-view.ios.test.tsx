import type { ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it, vi } from "vitest";
import { MenuView } from "./menu-view.ios.js";

const bridge = vi.hoisted(() => ({
  profileMark: vi.fn<() => string | null>(() => "profile-image"),
  image: vi.fn(() => null),
}));
vi.mock("../../modules/context-menu/index.js", () => ({ menuImages: bridge }));
vi.mock("@expo/ui/swift-ui", () => ({
  Host: ({ children }: { children: ReactNode }) => children,
  Menu: ({ children }: { children: ReactNode }) => children,
  RNHostView: "div",
  Toggle: ({ children, isOn }: { children: ReactNode; isOn: boolean }) => (
    <div aria-checked={isOn}>{children}</div>
  ),
  Image: bridge.image,
  Text: "span",
}));
vi.mock("@expo/ui/swift-ui/modifiers", () => ({
  frame: (size: object) => size,
  resizable: () => "resizable",
}));
vi.mock("../theme.js", () => ({ radius: {} }));

it("sizes a profile image in points and keeps the checked name in older builds", () => {
  const mark = { initial: "W", tint: "#CC3355" };
  const menu = (
    <MenuView
      fill={false}
      menuRef={null}
      onSelect={vi.fn()}
      options={[{ id: "work", label: "Work", selected: true, mark, onPress: vi.fn() }]}
    >
      Browse with Work
    </MenuView>
  );
  expect(renderToStaticMarkup(menu)).toContain('aria-checked="true"><span>Work</span>');
  expect(bridge.profileMark).toHaveBeenCalledWith("W", "#CC3355");
  expect(bridge.image.mock.calls[0]).toContainEqual(
    expect.objectContaining({
      uiImage: "profile-image",
      modifiers: ["resizable", { width: 22, height: 22 }],
    }),
  );
  bridge.profileMark.mockReturnValueOnce(null);
  expect(renderToStaticMarkup(menu)).toContain('aria-checked="true"><span>Work</span>');
  expect(bridge.image).toHaveBeenCalledTimes(1);
});
