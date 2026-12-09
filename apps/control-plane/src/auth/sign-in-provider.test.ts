import { describe, expect, it } from "vitest";
import { parseSignInProvider, signInProviderFromAuthContext } from "./sign-in-provider.js";

describe("sign-in provider helpers", () => {
  it("parses only apple and google", () => {
    expect(parseSignInProvider("apple")).toBe("apple");
    expect(parseSignInProvider("google")).toBe("google");
    expect(parseSignInProvider("github")).toBeUndefined();
    expect(parseSignInProvider(null)).toBeUndefined();
    expect(parseSignInProvider(undefined)).toBeUndefined();
  });

  it("extracts the provider from Better Auth callback contexts", () => {
    expect(signInProviderFromAuthContext({ path: "/callback/:id", params: { id: "apple" } })).toBe(
      "apple",
    );
    expect(signInProviderFromAuthContext({ path: "/callback/:id", params: { id: "google" } })).toBe(
      "google",
    );
    expect(signInProviderFromAuthContext({ path: "/callback/apple" })).toBe("apple");
    expect(signInProviderFromAuthContext({ path: "/callback/google" })).toBe("google");
    expect(signInProviderFromAuthContext({ path: "/sign-in/app-review" })).toBeUndefined();
    expect(
      signInProviderFromAuthContext({ path: "/callback/:id", params: { id: "other" } }),
    ).toBeUndefined();
    expect(signInProviderFromAuthContext(undefined)).toBeUndefined();
  });
});
