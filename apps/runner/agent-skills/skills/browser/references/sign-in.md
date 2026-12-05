# Website sign-in

Prefer an intended profile that is already signed in. Otherwise sign in inside the tab of the profile that should keep the session. Try these approval-gated tools before asking the person:

- `chrome_cookies_request` (`tabId`, `site`, `reason`): copies Chrome cookies for `site`. Some sites (e.g. banks) reject copied cookies — use `saved_login_request` instead. Fulfilled alone does not prove cookies arrived: on `cookiesStatus: "copied"`, reload and verify the account. `chrome-signed-out` means no paired Chrome has the site.
- `saved_login_request` (`tabId`, `site`, `reason`): signs in fresh using Opensteer Passwords (Home computer browser only; `main-browser-required` means this tab runs elsewhere). Open the sign-in form first; with `loginRef` (~1h lifetime), focus each field and call `await fillLogin(loginRef, "username" | "password" | "code")`, then submit and verify the account. Call again if logged out mid-task.

Both cover subdomains (`github.com` covers `gist.github.com`); external IdPs (e.g. Google) may need their own request. Finish the work before moving on since idle sessions expire.

- `fillLogin` returns `"filled"` (only proves value written). On `no-field`/`stale`, inspect and focus the right field; on `wrong-site`, check focused frame's site; on `expired`, re-call `saved_login_request`. Never retry a fill whose outcome was lost. If the site rejects the saved password, tell the person to update it in Passwords without retrying.
- A sign-in request covers its SMS/email code unless the person excluded it: fetch the fresh code through an already-granted plugin and enter it into the genuine challenge (never repeat or retain it). Push approvals, CAPTCHAs, or unreachable codes belong to the person in the visible tab, never chat.
- `pending` grants nothing; follow `next` and report `reason`.
- Never ask for passwords, codes or recovery answers in chat, or copy cookies manually. Opensteer fills saved values into the page without returning them; once filled, the page and your scripts can read them, so never read back, print or store them.
- Passkeys are off by default; when the Host enables them and the browser and viewing Mac support them, they need the person's approval and OS credential manager. Otherwise the person needs a supported viewer or another sign-in method.
- Same `loginRef` works for genuine native apps (see opensteer:computer-use `references/sign-in.md`). Payment cards use `card_request` + `fillCard` (see [cards](cards.md)); login and card refs are not interchangeable.
