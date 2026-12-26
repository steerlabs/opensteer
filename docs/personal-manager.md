# Personal manager

A personal manager is someone you text who keeps your life and work moving. It
looks at your mail, calendar and tasks, does what it can by itself, hands work to
other tasks and writes to you when it needs you. It asks before it speaks for you
to someone else, spends your money or does something that can't be undone.

## Set one up

Choose **Personal manager** above your tasks, pick the AI account and model it
should use, and send the first message. Your strongest model works best. The
manager wakes on its own through the day and uses that account each time.

It can use what your other tasks can: the accounts and plugins you connected, your
devices, and the files and commands on your main computer. See
[What agents can use](what-agents-can-use.md) to choose what it may do without
asking.

It stays above your tasks, with a dot when it has texted you. Rename it like any
task, or tell it what you want to call it.

## Ask it to run a team

Send this once, in the manager chat.

> Be my personal manager. Keep a team going day and night for product, support,
> growth and money at my startup, and my calendar, mail and errands. Start with
> what’s due or stuck. Split the work as you see fit. Use what’s already
> connected. Keep notes in Agent home. Wake on changes and check the gaps
> occasionally. Set up all automations directly from this chat so Turn off stops
> the team.
>
> For now, read, check and draft. Leave outside actions to me. Interrupt me only
> for money, promises to others or something I can’t undo. Ask once in the task
> doing the work, with the exact proposal. Keep everything else moving. No
> reports unless I ask.

One customer message might give two tasks work. One drafts a reply while another
tries to reproduce the bug. If the customer wants a refund, the task with the
order asks you about that amount. You can leave the question open while the
other work goes on.

Start with read-only tools in [Settings](what-agents-can-use.md) and keep drafts
in Agent home. A message alone can't limit access to accounts, apps or files.
Only connected sources can bring in work. For example, Calendar on your Mac
needs the Mac awake.

## What you see

The conversation shows what you said, what it answered and what it chose to tell
you. While you wait, you see what it writes as it writes it, like texts. Your phone
notifies you of the answer, not of each text on the way. If something it was doing
fails, the conversation says so. **Stop** interrupts its current work, including
jobs it handed out. The next automation can wake it again.

Its other work is out of the way. To read all it did, open the menu under its name
and choose **Work log**. Each time it woke by itself is one line there. The next time
you open it, you see the chat again.

It never marks itself unread for work you didn't ask about. You hear about a
message it sends you, an answer you are waiting for, a request and a failure.

## Make it yours

Tell it how you want it to work. It writes that down in `manager/AGENTS.md` in Agent
home: its name, where your lines are, how you like things and what wakes it. You and
your agents can edit that file. It wins over what Opensteer ships with, the
`opensteer:manager` skill.

It sets its own schedule with ordinary automations, which you can see, change and pause.

You can have more than one, such as one for the studio and one for home. Ask any
agent to start another. Each works in its own folder.

## Turn it off

Open Settings > General and choose **Turn off…** beside its name. It stops working and
its automations pause, including those it set up directly in tasks of their own.
Independent tasks and plugin schedules keep going. Nothing is deleted.

To bring it back, open it from Done and text it. It turns on again what still
makes sense. An agent can turn it off for you by marking its task Done.

To have none at all, do nothing. Nothing runs until you send the first message. **Suggest a personal
manager** in Settings > General takes the offer off this device.

## Memory

Every task knows you through the `## Memory` section of `AGENTS.md` and the notes in
`memory/`, both in Agent home. Any task saves what it learns about you there, and
corrects or forgets what you ask it to. A manager also keeps all of it true and short.
Without one, nothing works on it in the background.

## Build your own

Nothing about a manager is special to the app. `thread.start` with `chat: true`
starts a task that reads as a conversation, and `thread.chat.set` turns any of your
top-level tasks into one. An agent can do both. A
[custom interface](plugins-and-custom-ui.md) reads what was said in it with
`thread.items.page` and `view: "chat"`, and can draw it another way or leave it out.
