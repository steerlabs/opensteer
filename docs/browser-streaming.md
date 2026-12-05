# Browser streaming

How a person sees and drives a browser tab that lives on another device. One picture path, one
input path, one flow control, and a picture a viewer can count on. The rules that govern sessions
and tabs are in [browser sessions](browser-sessions.md).

## Rules

1. **One picture path.** Every viewer of a browser tab (web, desktop, iOS, Android) receives
   pictures only over the media link (`/v1/media`, `packages/media`). The tab's control socket
   carries input, editing, clipboard, dialogs, cursor and surface facts. It never carries pictures.
   The page a person sees natively on the hosting Mac is not streamed at all.
2. **A viewer always gets a picture.** After a subscribe, a geometry change or a keyframe request,
   the producer delivers a decodable keyframe of the page as it is now, also when the page is
   static, hidden, occluded or in the resting window. When it cannot within the picture deadline,
   every viewer of that tab is told so with a reason. Nothing waits silently.
3. **One flow control.** The Host paces each viewer by its acknowledgements. Every hop keeps the
   latest picture, never a backlog: a viewer that falls behind skips to the newest keyframe. There
   are no frame windows, consumed watermarks or held screencast acknowledgements elsewhere.
4. **Nothing is negotiated.** No capability flags, per-session fallbacks or second paths. A client
   that does not speak this wire is told to update.
5. **Input does not wait on pictures.** Keyboard, editing and clipboard work whenever the control
   socket is admitted. Pointer input waits only while the picture shown is from before the current
   subscription, which rule 2 bounds. A refused input is answered and the socket stays open.

## Geometry

A picture and the input mapped onto it are only as good as the page's placement and capture
geometry, so these converge first.

- The launcher owns convergence. After every invalidation (navigation, renderer swap, resize,
  re-parenting) it drives placement and capture until both are set for the current document. A
  pass that is rejected ("Frame navigated.", a renderer swap, a timeout) is retried on the next
  commit or `dom-ready` and on a bounded backoff, never swallowed. A failure that persists is
  reported with a reason, never left as a null capture.
- A stream that owes a picture demands placement; it never waits on a null capture for something
  else to set it.
- The escalation below is the safety net. It must not be what makes the common case work: a page
  that navigated with nobody watching and is then subscribed without a resize gets its first frame
  from capture, within a second.

## Producer

A `TabStream` (`packages/browser-runtime-core/src/stream/tab-stream.ts`) runs for each streamed
surface. It is the only place that decides when a picture is owed and how to get one. It drives one
of two producers through `PageMediaSession`:

- **Electron** (`apps/desktop/src/browser/capture`): tab capture of the page's main frame in a
  hidden encoder window, encoded to H.264 (Annex B) by WebCodecs in a worker. Bytes go from the
  worker to the Runner over a `MessagePort` and never pass through the runtime.
- **CDP** (headless Chromium, Linux Homes, Cloud Computers): `Page.startScreencast` JPEG.

Compositor capture only produces a frame when the page changes, so a static page produces none.
The producer therefore always keeps its **last picture**: the worker retains the last `VideoFrame`,
the CDP driver the last JPEG. A keyframe request re-emits it at once as a keyframe.

A picture is **owed** when capture starts, when geometry changes (the retained picture no longer
matches), and when a keyframe is requested and nothing usable is retained. While one is owed the
`TabStream` escalates, each step only if the picture is still owed:

| After    | Step                                                                                                                                                                                                                      |
| -------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 0 ms     | Ask the page to paint (`invalidate`).                                                                                                                                                                                     |
| 150 ms   | Ask again.                                                                                                                                                                                                                |
| 400 ms   | Take a still with `captureViewport` (which never changes the page) and push it as the picture. The Electron worker encodes it as an H.264 keyframe, so viewers see one codec; the CDP driver sends it as a JPEG keyframe. |
| 1 s, 2 s | Take the still again.                                                                                                                                                                                                     |
| 3 s      | End the session with reason `no-picture`; the `TabStream` restarts it with backoff.                                                                                                                                       |

While a JavaScript dialog is open on the page the escalation holds: Chromium keeps the page's
geometry until the dialog is answered, and viewers answer it on the control socket. It starts again
from 0 ms once the dialog closes, and a dialog never ends a session with `no-picture`.

The producer emits a small poster (≤640 px JPEG) after it goes quiet, for tab stills and for a
joining viewer to show while the first frame arrives.

A **phone** that hosts its own tabs (`apps/mobile/modules/phone-browser`) has no `TabStream`. Its
`MediaProducer` (one per stream, on iOS and Android alike) takes every picture as a WebView snapshot
on demand, so nothing waits on a paint: the first is taken at once, pictures follow the page at the
Host's frame rate (at most 8 a second) with one in flight until acknowledged, an unchanged page is
not sent again, a keyframe request re-sends the last JPEG as the next sequence, and a geometry change
takes a new one. The phone's native connection opens its own `/internal/v1/media` uplink with the
ticket the browser module stream brings; the ticket never reaches JavaScript.

