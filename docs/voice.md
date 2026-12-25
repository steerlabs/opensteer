# Voice

Start a call from the screen you are working on. Your draft stays in place.
Use Voice history to read earlier conversations or change the AI account,
model and access mode on the computer that runs your calls. Dictation still
puts words into a draft. Voice talks to the agent.

For example, while looking at an automation you can say “Pause this one, show
me its last run, then go back.” The agent can inspect the current screen,
use the automation tools and open the run. What it can change depends on the
same permissions and approval rules as other agent work.

## What lives past hang-up

- A call owns the microphone, a single running agent and the ability to
  navigate the calling app. Ending the call releases these. Work running
  directly in the call can stop when you hang up.
- A private conversation keeps history and receives answers or task results
  between calls. It stays out of the task list. A new call can replace a live
  call. If the agent is processing a reply between calls, the app waits up to
  ten seconds and then asks you to try again.
- An existing or newly delegated task can continue independently. Task and
  automation tools require an explicit task when used from Voice. The agent
  can choose whether to work directly, contact another task or delegate work
  to a different model or engine.

Voice keeps using the computer that owns the conversation. Going offline or
signing out leaves that choice in place. If you remove that computer, open
Voice history. **Start fresh** names the account and computer for a new
conversation and starts it with approvals required. Earlier histories remain
readable. Their conversation state and permission choices stay with them.

## When a request goes quiet

On a Codex call the speech service can hear you without passing the request
to the agent. If you see **Request unconfirmed**, Opensteer has no matching
handoff receipt. After eight quiet seconds, the app also asks the call to
announce the missing confirmation. A receipt can still arrive later. Check
the result before repeating an action. Opensteer never sends a second command
from a caption.

The app holds back the speech service's own answers while it waits for the
agent to speak. The agent can still tell you about earlier work. Those updates
do not confirm a new request. A handoff means the request was passed along.
Only a result tells you what changed.

## How the agent sees the app

The app sends compact changes in focus and pending request IDs. The agent can
read `opensteer_state` with `area: "view"` for the calling app's screen: what
is open, the focused object, ordered visible IDs, overlay and available
navigation actions. Any of your agents can read your open screens this way.
A call's agent has only the app the call is on. If the view changed, `atSpeech` gives the view captured on the first speech
event or caption for that utterance. This can lag the start of speech.
The app reports whether there is a draft without including its contents.
Custom navigation labels are visible to the agent on this read.
On web, the agent can reveal the sidebar, open Search and inspect the visible
results. On a phone, Voice uses the current drawer or docked sidebar. The
view has room for 32 actions. Custom pages take priority over shortcuts to
individual Settings sections when space runs out.

`show_to_person` can open a task, tab or supported reference, or use an
advertised action with its view revision. During a call only the calling app
can answer.
A stale action yields the current view. If the app cannot confirm an outcome,
the agent can read the view again. The Host never replays navigation on
reconnect. A personal confirmation still needs the person.

Custom [web and desktop pages](../apps/runner/agent-skills/skills/interface/references/web.md)
can describe their view with `useWorkspaceView`. The [phone sidebar](../apps/runner/agent-skills/skills/interface/references/phone.md)
exposes labelled local page destinations from its current tree. A custom UI
must keep the call controls and describe any additional local navigation it
wants Voice to offer. The agent has no generic click or form submission tool
for the app.

## Engine support

Codex with a supported ChatGPT sign-in currently provides realtime audio.
An engine that provides the same capability implements
[`HarnessVoiceCall`](../packages/harness/src/types.ts) and declares
`voiceCalls` on the driver and adapter. This includes a WebRTC peer and
compatible transcript and turn events for the app's current
[media adapter](../packages/client/src/voice/codex-provider.ts).
The engine owns speech, tool calls and conversation continuity. Client
captions never submit another copy of a request. A text-only engine can
handle delegated work without implementing audio.
