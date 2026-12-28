# Third-party parts and their licences

The file `LICENSE` (MIT + No Claude, MITNC-1.0) covers the chess helper's own code, documents, tests and trained board-reader model. It does not cover the parts below. They are separate programs and libraries by other authors. They keep their own licences, and nothing in `LICENSE` adds a restriction to them.

The chess engines run as separate programs in their own workers. The app talks to them with plain text messages.

| Part | Licence | Source |
|---|---|---|
| Stockfish 17.1 (lite, single thread) | GPL-3.0 | https://github.com/nmrugg/stockfish.js |
| Stockfish 10 classic | GPL-3.0-or-later | https://github.com/niklasf/stockfish.js |
| Fruit 2.1 | GPL-2.0-or-later | https://github.com/Warpten/Fruit-2.1 |
| Toga II 4.01 | GPL-2.0-or-later | https://github.com/bcm314/TogaII |
| Leela Chess Zero 0.30 | GPL-3.0-or-later | https://github.com/LeelaChessZero/lc0/tree/v0.30.0 |
| Maia 3 (maia3-js and its network) | MIT | https://github.com/CSSLab/maia3 |
| ONNX Runtime Web | MIT | https://github.com/microsoft/onnxruntime |
| chess.js | BSD-2-Clause | https://github.com/jhlywa/chess.js |
| Inter typeface | SIL Open Font License 1.1 | https://github.com/rsms/inter |
| "cburnett" chess pieces by Colin M.L. Burnett (https://en.wikipedia.org/wiki/User:Cburnett) | GPL-2.0-or-later | https://github.com/lichess-org/lila, folder `public/piece/cburnett` |

Where the cburnett pieces are used. The 12 drawings are in `rig/sim/art/cburnett/`, unchanged, for the test rig only, and are not part of the site. The look named `cburnett` in `app/js/vision/looks.js` is a small table of numbers made from a picture of these pieces. The trained board reader in `app/models/squares/` has seen pictures made with them, next to other piece sets, and holds only its own weights. The author and licence are the ones that `COPYING.md` of the Lichess repository gives for this folder. The colours and measures of the Lichess board in `app/js/vision/marks.js` and `rig/sim/screen.mjs` were read from the Lichess style sheets (AGPL-3.0-or-later), no code or picture of the board was copied.

The full text of the GPL version 3 is in `LICENSES/GPL-3.0.txt`. Licence texts that came with a part sit next to it in `vendor/` and `engines/`.
