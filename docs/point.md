# Point and ask

Point and Ask adds a picture or highlighted text to a task. For example, select a row on your
MacBook, ask the agent on your Mac mini to look into it, and open the task on your
iPhone to read the answer or reply.

## Picking on a Mac

1. Open the desktop app and sign in to your Home. Move your pointer to the display you want.
2. To ask about text, highlight it in the source app first. Press **⌥ Space** or
   choose **File → Point and Ask…**.
3. When the selected-text chip appears, press **Return** or click the chip to include
   the text. For a picture, click an outlined item or drag across the frozen display.
   Escape or a right-click cancels.
4. Review your selection. Click a picture to enlarge it. Use the shortcut again to
   include another selection. Remove anything you don't want.
5. Type your question. Confirm the destination, then press Return. Shift-Return adds a line.

In **Settings → General → Behavior**, turn off **Point and Ask** to disable the
shortcut, menu command and viewer picker on this Mac. This setting applies to
Standard and Custom. **File → Point Settings** has the same switch and shortcut
choices even if your custom interface leaves them out. Choose **No shortcut**
to keep using the menu command and viewer picker without a global shortcut.

Opensteer Computer Use needs Screen Recording to freeze the display. Accessibility
lets the picker suggest an outline or offer highlighted text when the app exposes it.
You can always draw the box yourself.

In the web or desktop workspace, choose **Point and ask** in a live streamed page,
Mac window, or phone viewer. Drag with a mouse or finger on the frozen picture.
The gesture stays in the picker. On a Mac showing a local native browser tab, use
the global shortcut. The native iPhone app can continue a task. This feature does
not capture other apps on the iPhone.

## Where the message goes

A visible personal task in the workspace is the initial destination. Invoking
Point from another app starts with **New task**. You can change this before
sending. Choose the execution computer, model and access mode for a new task.
The computer must already be connected to your Home and able to run that engine.
The picker offers personal tasks. Tasks started through connected agents and
tasks in Done are excluded. If the selected task becomes unavailable, choose
another destination before sending.

Picking alone starts no task. Ask creates a normal task. Reply sends to an existing
one without replacing any draft there. Queue adds input behind a busy task. Opensteer
opens the conversation after sending. Use its usual Steer control when the engine
supports it. Approvals, failures, further replies and Stop all live in that task.
Sign in to the same Home as the same person on another device to continue it.

## What you share

The standard interface keeps selections local until you send. Highlighted text
appears as a quote above your question, attributed to its source. The image attachment name
uses the source label you see, such as `Notes selection.jpg`. The image follows
normal attachment storage and task history. Check for private information before
sending. A suggested outline uses only geometry. A hand-drawn area can include
anything visible inside it, including sensitive information or other windows.

Each selection also tells the agent where it came from. An enrolled Mac names an
identified app. A viewer names its window's app, phone display or a browser document
whose identity matches the viewed page. A page reference includes its address. A
reference grants no access: the agent decides whether it needs the source, and the
usual device access and approval checks still apply. An image is a moment in time.
It carries no durable locator for an item that moves or changes.

Your active interface receives the picture or highlighted text as soon as you
pick it. A custom interface can read that selection and draw the floating prompt
over other apps, even if you later dismiss it without sending.

## Custom interfaces

Subscribe through the optional desktop bridge method `onPoint(deploymentId, listener)`
while signed in. Dispose the returned subscription when the login changes. A pick
comes from a native action. The callback receives the event, a function to raise
the workspace and a function to resize the floating panel. Each crop contains
either `jpeg` or `selectedText` with an optional `trimmed` flag. A null crop
dismisses the preview. When the event includes a panel name, the workspace can
open it once with `window.open("about:blank", event.panel)`. Reuse the open
composer for additional selections. The [Point provider](../apps/web/src/components/point/point.tsx)
handles this for both Standard and Custom.

The `@opensteer/client/composer-shelf` package exports `PointSelection<Image>`,
`pointPixels`, `pointImageName`, `pointPlaces` and `pointTasks`. A picker supplies a
local image or text, a unique ID, a source label and optionally a standard place
reference. Use `pointBody` to quote text with its source label. Each image gets an attachment.
References to the same place can be combined.
Use the existing task creation and reply paths. A point needs no new model tool,
agent session, transport or database record.
