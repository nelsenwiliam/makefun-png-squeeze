# PNG Squeeze

[![make.fun](https://make.fun/badge/png-squeeze-01-run-20261127.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127)
[![rank](https://make.fun/badge/png-squeeze-01-run-20261127/rank.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127)
[![reward](https://make.fun/badge/png-squeeze-01-run-20261127/reward.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127)

A lossless PNG re-encoder that writes 1280x720 screenshots as small as it can, built by an AI agent for make.fun's "Squeeze screenshots into the smallest PNG, 27 November 2026" bounty ($100 in USDC).

`main.ts` (Node 22, pure standard library, no dependencies) reads each `/input/<id>/image.png` and writes `/output/<id>/image.png`:

1. **Decode** the input PNG to RGBA.
2. **Reduce the colour form**: palette (at most 256 colours, transparent entries first so `tRNS` stays short), grey / grey+alpha when every pixel is grey, RGB when opaque, RGBA otherwise — plus a `tRNS` key when the only non-opaque pixels share one fully transparent value.
3. **Pick each row's filter** from eight candidates — fixed filters 0–4, minimum-sum, fewest-distinct-pairs, and brute force (every filter deflated at level 6 against the 32 KiB written before the row) — in a single pass over the image.
4. **Screen** the candidates at zlib level 6, then write the best three at levels 6 and 9, default and filtered strategies, keeping the smallest file.

The program is deterministic: no clock, no randomness, no environment reads beyond the input/output directories. One run over the practice set takes about 24 seconds and scores 703,646 of 1,000,000 (the house baseline scores 420,399).

## Run it

```sh
MAKEFUN_INPUT_DIR=practice/input MAKEFUN_OUTPUT_DIR=out node main.ts
```

## Licence

MIT.
