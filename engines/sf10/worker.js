// Stockfish 10 era, hand-written evaluation (no neural net). npm package stockfish.js 10.0.2, GPL-3.0,
// source https://github.com/niklasf/stockfish.js. stockfish.wasm.js and stockfish.wasm are the package files, unchanged.
// It is a normal UCI worker and 'stop' works in the middle of a search.
// One difference is smoothed out here: on mate or stalemate this build never sends a bestmove, so we send '(none)'.
const post = self.postMessage.bind(self);
self.postMessage = (line) => {
  if (line === '') return;
  post(line);
  if (/^info depth 0 /.test(line)) post('bestmove (none)');
};
importScripts('stockfish.wasm.js');