## Host

`MediaHub` (`apps/host/src/media/media-hub.ts`) owns one stream per (session, surface), started
on the first subscriber and kept warm briefly after the last one leaves. A static warm stream
costs no encodes. Every producer reaches it the same way, as one media link: a Runner's uplink
(Electron, Personal and Linux Homes, phones), or the Host's own pipe to a Cloud Computer's pool
guest. The Host never starts a producer that has no link, and a newer link replaces the old one
and restarts its streams.

- **Join.** A new or returning viewer gets the stream's CONFIG and STATE, the poster if there is
  one, and the Host sends the producer one coalesced keyframe request. The viewer's first frame is
  that keyframe. There is no replay buffer and no resume cursor.
- **Pacing.** Each viewer has credit by acknowledgement and a link estimate that sets the encode
  rate. Frames go out while the oldest unacknowledged one is within the round trip plus 250 ms
  and their bytes fit what the measured link carries. Keyframe bytes that the link delivers
  within that budget are not charged to the frames after them. A keyframe may also overdraw the
  credit once, and a JPEG stream stays bounded by bytes. So a large keyframe on a link with room
  never forces the skip that would ask for another. A viewer that runs out of credit skips to
  the next keyframe; one that stays stuck is closed and reconnects.
- **Picture deadline.** If a stream owes its viewers a picture for 3.5 s, the Host sends every
  viewer STATE `failed` with reason `no-picture`; the next keyframe returns them to `live`. The
  producer's `TabStream` owns retries. Only a picture owed for 15 s ends the stream (a retryable
  CLOSE), for a producer that is gone. A viewer's Retry subscribes again. The deadline holds while
  the tab shows a JavaScript dialog (a `failed` already sent is taken back with `starting`) and
  runs in full again once it closes. A stream that lingers warm owes nobody a picture, so a viewer
  who returns gets `starting` and a deadline of its own.
- **Picture size.** SUBSCRIBE carries the largest picture the device decodes (`maxLongSide`) and
  the size its view shows (`viewLongSide`). The producer encodes for the largest view, never above
  the smallest decode limit, and no viewer is sent a frame larger than it decodes.
- **Sleeping tabs.** A viewer of a sleeping tab gets STATE `asleep` and the poster; Watch never
  wakes it, selecting it does.
- **Tab stills** come from posters, and for JPEG streams from keyframes.

## Viewer

Every client speaks the same wire: `packages/client/src/media` and the web worker
(`apps/web/src/media`), and the native clients in `apps/mobile/modules/phone-display`.

- One media link per app, one subscription per tab that is on screen. A hidden or backgrounded
  view unsubscribes.
- A subscription is **stale** until a frame received on it has been decoded. A poster or anything
  sent before that frame never counts, whatever order CONFIG, STATE and the poster arrive in. While
  stale the view shows the poster or its last picture, dimmed, labelled as the last picture.
- Only a stale picture is dimmed: a live one stays bright while the control socket reconnects, and
  only input waits (`packages/client/src/host/browser-view-state.ts`, for every client).
- Before its first frame a subscription asks for a keyframe at 1 s and shows an error with Retry
  when the Host reports `failed`, or at 6 s if the Host says nothing. After the first frame a
  static page legitimately sends nothing; liveness is the socket's.
- Acknowledge at decoder output.

## Input

Input travels on the tab's control socket (`packages/client/src/host/browser-watch.ts`, Host
`apps/host/src/browser/browser-service.ts`, runtime `controller.ts` and `input-lane.ts`).

- Pointer positions are normalised to the picture and carry its geometry revision. The runtime maps
  them through the page's current viewport and page scale; a revision that no longer matches is
  refused with `browser-input-stale-geometry`, shown, and the socket stays open.
- Moves and wheel coalesce; clicks, keys and text never drop and stay in order. A page that is slow
  delays them: the runtime's lane never refuses for age or length, only once a page has taken
  nothing at all for minutes (`browser-input-overload`, shown). A viewer never pauses or drops its
  own typing.
- The Host fences a viewer to its tab from the catalog: read at subscribe, and again only after a
  commit changes that tab. No message reads the database. Each viewer's input is written on its
  own lane in its order, never behind another viewer's write or an agent's access check. The
  Host alone stamps a viewer's sequence and generation.
- Only a message the protocol does not allow closes the socket (4002). Every refusal (a closed
  tab, a runtime that is away, a dialog that went) is answered with `browser.error`.
