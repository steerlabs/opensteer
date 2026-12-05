Synthetic VideoToolbox H.264 fixtures: Baseline with no B-frames, Annex B with AUD and SPS/PPS on
keyframes, no screen capture. `mac-high.h264` is `mac.h264` re-encoded as Constrained High, as a
negotiated Mac sends. `noisy.h264` is one random-noise frame whose access unit exceeds 1 MiB while
staying under the protocol's 4 MiB payload bound. The 128×128 key and delta stay above the emulator
hardware AVC decoder's 96×96 minimum; 64×64 selects the software decoder, which buffers still
pictures despite zero reordered frames.

Encode `mac.h264` (1512×982), `resized.h264` (1280×800), and the 128×128 lime key / blue delta from
two concatenated lavfi color sources (lime then blue, rate 2, 0.5 s each) with
`-frames:v 2 -c:v h264_videotoolbox -profile:v baseline -bf 0 -g 60 -b:v 2500k -bsf:v h264_metadata=aud=insert -f h264`;
re-encode `mac.h264` with `-profile:v constrained_high` for `mac-high.h264`; encode one frame of
`nullsrc=size=1920x1248:rate=30,geq=lum=random(1)*255:cb=random(2)*255:cr=random(3)*255` with
`-frames:v 1` and the same options for `noisy.h264`.
