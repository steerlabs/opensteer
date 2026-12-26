import { describe, expect, it } from "vitest";
import { redactPhonePasscodes } from "./devices.js";

describe("redactPhonePasscodes", () => {
  it("redacts literal passcodes in unlock() calls and unlock action objects", () => {
    expect(redactPhonePasscodes('const p = await target; await p.unlock("123456");')).toBe(
      'const p = await target; await p.unlock("[REDACTED]");',
    );
    expect(redactPhonePasscodes("await p.unlock('Ab12!')")).toBe('await p.unlock("[REDACTED]")');
    expect(redactPhonePasscodes("await p.unlock(`654321`)")).toBe('await p.unlock("[REDACTED]")');
    expect(redactPhonePasscodes('await p.act([{ type: "unlock", passcode: "998877" }])')).toBe(
      'await p.act([{ type: "unlock", passcode: "[REDACTED]" }])',
    );
    expect(redactPhonePasscodes('await p.act([{ "type": "unlock", "passcode": "998877" }])')).toBe(
      'await p.act([{ "type": "unlock", "passcode": "[REDACTED]" }])',
    );
  });

  it("redacts the entire script when unlock() or passcode uses non-literal, bracket, or commented forms", () => {
    expect(redactPhonePasscodes('const pin = "123456"; await p.unlock(pin);')).toBe(
      "[redacted phone unlock script]",
    );
    expect(
      redactPhonePasscodes(
        'const pin = "998877"; await p.act([{ type: "unlock", passcode: pin }])',
      ),
    ).toBe("[redacted phone unlock script]");
    expect(redactPhonePasscodes('await p["unlock"]("123456");')).toBe(
      "[redacted phone unlock script]",
    );
    expect(redactPhonePasscodes('await p.unlock /* phone */ ("123456");')).toBe(
      "[redacted phone unlock script]",
    );
    expect(redactPhonePasscodes('const { unlock } = p; await unlock("123456");')).toBe(
      "[redacted phone unlock script]",
    );
  });

  it("leaves unrelated scripts and unlocks without a passcode intact", () => {
    for (const script of [
      'const p = await target; await p.tap(3); await p.type("hello");',
      "const p = await target; await p.unlock(); await p.tap(3);",
      'await p.act([{ type: "unlock" }]);',
    ])
      expect(redactPhonePasscodes(script)).toBe(script);
    // One of each: the rest of the script still counts.
    expect(redactPhonePasscodes("await p.unlock(); await p.unlock(pin);")).toBe(
      "[redacted phone unlock script]",
    );
  });

  it("keeps a script readable when the same plain literal is used by every unlock", () => {
    expect(
      redactPhonePasscodes(
        'const p = await phone("Work"); await p.unlock("123456"); await p?.unlock( \'123456\' ); await p.tap(3);',
      ),
    ).toBe(
      'const p = await phone("Work"); await p.unlock("[REDACTED]"); await p?.unlock( "[REDACTED]" ); await p.tap(3);',
    );
  });

  it("keeps a script readable as a formatter writes it, and with a passcode for each phone", () => {
    expect(
      redactPhonePasscodes(
        'await p.act([\n  {\n    type: "unlock",\n    passcode: "1111",\n  },\n]); await q.unlock("2222",);',
      ),
    ).toBe(
      'await p.act([\n  {\n    type: "unlock",\n    passcode: "[REDACTED]",\n  },\n]); await q.unlock("[REDACTED]",);',
    );
  });

  it("takes no longer for a script with much space in it", () => {
    const space = " ".repeat(200_000);
    for (const start of [
      'p.unlock("123456"',
      '{ type: "unlock", passcode: "123456"',
      "p.unlock(",
      '{ type: "unlock"',
    ])
      expect(redactPhonePasscodes(`${start}${space}x`)).toBe("[redacted phone unlock script]");
  });

  it.each([
    ["interpolated variable", 'const pin = "123456"; await p.unlock(`${pin}`)'],
    [
      "interpolated property",
      'const pin = "123456"; await p.act([{ type: "unlock", passcode: `${pin}` }])',
    ],
    ["interpolated literal", 'await p.unlock(`${"123456"}`)'],
    ["value also in a variable", 'const pin = "123456"; await p.unlock("123456")'],
    ["value also typed", 'await p.unlock("123456"); await p.type("123456")'],
    ["value in a comment", 'await p.unlock("123456"); // code is 123456'],
    ["value printed", 'console.log("using 123456"); await p.unlock("123456")'],
    ["value as a number", 'const pin = 123456; await p.unlock("123456")'],
    ["value as a separated number", 'const pin = 123_456; await p.unlock("123456")'],
    ["value in parts", 'const pin = "123" + "456"; await p.unlock("123456")'],
    ["value as an array", 'const pin = [1, 2, 3, 4, 5, 6].join(""); await p.unlock("123456")'],
    ["value in another case", 'const pin = "SECRET123456"; await p.unlock("secret123456")'],
    ["sum in a property", 'await p.act([{ type: "unlock", passcode: "12" + "123456" }])'],
    ["choice in a property", 'await p.act([{ type: "unlock", passcode: "" || "123456" }])'],
    ["method on a property", 'await p.act([{ type: "unlock", passcode: "".concat("123456") }])'],
    [
      "comment after a property",
      'await p.act([{ type: "unlock", passcode: "0000" /* 123456 */ }])',
    ],
    ["sum in a call", 'await p.unlock("12" + "123456")'],
    ["second argument", 'await p.unlock("0000", "123456")'],
    ["comment in a call", 'await p.unlock(/* 123456 */ "0000")'],
    ["tagged template in a call", "await p.unlock(String.raw`123456`)"],
    ["tagged template in a property", 'await p.act([{ type: "unlock", passcode: tag`123456` }])'],
    ["number in a call", "await p.unlock(123456)"],
    ["number in a property", 'await p.act([{ type: "unlock", passcode: 123456 }])'],
    ["array in a call", 'await p.unlock(["123456"].join(""))'],
    [
      "object completed later",
      'const a = { type: "unlock" }; a.passcode = "123456"; await p.act([a])',
    ],
    [
      "shorthand property",
      'const passcode = "123456"; await p.act([{ type: "unlock", passcode }])',
    ],
    ["unlock action with another key", 'await p.act([{ type: "unlock", code: "123456" }])'],
    [
      "unlock action with an extra key",
      'await p.act([{ type: "unlock", passcode: "0000", pin: "123456" }])',
    ],
    ["spread action", 'const a = { pin: "123456" }; await p.act([{ type: "unlock", ...a }])'],
    ["nested quotes", `await p.act([{ type: "unlock", passcode: '"' + "123456" }])`],
    ["escaped quote", String.raw`await p.unlock("a\"123456")`],
    [
      "escaped JSON",
      String.raw`await p.act(JSON.parse("[{\"type\":\"unlock\",\"passcode\":\"123456\"}]"))`,
    ],
    ["line continuation", 'await p.unlock("\\\n123456")'],
    ["line continuation in a variable", 'const pin = "123\\\n456"; await p.unlock("123456")'],
    ["dollar sign", 'await p.unlock("12$345")'],
    ["empty literal", 'await p.unlock("")'],
    [
      "two passcodes, one said again",
      'await p.unlock("1111"); await q.unlock("2222"); log("2222")',
    ],
    ["value without letters or digits", 'await p.unlock("----")'],
    ["optional call", 'await p.unlock?.("123456")'],
    [
      "value said again beside a bare unlock",
      'await p.unlock("1111"); await q.unlock(); log(1111)',
    ],
    [
      "variable beside a bare unlock",
      'const pin = "123456"; await p.unlock(); await q.unlock(pin)',
    ],
  ])("replaces the whole script: %s", (_, script) => {
    expect(redactPhonePasscodes(script)).toBe("[redacted phone unlock script]");
  });
});
