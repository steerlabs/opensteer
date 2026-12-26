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

## What you see

The conversation shows what you said, what it answered and what it chose to tell
you. While you wait, you see what it writes as it writes it, like texts. Your phone
notifies you of the answer, not of each text on the way. If something it was doing
fails, the conversation says so. **Stop** stops everything it has at work, also what
it handed to other tasks.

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
its automations pause. Nothing is deleted. Open it from Done and text it to bring it back: it
turns on again what still makes sense. Marking its task Done does the same, so an agent
can do it for you.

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
