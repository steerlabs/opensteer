# Opensteer Passwords

Each Mac keeps its own saved logins and cards in its own Secure Enclave vault (the Opensteer Passwords helper), whether that Mac is the main computer or a device. A website in a Mac's browser fills only from that Mac's vault: the vault is the browser target's own Runner (`SavedLoginService`, `apps/host/src/browser/saved-logins.ts`), and the Home keys every operation, lease, wait, probe and offer by that Mac, so two Macs fill at the same time without answering for each other. A genuine Mac or phone app (no browser tab) is served by the main computer's vault; a lease types into a Mac app only on the Mac whose vault released it, and into a phone app only when it was approved for an app, never for a browser tab. Saved logins also let the person fill/save logins in Opensteer browser pages. Saved cards work only in websites in a Mac's browser (no remembered grants; 30-minute approval+fill deadline; import is passwords-only). An approval names the Mac whose saved login or card it uses ("Saved on …") everywhere but on that Mac. Contracts: [passwords-broker.ts](../packages/protocol/src/passwords-broker.ts), [person-fill.ts](../packages/protocol/src/person-fill.ts), [password-sign-in.ts](../packages/protocol/src/password-sign-in.ts).

## Promise and limits

- **Post-fill visibility:** authorization and input results never return saved values, and TOTP seeds stay in the broker, **but** after a browser fill, page scripts and any agent with page/CDP access can read the filled value. Agents are instructed never to read back, print, log, copy, or save filled values; this is a behavioral boundary, not technical secrecy after filling.
- **App delivery:** does not cryptographically verify app-to-site association (agent judges package/publisher); secure-field reads suppress values, but screenshots and non-secure fields show whatever the app renders.
- **SMS / email sign-in codes:** a person's request to sign in covers retrieving that sign-in's fresh code from an already-granted integration and entering it into the genuine site/app without re-prompting (unless the person forbade it). The code must never be repeated in replies or retained, and never authorizes an Opensteer Request or grant.
- **No recall:** revoking or turning off Passwords cannot recall already-typed input or sign a site out.
- **Vault locality & loss:** each Mac's Secure Enclave vault is device-only with no backup, sync, or migration: a login saved on one Mac is not available in another Mac's browser, and a Cloud Computer or Linux browser has no vault at all (`saved_login_request` and `card_request` answer `no-passwords-in-this-browser` there). Removing a device ends the Home's waiting sign-ins and offers for its vault; the vault itself stays on that Mac. Restarts/updates keep keys; losing/erasing the Mac or running Start Fresh destroys the vault permanently.
- **Swift strings:** Swift `String` values cannot be securely zeroed in memory; keep unlocked vault handles and password lifetimes minimal on one actor.
- **PSL parity:** Swift deliberately refuses hosts where PSL wildcard rules and `tldts` differ; update compiled PSL and `tldts` together ([password-site-parity.test.ts](../packages/browser-profile/src/password-site-parity.test.ts)).

## Asking the person

A connected agent's `saved_login_request` and `card_request` always open a Request and ask the person, whether or not that Mac has a login or card saved for the site, so the agent cannot learn which: it gets the same pending result (with a real `requestId`), waits on the person the same way, and on Not now gets the same `declined_by_person`. With nothing saved, the person's card says so ("Nothing saved for amazon.com on Studio Mac." or "No saved card on Studio Mac.") with where to add one in Passwords on that Mac, and offers only Not now; Allow appears only when there is something to allow. Only the Mac knows the difference: the Home opens the Request before it asks the Mac (`login.authorize` with `alwaysAsk` for logins; every card use asks), and the Mac keeps an empty choice open instead of ending the sign-in. A Run's own sign-in still answers `no-saved-login` or `no-saved-card` at once, so it can offer to add one (see [known limits](known-limits.md)).

## Filling a field

Browser fills bind the focused element before broker release and never retry an unknown outcome (open shadow roots work; `contenteditable` and closed shadow roots do not). Logins require a committed HTTPS origin on the approved site (including out-of-process frames); cards may fill a cross-origin embedded HTTPS payment frame while the top-level merchant remains approved. Desktop main rechecks authority, focus, and origin before dispatch, and the main-world setter rechecks element identity.

## Filling for people

A person fills their own saved login from any viewer through one path: the runtime binds the field the person activated, offers logins only to that viewer, and desktop main releases values broker → desktop main → page on the vault Mac (Host, Runners, and viewers carry only IDs, usernames, and status). After insertion, page scripts and agent JavaScript can read the value as if the person had typed it.

Native fills on the vault Mac require fresh OS presence (Touch ID / Mac password) and refuse rather than downgrade if the native view is missing; mobile viewers require device-owner authentication. A person fill never creates an agent grant or lease.

## Saving for people

Only pages in a Mac's own browser offer to save logins the person typed by hand, into that Mac's vault (version 1 adds new logins only: never edits existing logins, never offers changed passwords or two differing passwords, and never grants agent access). Saving requires attributable person input (never agent/script writes); an agent listener can still alter a typed value before submit, which is why Save is strictly insert-only. Only the originating viewer can answer the offer, and agent activity or viewer navigation withdraws it.
