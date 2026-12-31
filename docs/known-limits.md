# Known limits

## Computers and tasks

An Opensteer account has one main computer, a Mac or a Cloud Computer. Other devices
connect through the same account. Each task runs on the computer chosen when it was
created. A task on the main computer moves along when you change that.

Relative file links start in the task's working folder. Files in Agent home move
with it when you change main computers. Links from before an earlier move may
need updating if Opensteer did not record the original location. Other folders
stay on the computer where the task ran. The computer holding the file must be
online and the file must still be inside an authorized folder.

A message carries files up to 25 MB each. A larger one added in the web or desktop app goes
to the folder `Uploads` in the task's working folder instead, on the computer that works on the
task, and the message names it there. The phone app refuses larger files.

Published HTML visuals and the local images they include are saved with the
conversation. They can be viewed while the task computer is offline, as long
as Home is reachable. They use inline scripts and styles. External images in
Markdown load only when you choose to load them.

**Switch** in Devices moves your Home to another computer. Keep both computers online until it
finishes. Your files go first, while you work. Then agents pause until the rest has moved,
and go on by themselves: one that was in the middle of something is told what was cut off
and may have taken effect. With an older app on either computer they pause for all of it.
Your tasks and automations move along. Packages in a `node_modules` folder with a lockfile
beside it stay behind and are installed again on the new computer. An Agent home that is
already there is kept beside the new one.
Each task goes on with its messages so far, on the AI you chose for it. The sign-ins to
your AI accounts stay on the computer they were made on, so sign in once on the new
one. Several accounts of one provider stay several, each with its own sign-in. Until its
account is signed in, a task keeps what you or an automation send it, asks for the sign-in
and goes on by itself afterwards. An automation that came due several times wakes it once.
A wrong key or an account without credit is not waited for: that fails, and you send it
again. What a task had left running on the previous computer ends there. A task
that works in a folder outside Agent home stays on the previous computer with that
folder. So does one whose last run, or an automation that runs all the time, was never
confirmed as stopped, until that computer confirms it. Either can go on at the main
computer when you choose **Continue on** in the task. If you choose it while the previous
computer is off, such an automation can run on both until that computer is back. A
script that needs the previous computer fails on the new one.
The previous Mac stays connected as a device. Moving off a Cloud Computer turns it
off and ends any subscription for it. You may lose its browser and the sign-ins
saved there.

**Start new on this Mac** creates an empty Home. Your previous tasks, automations
and files do not transfer, and the account loses access to the previous Home.

If your Account offers a [Linux workspace](linux-workspace.md), its programs and
files live on a separate disk. When you move off a Cloud Computer, we keep that
disk for at least 30 days. After that we can delete it. If you delete the Cloud
Computer yourself, you also delete that disk.

An Ubuntu Cloud Computer has no screen of its own. Agents work there with the
shell and the Cloud Browser, and cannot control desktop apps on it.

An [extra computer](linux-workspace.md#extra-computers-for-heavy-work) that an
agent reserves and opens over SSH uses your computer’s files and sign-ins
directly, not a copy. Stopping it does not undo changes it made to those files.

Restoring a disk returns it to the time of its snapshot. [Self-hosted Linux Homes](../deploy/home/README.md)
use their own backup and restore process.

A self-hosted Linux Home that updates by itself trusts whoever serves its update feed.
The manifest there decides which images it runs. A Cloud Computer takes only the
release its Opensteer account names.

## Devices and sign-ins

- The web and desktop apps, like the phone app, show the tasks they last saved before the Home
  answers. A browser you signed out from another device clears them once it reaches the Home;
  without a connection it still shows them, for up to 7 days after its last contact.
- Agents using the same browser profile share its sign-ins. The [Chrome extension](../apps/browser-extension/README.md)
  can transfer a site's sign-in from a Chrome profile. Your Chrome tabs stay in Chrome.
- After a Home is restored from a backup, a further cloud browser that it finds but didn't
  order itself stays closed to agents until you give it to one. No step yet opens it to all
  agents at once.
- [Saved logins and cards](passwords.md) stay on the Mac that saved them. That Mac
  must be online to fill them, even when you approve a request from your phone.
- Agents can use an iPhone's photos, location, calendar, contacts and reminders only while
  Opensteer is open on it. Its screen goes through a Mac and doesn't need the app open.
- An iPhone screen added on its own appears separately from that iPhone. To join them, open the
  iPhone's page in Opensteer on the Mac and choose **Set up** for its screen.
- With no contact to your Home, a phone still lists the tabs it last knew, and those in its
  own browser keep working. A tab on another computer opens when that computer is back.
  The phone keeps no copy of Guest tabs, only that you closed one until your Home knows.
  An update of the phone app can drop what you opened or closed since the phone last reached
  your Home.

## Interrupted work

With `pcc run --bring PATH`, each named file or folder replaces the whole path
on your computer. Each replacement stands even if a later one cannot finish.
The command prints where it kept the previous version,
including edits made here during the run. Pause other writers until the return
finishes. A program with a file open can keep writing to the saved version.
Inputs are read at different times. Large ignored folders can be read over the
network while the command runs. See [extra computers](linux-workspace.md#extra-computers-for-heavy-work).

[Stopping an agent](connecting-an-agent.md) leaves completed actions in place. A
[plugin](plugins-and-custom-ui.md) it made rests with it until you resume the agent.
If a computer goes offline, Opensteer may show **Stopping** until it can confirm the result.
A direct browser connection counts as ended after about half a minute; what it was at on that
computer may still finish when the computer is back. If a page has stopped answering by then, the
script that keeps it busy is stopped, even if it is the page's own. Under a dialog nothing is
stopped: your answer counts, and a script that waits for it goes on.
When you disconnect an agent or lower its access, everything left running in the tasks it made
or worked in is stopped, also what you had started there. On a computer that is away it ends
once that computer is back. Until that is confirmed, a program you start in such a task
meanwhile can be stopped as well.
On Linux that includes the services such a task set up. Only a service that names its task is
known to Opensteer, and of one computer no more than 256. A macOS launch agent goes on, and the
task does not list it. Stop it on that Mac.
If the outcome is unknown after a stop or move, check the last action before repeating it.
