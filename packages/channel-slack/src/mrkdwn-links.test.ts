import { describe, expect, it } from "vitest";
import { renderSlackMrkdwn } from "./mrkdwn.js";

describe("renderSlackMrkdwn links", () => {
  it("preserves __, **, and ~~ in Markdown and bare URLs", () => {
    expect(renderSlackMrkdwn("[the test](https://example.test/src/__tests__/a.ts)")).toBe(
      "<https://example.test/src/__tests__/a.ts|the test>",
    );
    expect(renderSlackMrkdwn("[all](https://example.test/glob/**all**/~~old~~)")).toBe(
      "<https://example.test/glob/**all**/~~old~~|all>",
    );
    expect(renderSlackMrkdwn("see https://example.test/src/__tests__/a.ts and __bold__")).toBe(
      "see https://example.test/src/__tests__/a.ts and *bold*",
    );
    expect(renderSlackMrkdwn("check https://example.test/glob/**all**/~~old~~ and **done**")).toBe(
      "check https://example.test/glob/**all**/~~old~~ and *done*",
    );
  });

  it("keeps one pair of round brackets in link addresses without swallowing surrounding text", () => {
    expect(renderSlackMrkdwn("[Foo](https://example.test/wiki/Foo_(bar))")).toBe(
      "<https://example.test/wiki/Foo_(bar)|Foo>",
    );
    expect(
      renderSlackMrkdwn(
        "(see [Foo](https://example.test/wiki/Foo_(bar)) and [Bar](https://example.test/b))",
      ),
    ).toBe("(see <https://example.test/wiki/Foo_(bar)|Foo> and <https://example.test/b|Bar>)");
  });

  it("converts links named as code while keeping links inside code spans untouched and emphasis around links working", () => {
    expect(renderSlackMrkdwn("see [`a.ts`](https://example.test/a.ts)")).toBe(
      "see <https://example.test/a.ts|a.ts>",
    );
    expect(
      renderSlackMrkdwn("see [`__tests__/a.ts`](https://example.test/src/__tests__/a.ts)"),
    ).toBe("see <https://example.test/src/__tests__/a.ts|__tests__/a.ts>");
    expect(renderSlackMrkdwn("use `[a](https://example.test)` here")).toBe(
      "use `[a](https://example.test)` here",
    );
    expect(renderSlackMrkdwn("``see [`a.ts`](https://example.test/a.ts)``")).toBe(
      "``see [`a.ts`](https://example.test/a.ts)``",
    );
    expect(renderSlackMrkdwn("**[the test](https://example.test/src/__tests__/a.ts)**")).toBe(
      "*<https://example.test/src/__tests__/a.ts|the test>*",
    );
    expect(renderSlackMrkdwn("**[`a.ts`](https://example.test/a.ts)**")).toBe(
      "*<https://example.test/a.ts|a.ts>*",
    );
  });
});
