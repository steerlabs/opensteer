# Profiles

Existing tabs keep their identity (`profile` in `tab_list`); identity is chosen only when `tab_open` opens a page.

- **Guest** (`tab_open({ target: { kind: "page", url, guest: true } })`) is signed out, unshared, and discards its state when closed. Guest sign-ins cannot be promoted or copied to a named profile, so the person should never sign in to Guest for work they expect to keep.
- **A named profile** (`tab_open({ target: { kind: "page", url, profileId } })`, from `browser_profile_list`) is the person's own identity with persistent state, shared by every task and the person in one browser. A profile's name never proves a login; check the site and see [sign-in](sign-in.md) if signed out.
- **To request access to a new or different profile**, use `access_request` with `ask` `{ kind: "browser-profile", name }` to suggest a new one in one or two plain words, `{ kind: "browser-profile", profileId }` for an existing one, or `{ kind: "browser-profile" }` to let them choose. The profile returned may differ from your suggestion. A declined request means carry on without it.
- A profile opens only on its home computer and is never moved or substituted. If that computer is offline or needs an update, say so and stop; never fall back to Guest or another profile or computer.

When asked to create a profile with sign-ins, use `opensteer_command` for `browser.profile.create`, then `browser.sign-in.copy` from the authorized source to the returned profile ID (see [sign-in](sign-in.md)).

Profiles are managed with `opensteer_command` (`browser.profile.rename`, `browser.profile.delete`, `browser.history.clear`, `browser.history.remove`, `browser.site.remove`).
