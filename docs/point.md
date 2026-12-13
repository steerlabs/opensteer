# Point and ask

Point puts a picture of what you mean into a task. For example, select a row on your
MacBook, ask the agent on your Mac mini to look into it, and open the task on your
iPhone to read the answer or reply.

## Picking on a Mac

1. Open the desktop app and sign in to your Home. Move your pointer to the display you want.
2. Press **⌥ Space** or choose **File → Point and Ask**. You can change or turn off
   the global shortcut under **File → Point Shortcut**. If another app already has
   the shortcut, use the menu or select **⌃ ⌥ P**.
3. Click an outlined item or drag across an area of the frozen display. Escape or a
   right-click cancels. Screen Recording is required for Opensteer Computer Use.
   Accessibility lets the picker suggest a box when the app exposes the item.
   You can always draw the box yourself.
4. Review the picture. Click its thumbnail to enlarge it. Use the shortcut again to
   include another area, even in the same app. Remove any picture you don't want.
5. Type your question. Confirm the destination, then press Return. Shift-Return adds a line.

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

The standard interface keeps the crop local until you send. The attachment name
uses the source label you see, such as `Notes selection.jpg`. The image follows
normal attachment storage and task history. Check for private information before
sending. A suggested outline uses only geometry. A hand-drawn area can include
anything visible inside it, including sensitive information or other windows.

**Include source** adds a reference and starts off. An enrolled Mac can name an identified app. A
viewer can name its window's app, phone display or a browser document whose
identity matches the viewed page. A page reference includes its address. The usual
device access and approval checks still apply. An image is a moment in time.
It carries no durable locator for an item that moves or changes.

A custom Home interface receives a Mac crop only after you confirm sharing it
with that interface. Once shared, the interface decides how to handle it.

## Custom interfaces

Subscribe through the optional desktop bridge method `onPoint(deploymentId, listener)`
while signed in. Dispose the returned subscription when the login changes. A pick
comes from a native action. The callback receives an event and a function that
raises the workspace. A null crop dismisses the preview. The optional panel permit
is reserved for the bundled interface. A custom build can use its own composer.

The `@opensteer/client/composer-shelf` package exports `PointSelection<Image>`,
`pointPixels`, `pointImageName`, `pointPlaces` and `pointTasks`. A picker supplies a
local image, a unique ID, a source label and optionally a standard place reference.
Each image gets an attachment. References to the same place can be combined.
Use the existing task creation and reply paths. A point needs no new model tool,
agent session, transport or database record.
