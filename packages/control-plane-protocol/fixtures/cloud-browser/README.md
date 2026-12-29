# Cloud browser controller and door v1

These examples and the v1 rules below define the wire contract. Account's types follow them. Replay the examples against the corresponding adapter before changing this contract.

Run `pnpm exec vitest run apps/control-plane/src/cloud-computers/cloud-browser.test.ts` from the repository root. It checks requests against the schemas that define `ControllerRequest`, expects the HTTP 400 examples to fail validation, and checks the replies and door exchanges. Each request field needs an example on its own route. The fixture checks are strict so additions get reviewed. Live replies still enter Account as `unknown`.

[controller.json](controller.json) contains examples for Account over mutual TLS, CN `account`. Each row is an independent request and response example. [door.json](door.json) follows the public HTTPS and WebSocket exchanges. The names, keys, passwords, tickets, tokens and durations are illustrative. Never save real ones as fixtures. The session path stays between the viewer and the door. The web parent navigates the frame once using `location.replace`, leaves `src` unset and checks the exact message origin and source.

Use the existing paths for v1. Changes within v1 are additive. Ignore unknown response fields. Release support for new optional request fields on the controller before sending them, especially on `/first` and `/close` which validate field names. Unknown exit kinds are errors. Wait for the fleet release announcement before calling a new route. A breaking change needs a new path. Keep supporting each major in use for at least 90 days after the minimum supported client has moved past it. Replay these same fixtures on both sides. Ordered issuance is part of the initial unreleased v1 baseline. Upgrade the door, controller and Account together before admitting callers.

## Binding an address to one app copy

An app that opens the browser by itself binds the address to itself. It makes a secret for each opening, 32 random bytes as base64url, and keeps it in memory. It sends `proof`, the base64url SHA-256 of those 43 letters, and Account passes it on `/first` or `/open`. Never send it with `parent`, `watch`, `update` or `agentWho`: 400, as for a malformed one. The app shows the secret to the run's origin alone, in the cookie `__Host-fleet-proof`, with the address and with everything after it. It never goes into an address, a log or to Account.

A successful answer says `bound:true` beside `url` when the serving door holds the address to its proof, or to its page. For a row without a computer, Account passes an address on only with that word.

## Stopping a browser for good

`/end` ends sign-ins and leaves the browser running. `/stop` with `stopped:true` ends every sign-in and whatever runs, keeps the disk, and nothing opens the browser until `stopped:false`: `/first`, `/open` and `/agent` answer 409 with `reason:"stopped"`. Send the same `order` again about once a second until `handedBackMs` is a number: then no machine runs it. A later word needs a later `order`; an earlier one that arrives late changes nothing. A controller from before answers 400: the sign-ins are ended by `/end` all the same, and Account goes on asking.

`person` on `/first`, `/open` and `/agent` is the same for all browsers of one person and never for two. It says nothing outside Account's database, and stays with a browser for good.

## Ordered issuance

Every `/first`, `/open` including Watch, `/agent` and `/end` requires `order`, a decimal string from `"1"` through `"9223372036854775807"` without leading zeroes. Missing or malformed orders get HTTP 400. Use bigint comparisons.

- Account alone publishes addresses. In one short transaction associate the sign-in and take an expiring claim with the next number for this browser incarnation. Commit before contacting the fleet. Each retry takes a new number. Keep the allocation stable.
- Release a URL only after a second transaction confirms the same unexpired claim, equality with the current counter, identity, authorization, consent and exit version. Discard every losing answer. A delayed first may still create the disk or wake a run. No URL escapes. Never share or persist it.
- At revocation advance the same counter and persist that order on the pending end job. Retry that exact number and scope until acknowledged, including after a 503. Clear only a matching job. An end through 40 for A retried after an issuance at 41 for A and a stop at 42 for B still ends only A through 40.
- HTTP 409 `{"stopped":true}` means the live door refused registration under an applicable stop. Discard the attempt. Recheck eligibility and pending ends before claiming again. Allocation conflict remains 409 `{"conflict":true}`. Closure stays permanent.
- The URL contains a random one-use id registered at that live door for at most 60 seconds. A restart invalidates all ids. The door holds the order in memory for pending ids, sessions and sockets. The controller needs no durable stop record.

## Browser updates

Only a person can request an update on a named browser. Home forwards the current page origin when present. Account checks that origin on each request. The controller's `/open` with `update` returns status only, so Account omits `parent` on all three steps. The viewer makes a separate ordinary open for its own frame ticket.

Send `check` for an offer. After explicit consent, send the exact offer once to request an idle close. Only after `pending` may the caller send `follow` to reopen. Of these three steps, only `follow` may carry the exit login. Never retry confirmation on an uncertain answer or use a viewer URL as evidence of an update.

