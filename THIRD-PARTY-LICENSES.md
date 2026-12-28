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

The full text of the GPL version 3 is in `LICENSES/GPL-3.0.txt`. Licence texts that came with a part sit next to it in `vendor/` and `engines/`.
