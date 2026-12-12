# Chrome background regression journeys

[run-vm.sh](run-vm.sh) requires a disposable GUI VM. See `bash run-vm.sh --help`.
Missing permissions, missing AX, setup errors, or skipped runs never count as passes.

- **R0:** AppKit select, Chrome select, Chrome context menu; open/dismiss <= 0.65 s; person keys,
  front app, pointer hold (key loss < 250 ms is `accepted-limitation` if all keys arrive).
- **R1:** Covered Chrome counter repaint via AXPress (both AX and counter pixels advance).
- **R2:** Canvas point-click, typing, shortcut, scroll, batch. Known limitation: batch expects
  `Batchj` because posted Control-Option-J types `j`.
- **R3:** Overlapping same-process Chrome windows keep trees, crops, and actions bound per window.
- **R4:** Off-Space New Tab batch while person is full screen is refused before dispatch.