## Agent grants

When an agent goes first, send `agentWho` instead of `who` on `/first`, either `"agent"` or a grant scope. This provisions the disk without opening a viewer or starting the browser. After committing `{"provisioned":true}`, separately claim `/agent` with a new order.

Account can supply an optional `who:"agent:<grantId>"` on `/agent`. Use a fresh opaque ID of 1–128 ASCII letters, digits, underscores or hyphens for each independently revocable grant. Keep it stable for reconnects. Reserve `agent` and all of `agent:` for automation. For an unscoped grant omit `who` as before. Install the new door on every host, then update all controllers before using the new field.

Use the WSS URL once. Native clients may omit Origin. If sent it must be the exact HTTPS origin of the run. In the door examples `who` identifies the signed registration's scope and never goes into a header or separate query parameter.

Before revoking a grant, stop issuing it, discard late responses and record the end job. Retry `/end` with the same `who` and `order` until confirmed. The order closes that grant's sockets and invalidates its tickets issued through the cutoff. It does not prevent a subsequent new grant. `who:"agent"` covers all agents including unscoped ones, a sign-in covers its person and watches, and explicit `null` covers everyone.

## Exit logins

`/endpoint/read {endpointId}` says how a registered proxy takes its login, never the login or the address. Account asks before every `/first`, `/open` and `/agent` that carries one, and sends it only on `requiresCleartextAuth: false`. `null` means the fleet does not know the exit. `allowCleartextAuth` is the fleet operator's own permission and changes nothing for Account.

## Exit selection and application

Account owns the authorization check. Reserve one device for one browser through cutover. Use a fresh opaque fleet device ID and deliver the public key on enrolment. An exact retry keeps the same key and last heartbeat. An owner or key change requires a fresh ID. Only a beat starts the 90 s online window. Removal retires the ID permanently, stops any bound holder and clears its selection. Retry removal until acknowledged, including a 409 if a new binding raced the request. Later opens wait with `no exit: device removed` until a new selection.

Read `/exit/read {browser}` before changing the selection.

| Field                                     | Meaning                                                                                                                                                                                    |
| ----------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `exit`, `version`                         | Intended device or proxy in the existing v1 shape, or null. Version starts at zero for no record and increases on changes including removal. An existing unversioned binding is version 1. |
| `applied`, `appliedVersion`, `generation` | Exit of the active host unit and its version, plus the opaque run ID. All three are null without a confirmed start. Compare generations for equality only.                                 |
| `unconfirmed`                             | A spend exists but the controller could not confirm its start. This includes a host that did not answer. Do not infer that it is safe to change a live route.                              |
| `verified`, `expiresAt`                   | Fresh signed observation on the applied route and its expiry in Unix milliseconds, or false and null without evidence. An expired observation can retain its past expiry.                  |
| `switching`, `waiting`                    | The prior holder must hand back the profile. A separate nullable reason identifies an offline or removed intended device.                                                                  |

Show **carrying** only for the expected generation and setting when applied and intended versions agree, switching is over and the verification is still fresh. Expire the display locally even when polling fails. A device may receive a target before the signed check succeeds because connecting is a prerequisite. A target, heartbeat or grant alone says nothing about traffic.

For an idle browser use the existing `/exit {browser,exit}`. A change under a holder returns 409. An identical selection is safe to retry. For an immediate change, warn that restarting loses live page memory, gate new opens, and send `/exit {browser,exit,applyNow:true,ifVersion}` with the version read. A missing or invalid comparison is 400. On 409 read again before deciding. On a lost answer repeat the same body. Success acknowledges the version and the stop order. The reply keeps `applies:"next-start"` because the existing run is never rewired. Keep showing the old applied exit while confirmed. Poll until `switching:false`, recheck the intended version, then use ordinary open with the selected endpoint's login if required. There is no automatic start. `/end` revokes sessions and `/close` deletes a browser as before.

Deploy the supervisor, slot drop-in and pool together. Upgrade every controller before enabling changes and require the versioned response. Older controllers may ignore the new request fields. Old starts without pinned exit metadata cannot prove a route or receive a device target. Hand them back before enabling device use. An unconfirmed old run with a pending selection can be restarted with a conditional apply of that selection.

A thread view always uses `/open` with `watch:true`, the person's `who` and the stable `tab` ID. A live address includes `browser.html?tab=…&pin=1&door=…`. Add the frame's `parent` before navigation. If the caller supplies the tab in the URL itself, it can omit the body field. On `{asleep:true}` keep the last picture marked stale. Only retry as a watch. On `{closed:true}` discard it.

Enable this caller last. All controllers must understand `watch`, all doors must mark it and all pools and guests must honor it. Older controllers may accept the field and do an ordinary open.
