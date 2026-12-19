# Browser requests and cookies

Account, the portal and the Home install `withBrowserCookies` when constructing their root Fastify servers. Register routes on those instances or their child plugins. Never start a second browser listener to add a route. The policy runs before handlers and before session lookup. An API request without proof of origin proceeds without its ambient credentials. Private handlers still require authentication. Public pages, bearer credentials and machine APIs keep their own authentication rules.

## What the server accepts

- Account and the portal select their distinct configured origins by virtual host. The Home selects its canonical origin or the active configured remote route. The Home still checks the session's surface, generation, scope and lifetime. Browser sockets retain the Home authenticator's origin checks.
- A supplied `Origin` must match the selected origin exactly, including scheme and port. A change requires that header. For ordinary GET and HEAD requests without it, the browser reports `Sec-Fetch-Site: same-origin`. A Home also accepts `none` for a direct read. A session-scoped Home RPC uses this same read rule even when its payload travels by POST. A Mac Home on plain HTTP at a bare loopback address retains its local compatibility rule for typed addresses and engines without Fetch Metadata. This exception never applies to remote HTTPS traffic.
- Declare how each route uses the browser in its Fastify config. A route without a declaration stops registration, including in nested plugins. Use `renderPage()` for a page that only renders, `apiRead()` for an API read, `browserAction()` for an action, and `protocolRoute()` for a protocol endpoint. Routes with other Fastify options set `config.browser` directly. Browser authorization and return routes name their flow on the registration.
- A document GET without an Origin can go straight to a rendering page, the Home shell, a fixed handoff or an authorization entry. With `Sec-Fetch-Site` present, a document requires `Sec-Fetch-Mode: navigate` and `Sec-Fetch-Dest: document`. Without Site or Origin, a GET whose Accept header names `text/html` takes the legacy document path regardless of Mode or Dest. Ordinary API reads and actions get no such exception. These arrivals do not prove intent. A sibling may start a sign-in but cannot choose a new callback. Account knows the registered client and destination. The portal validates issuer, state, expiry and the proof key before accepting the identity. The Home exchange still checks the one-use grant and its deployment, generation, route and origin.
- Stripe returns to the Cloud Computer page. A checkout identifier selects a completed checkout belonging to the signed-in Account and can only change the notice shown. Stripe events own payment state. The installed app and portal open the same billing link. The portal looks up the signed-in owner’s customer and asks Stripe for the billing page with a configured return address. Link parameters cannot select a customer, destination or billing change.
- A provider returning by GET may carry the matching **kind** of short-lived binding on the appropriate callback. Account handles provider state and broker bindings. The portal handles its PKCE flow. The Home handles OIDC and admission state, integration bindings and MCP completion. A callback gets no ambient session. Only after a successful exchange may the portal use the previous sign-in to move the same person’s grants or end them for a different person. Each flow must still verify its own state and binding. Apple's remote POST stages its existing same-origin repost.
- The Home's safe-mode query sets a local recovery preference. A document visit to `/?safe-mode=1` opens the standard interface from any site, including before sign-in. The first secure visit moves an existing safe-mode preference to the host-only name and expires the old one. A link from another site asking to restore the custom interface shows a local confirmation button. A same-origin or typed visit can restore it directly.
- The app gateway takes over requests for isolated app authorities. They cannot fall through to a Home handler. The gateway rewrites each app cookie separately. Its partitioned fields retain browser-compatible names and comma values on the isolated app origin. The host prefix, Secure flag, root path and Domain prohibition apply there too. App launch tickets, app-origin admission and the separate hosted-app domain remain necessary.

## Browsers without Fetch Metadata

The rules above need Fetch Metadata for a same-origin read that is not a document. Chrome 76, Edge 79, Firefox 90 and Safari 16.4 send it. Every browser on iOS before 16.4 uses WebKit, so none of them send it. These older browsers still send `Origin` on a change. They still get their cookies on a document (the legacy `Accept: text/html` path). A `fetch` GET from these browsers has no `Origin` and no `Sec-Fetch-Site`, so it proceeds without cookies on Account and the portal. On HTTPS the Home has the same rule. This is the floor. Below it, a page script that reads with `fetch` cannot see the session.

