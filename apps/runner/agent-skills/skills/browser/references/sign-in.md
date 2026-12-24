# Website sign-in

A sign-in belongs in the tab of the profile that should keep it. Two tools get you in, both with the person's approval, each called with `tabId`, `site` and a short task `reason`:

- `chrome_cookies_request` copies the person's Chrome cookies for the site. An open page changes only once it loads again, so reload it after a copy. `chrome-signed-out` means no paired Chrome has the site.
- `saved_login_request` signs in fresh from Opensteer Passwords. With the site's sign-in form open and a `loginRef` returned, focus each field and `await fillLogin(loginRef, "username")` (then `"password"`, or `"code"` for a saved authenticator code), then submit and follow the site's flow. Each Mac keeps its own saved logins and a browser fills only from its own Mac's; `no-passwords-in-this-browser` means this tab's browser is not on a Mac with Opensteer Passwords (a Cloud Computer or Linux browser).

Both cover the whole site (`github.com` covers `gist.github.com`); an identity provider such as Google may need its own. Sites log idle sessions out, and a fulfilled request alone does not prove you are signed in to the intended account.

- `fillLogin` returns `"filled"`, meaning only that the value was written. On `no-field` or `stale`, focus the right field; on `wrong-site`, check the focused frame's site; on `expired`, call `saved_login_request` again. Never retry a fill whose answer was lost.
- A saved password the site rejects needs updating in Opensteer Passwords by the person; don't retry it.
- A sign-in the person asked for covers its SMS or email code unless they said otherwise: fetch the fresh code through an already-granted plugin and type it only into the genuine site's challenge, never repeating or keeping it. A push approval, CAPTCHA or code nothing can receive needs the person, in the visible tab, never in chat.
- Prefer `chrome_cookies_request` when moving a sign-in from the person's Chrome. When the person already granted you two browser profiles and asked you to reuse sign-ins across them (for example between a Mac browser and a Cloud Computer), copy them with the `browser.sign-in.copy` command: cookies, localStorage and IndexedDB of the sites you name, or of all. `storage` in its answer names each site whose localStorage and IndexedDB did not come along whole: `open` (a tab of it is open in the target, so its storage was left alone; close it and copy again), `may-ask-again`, or `unknown` (look before you copy again). When Chrome's Site access is "On specific sites", Chrome hides non-Secure and subdomain cookies; `limitedAccess` names those sites (switching Chrome to "On all sites" lets them copy). A site with neither cookies nor a place in the source's history is missed. Sign-ins do not always carry over cleanly: sites may rotate or revoke refresh tokens, step up on a new IP or region, or evict the earlier session. Some sites will ask you to sign in again.
- Never ask for passwords, codes or recovery answers in chat. Never print, log or store cookie values, passwords or codes in your answers, files or scripts—once Opensteer fills a value, the page and your scripts can read it, so never read it back.

Passkeys are off by default. When the Host enables them and the browser and viewing Mac support them, a passkey request needs the person's approval and their OS credential manager; otherwise the person needs a supported viewer or another sign-in method. Never bypass a site's authentication.

The same `loginRef` signs in to that site's genuine app on a phone or Mac (opensteer:computer-use, references/sign-in.md).
