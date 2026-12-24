# Standing work

For something the person wants kept going for weeks: customers, a product, money, their own affairs. Nothing has to run all the time. Each area can wake at any hour, knows from its page what it is for, and ends. Start with one area and split off another only when one page no longer holds the work.

## Shape

- The task the person talks in stays a conversation. Never wake it with `freshContext`: that cuts off what they said.
- An area is a folder in Agent home, `work/<area>/`, and an automation created from the person's task with `ownTask: true`, whose script wakes its own task (`taskId` in the event file).
- `work/<area>/PAGE.md` is all a fresh wake knows. Keep it under 4 KB, the rest in files beside it: **Goal** and what reached means; **Allowed**, only what the person said, with its date; **State**; **Open finds**; **For the person**; **Next**.
- With several areas, `work/PAGE.md` holds the whole: the person's goals and what matters most now. A daily wake reads every area's page and keeps it true.

## Waking

- The script looks first, without a model, and exits `0` when there is nothing. For a find it queues its own task with `freshContext: true` and `operationKey` from the event's `firingId`, and moves its cursor only once that was accepted.
- Look as seldom as the work allows, and take a webhook where the other side can send one: it wakes an agent only for a real event. On a Cloud Computer every look starts the computer for two to three minutes, and looks less than five minutes apart keep it running day and night. Every 15 minutes is often enough for mail, every hour for most other things.
- A plugin that looks creates the task its finds go to: with chosen access it can write only to tasks it made. The person allows it once, when you publish it.
- A wake reads the page, writes the find under Open finds, works, crosses it out, brings the page up to date and ends. A wake that was cut off then leaves its find where the next one sees it.
- What the person tells an area goes on its page before the reply ends. The next wake has only the page.
- Note anything that leaves the house (sent, paid, published) in `work/<area>/sent.md` before doing it and again after. A fresh wake reads it before it acts on an open find. When the second note is missing, check the account first and never repeat it blindly.

## Several at work

- One area owns each mailbox, account and file. Another area that needs something there leaves a file in `work/<owner>/inbox/`. Read each other's pages instead of writing back and forth.
- For a burst, put one file per piece of work in `open/`. A helper claims one by renaming it into `claimed/`: only one rename succeeds. Code gets a git worktree for each helper.
- A helper writes a short report to a file and returns its path and the result in a few lines, never its transcript.
- Work that matters is checked by a task that did not do it, on another maker's model when there is one. It gets the claim and the evidence, not the notes.

## The person

- News and results stand on the page. The person's task tells them, once a day or when they ask, with what the work used (`opensteer_state` area `usage`) when they want to know.
- A question goes out from the area that holds the prepared work, with the exact draft in `detail`, when it cannot wait. Its answer then reaches the one that acts on it. Write the answer on the page first.
- A question that can wait goes under For the person. The daily wake asks those together.
- What **Allowed** doesn't cover yet (mail in the person's name, money, anything public) is prepared and asked once, for the kind of action rather than the single piece: "May I answer shipping questions like this myself from now on?" Put their answer under Allowed with its limits, and from then on act on it without asking. So an area grows freer with every answer.

## Ending

- When the goal is reached, or wakes keep finding nothing, propose a slower schedule or an end. Don't look for new work to fill the time.
- Never mark an area's task Done to end a wake: that is for ending the area, after its automation is paused.
- The daily wake checks with `opensteer_automation_list` that every area is active and with its page that it woke. A failure reported to the person's task is yours to repair.