No page may leave a person waiting for ever below the floor. On Account and the portal, two page scripts use `fetch` and need the session:

- The waiting pages (`/` with no Opensteer yet on a phone, and `/install`) poll `/state`. When the poll cannot see a session, `/state` answers `signedIn: false`. The page then reloads itself as a document every ten seconds while it is in view. The document carries the cookie. When Opensteer is ready, `/install` sends the person on to `/`, which opens it. A person who really is signed out gets the sign-in page.
- The personal link page posts to `/personal-host-link/…`. A POST carries `Origin`, so this works in these browsers.

No other Account or portal page reads with `fetch`. A new page script that does must turn "cannot see the session" into something a person can act on, such as a reload or a link.

**Option, not taken here (for the owner).** When `Origin` and `Sec-Fetch-Site` are both missing, accept a GET read whose `Referer` has exactly the selected origin. The fallback would apply to the Home and Account alike, in `ownBrowserRequest`.

- For: older browsers get their reads back, and no page needs its own fallback. A cross-site or sibling page cannot make a browser send a `Referer` on this origin. A missing `Referer` fails closed.
- Against: it adds a policy concept, and it relies on a header that is often removed. Privacy tools, `Referrer-Policy: no-referrer` (which several Account pages set) and proxies all remove it, so it fails without a sign. It also changes the Home's rule, and a change about Account is not the place for that.
- If the owner takes it, make it one change for both services. It needs a test for each `Referrer-Policy` that the pages set.

## Writing cookies

Use `writeCookies` from `@opensteer/shared/browserCookies` for Fetch headers, RPC and Fastify. Use `cookieHeaders` for an app proxy's raw response or upgrade. The writer rejects Domain attributes and ambiguous fields. Every HTTPS cookie needs a literal `__Host-` prefix, Secure and a single root path. The Fastify response hook also checks the configured transport. The provider's named logout confirmation is normalized to a root path before validation. Plain HTTP development names remain available. Keep private cookies HttpOnly.

Run `pnpm check:browser-boundary`. Root build and lint include this check. It reads the service, identity, shared, marketing and web source trees. It refuses:

- a Fastify server not wrapped at construction;
- Fastify loaded any other way (`import()`, `require`, a `createRequire` require, a re-export);
- an HTTP listener from `node:http`, `node:https` or `node:http2` through any kind of import;
- a raw listener for `request`, `checkContinue` or `checkExpectation` on a server;
- a read of `rawHeaders` outside the one reviewed reader;
- literal cookie writes, browser cookie APIs, literal Domain attributes and cross-domain analytics configuration.

Its negative fixtures run before the source check.

The script guards against known ways round the policy. It is not a proof. It reads source text, so it cannot see opaque generated code, dynamically built names, arbitrary raw socket bytes, dependency internals, reverse proxies or scripts injected by a hosting platform. WebSocket `upgrade` handlers on the Home's server receive the raw request outside Fastify. They keep their own authentication, and this check does not cover them. When someone finds a new way round, add it as a fixture and a rule. Keep any new transport or analytics library under review.

## Account rollout

Follow [the Account cookie stages](account-cookie-transition.md). The request origin check runs before the Account transition can see a session. Only registered Account names at their original Secure paths can use the legacy format during preparation. During `move` and `only-new` a legacy response field can only delete that cookie. A provider callback that writes or clears a session expires the opposite spelling without receiving that session as input. If the callback writes no session field, it leaves the previous sign-in alone. Home and Portal keep the ordinary host-only rules. The only exception for Home is the literal empty deletion field for the old safe-mode preference.

Every Account replica must be at `OPENSTEER_ACCOUNT_COOKIE_STAGE=only-new` before any browser host serves under a sibling domain. Keep that setting through rollback.
