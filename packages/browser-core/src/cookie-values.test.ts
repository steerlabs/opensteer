import { expect, it } from "vitest";
import { withoutCookieValues } from "./cookie-values.js";

const value = "basket-value";
const cookie = { name: "basket", value, domain: "shop.example", httpOnly: true };
const bare = { ...cookie, value: "" };
const lines = `HTTP/1.1 200 OK\r\nSet-Cookie: basket=${value};\r\n ${value}\r\nset-cookie:x=${value}\u2028${value}\r\nX-Cookie-Policy: strict\r\n\r\n`;
const line = `basket=${value}; HttpOnly`;

it.each([
  [
    "Network.requestWillBeSent",
    {
      requestId: "1",
      request: { url: "https://shop.example/", headers: { Cookie: value, Accept: "*/*" } },
      redirectResponse: { status: 302, headers: { "Set-Cookie": value, Location: "/" } },
    },
    {
      requestId: "1",
      request: { url: "https://shop.example/", headers: { Accept: "*/*" } },
      redirectResponse: { status: 302, headers: { Location: "/" } },
    },
  ],
  [
    "Network.requestWillBeSentExtraInfo",
    { associatedCookies: [{ blockedReasons: [], cookie }], headers: { cookie: value, host: "a" } },
    { associatedCookies: [{ blockedReasons: [], cookie: bare }], headers: { host: "a" } },
  ],
  [
    "Network.responseReceived",
    {
      response: {
        headers: { "SET-COOKIE": value, Server: "a" },
        headersText: lines,
        requestHeaders: { Cookie: value, Host: "a" },
        requestHeadersText: `GET / HTTP/1.1\r\nCookie: ${value}\r\nHost: a\r\n\r\n`,
      },
    },
    {
      response: {
        headers: { Server: "a" },
        headersText: "HTTP/1.1 200 OK\r\nX-Cookie-Policy: strict\r\n\r\n",
        requestHeaders: { Host: "a" },
        requestHeadersText: "GET / HTTP/1.1\r\nHost: a\r\n\r\n",
      },
    },
  ],
  [
    "Network.responseReceivedExtraInfo",
    {
      statusCode: 200,
      headers: { "set-cookie": `${line}\n${line}`, etag: "a" },
      headersText: lines,
      blockedCookies: [{ blockedReasons: ["SecureOnly"], cookieLine: line, cookie }],
      exemptedCookies: [{ exemptionReason: "Scheme", cookieLine: line, cookie }],
    },
    {
      statusCode: 200,
      headers: { etag: "a" },
      headersText: "HTTP/1.1 200 OK\r\nX-Cookie-Policy: strict\r\n\r\n",
      blockedCookies: [{ blockedReasons: ["SecureOnly"], cookieLine: "", cookie: bare }],
      exemptedCookies: [{ exemptionReason: "Scheme", cookieLine: "", cookie: bare }],
    },
  ],
  [
    "Network.responseReceivedEarlyHints",
    { headers: { "set-cookie": value, link: "a" } },
    { headers: { link: "a" } },
  ],
  [
    "Network.webSocketWillSendHandshakeRequest",
    { requestId: "2", request: { headers: { Cookie: value, Upgrade: "websocket" } } },
    { requestId: "2", request: { headers: { Upgrade: "websocket" } } },
  ],
  [
    "Network.webSocketHandshakeResponseReceived",
    {
      response: {
        status: 101,
        headers: { "Set-Cookie": value, Upgrade: "websocket" },
        headersText: `HTTP/1.1 101\r\nSet-Cookie: ${value}\r\n\r\n`,
        requestHeadersText: `GET / HTTP/1.1\nCookie: ${value}`,
      },
    },
    {
      response: {
        status: 101,
        headers: { Upgrade: "websocket" },
        headersText: "HTTP/1.1 101\r\n\r\n",
        requestHeadersText: "GET / HTTP/1.1\n",
      },
    },
  ],
  [
    "Fetch.requestPaused",
    {
      requestId: "f",
      request: { headers: { Cookie: value, Accept: "*/*" } },
      responseHeaders: [
        { name: "Set-Cookie", value },
        { name: "Content-Type", value: "text/html" },
      ],
    },
    {
      requestId: "f",
      request: { headers: { Accept: "*/*" } },
      responseHeaders: [{ name: "Content-Type", value: "text/html" }],
    },
  ],
  [
    "Audits.issueAdded",
    { issue: { details: { cookieIssueDetails: { rawCookieLine: line, cookie: { name: "a" } } } } },
    {
      issue: {
        details: { cookieIssueDetails: { rawCookieLine: "", cookie: { name: "a", value: "" } } },
      },
    },
  ],
])("leaves the cookie values out of %s and keeps the rest", (method, parameters, expected) => {
  const told = withoutCookieValues(method, parameters);
  expect(told).toEqual(expected);
  expect(JSON.stringify(told)).not.toContain(value);
});

it("keeps what a page or an agent wrote", () => {
  const parameters = { args: [{ cookie: "mine", headersText: "Cookie: mine" }] };
  expect(withoutCookieValues("Runtime.consoleAPICalled", parameters)).toBe(parameters);
});
