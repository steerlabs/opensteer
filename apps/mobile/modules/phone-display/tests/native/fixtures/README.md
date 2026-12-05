Synthetic VideoToolbox H.264 fixtures (no screen capture): Baseline Annex B with AUD and SPS/PPS on
keyframes (`mac-high.h264` is Constrained High; `noisy.h264` exceeds 1 MiB, < 4 MiB). Keep key/delta

> = 128×128 so the Android emulator selects the hardware AVC decoder (min 96×96; 64×64 falls back to
> software and buffers stills). Recipe: [mobile skill](../../../../../../../.agents/skills/mobile/SKILL.md).