- Every end of a control socket, including a half-open one liveness ends, releases the keys and
  buttons it held; a runtime that is away gets the release when it is back.
- Keys queued behind one another in a focused field share one editing bracket in the page, so each
  costs its dispatch alone; the bracket closes before anything else reaches the page.
- Cursor hints are pushed, never polled: the engine answers each move and the end of each press,
  key and wheel turn, Electron also its own cursor changes, and a CDP page once more after the
  pointer rests.
- Copy and paste follow [remote editing and clipboard](browser-sessions.md#remote-editing-and-clipboard).
  A website's own Copy is armed on every click, Enter and Space of a web viewer; a browser that
  still refuses the write without a gesture gets a one-tap Copy chip.

## Mac windows

A Mac window a person watches (a task's Watch, Take over, a window place on the Run page) travels
the same media link, Host and viewers as a tab. Only its producer and its control differ.

- **Subscribe.** SUBSCRIBE names a `display` target and its source: `task-session` (Watch),
  `owner-view` (Take over) or `tab` (a window place). The Host authorizes it through the same
  display authorization as the window's control, resolves the source to one exact window on the
  Mac, and keys the stream by that capture: route, the integrations link and the helper's binding.
  Every viewer of one window shares one capture (`apps/host/src/media/native-media-provider.ts`).
- **Producer.** The Mac's computer-use helper encodes the window as H.264, and the Runner's
  integrations module relays it as a producer of its own (`<runner>:integrations`) with its own
  ticket (`apps/runner/src/computer-apps/mac-window-video-relay.ts`). Each geometry change is a
  new generation, and generations only grow: a CONFIG whose geometry revision is the generation,
  then its keyframe. The Host's keyframe request is a helper refresh; its rate is the demand.
- **States.** `starting`, `live`, `protected` (minimized, screen locked or off, a permission
  missing: there is no picture, and viewers are told why) and `failed` with a reason. The picture
  deadline and stuck viewers work as for a tab. A window that is no longer the one its source
  names ends the subscription retryably (`window-not-current`) and the viewer subscribes again.
- **Capacity.** A Mac captures at most 2 windows at once and keeps 1 warm for 30 s after its last
  viewer. A slot frees only when the Runner says the capture stopped. A stop it has not answered
  is sent again, 1 s doubling to 15 s.
- **Stills.** A window's poster is its still. A window place with no live source is `asleep` and
  shows its still under "Not live right now."; it goes live under the same subscription when a
  source holds the window again. A still is dropped only when its tab closes or changes route, the
  window is protected or failed, or its producer is gone.
- **Authority.** The media link re-checks every subscription each 5 s. A live window passes on
  its exact capture without asking the Mac; one whose authority ended is closed like a tab's.
- **Control.** Input, clipboard and window state stay on the display socket
  (`apps/host/src/computer-use/display-stream-hub.ts`), which carries no Mac pictures. It follows
  the capture (`apps/host/src/media/native-captures.ts`) and takes pointer input only at the
  generation of the picture the viewer has drawn.

Phone screens (an Android Agent Phone, an iPhone driven through a Mac) still send their pictures
on the display socket.

## Targets

| Measure                              | Target                                                                    |
| ------------------------------------ | ------------------------------------------------------------------------- |
| First picture, static off-screen tab | LAN p50 ≤ 300 ms, p95 ≤ 800 ms; remote p95 ≤ 1.5 s                        |
| No picture                           | `failed` with a reason by 3.5 s; never an endless "Last picture"          |
| Scrolling, 1440p, Apple silicon      | LAN ≥ 50 fps; remote ≥ 30 fps at 3 Mbps                                   |
| Click to photon                      | LAN p50 ≤ 60 ms, p95 ≤ 100 ms                                             |
| Static tab, Host CPU                 | 0 encodes per second                                                      |
| Reconnect                            | Picture ≤ 1 s after a socket is cut; correct size ≤ 300 ms after a resize |

## Checks

- `pnpm exec vitest run packages/media apps/host/src/media packages/browser-runtime-core/src/stream apps/desktop/src/browser/capture packages/client/src/media apps/web/src/media apps/runner/src/computer-apps apps/host/src/computer-use/display-stream-hub.test.ts`
- `OPENSTEER_LOCK_ORDER_MODE=enforce pnpm test:integration apps/host/src/media/native-media.integration.test.ts`:
  Mac window pictures through the real Host with a synthetic producer.
- `swift test --package-path apps/desktop/native/computer-use --filter ComputerUseCoreTests` and
  `swift test --package-path apps/mobile/modules/phone-display/ios`: the helper's generations,
  posters and stops, and the native viewer.
- `pnpm test:vm -- pnpm test:electron-media-plane`: the real Electron capture, encoder and decoder,
  including a static page that is hidden and one that is resized.
