import type { LightMyRequestResponse } from "fastify";
import { expect } from "vitest";

/**
 * The address a finished sign-in gives its app: the page's own for the desktop app, which opens
 * by itself and from the button alike, and a plain redirect for everything else.
 */
export function appAnswer(response: LightMyRequestResponse): URL {
  if (response.statusCode === 302) return new URL(String(response.headers.location));
  expect(response.statusCode, response.body).toBe(200);
  const decode = (value: string | undefined) => (value ?? "").replaceAll("&amp;", "&");
  const button = decode(/href="([^"]+)">Open desktop app</u.exec(response.body)?.[1]);
  expect(button, response.body).not.toBe("");
  expect(decode(/http-equiv="refresh" content="0;url=([^"]+)"/u.exec(response.body)?.[1])).toBe(
    button,
  );
  return new URL(button);
}
