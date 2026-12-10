# Profiles

Existing tabs keep their identity (`profile` in `tab_list`). Choose an identity only when calling `tab_open` (ask the person only if intent remains ambiguous after checking):

1. **Signed-out / throwaway work:** `tab_open({ target: { kind: "page", url, guest: true } })`. Discards state on close and is unshared; never have the person sign in to Guest for work they expect to keep.
2. **Work as the person / persistent state:** call `browser_profile_list` and open the fitting profile (`tab_open({ target: { kind: "page", url, profileId } })`) — matching site/account name, already used in `tab_list`, or general profile (e.g. Personal, Work). A profile name never proves login; check the site and use [sign-in](sign-in.md) if signed out.
3. **None fits** (person wants a new profile, or work needs a separate identity/second account): call `access_request` (`reason`, `ask`: `{ kind: "browser-profile", name }` to suggest a new one in 1–2 plain words, `{ kind: "browser-profile", profileId }` for an existing one, or `{ kind: "browser-profile" }` to let the person choose). Only the person creates or chooses profiles. Open the returned profile (which may differ from your suggestion) before signing in. Pending gives nothing (don't poll, repeat, or substitute); decline means carry on without it.

- Profiles belong to the owner and share one browser across tasks and the person.
- A profile opens only on its home computer (check `browser_profile_list`), never moved or substituted. If offline or needing an update, report that and stop — never fall back to Guest or another profile/computer.
- Guest sign-ins cannot be promoted or copied to a named profile.
- Manage profiles via `opensteer_command` (`browser.profile.rename`, `browser.profile.delete`, `browser.history.clear`, `browser.history.remove`, `browser.site.remove`). Use `opensteer_request_list`/`opensteer_request_withdraw` for open Requests.
