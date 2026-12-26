import { describe, expect, it } from "vitest";
import { redactPhonePasscodes } from "./devices.js";

describe("redactPhonePasscodes", () => {
  it("redacts literal passcodes in unlock() calls and unlock action objects", () => {
    expect(redactPhonePasscodes('const p = await target; await p.unlock("123456");')).toBe(
      'const p = await target; await p.unlock("[REDACTED]");',
    );
    expect(redactPhonePasscodes("await p.unlock('Ab12!\\'')")).toBe('await p.unlock("[REDACTED]")');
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
});
