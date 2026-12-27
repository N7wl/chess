// The static parts of the screen. ui.js fills them in.
import { PIECE_SVG } from './pieces.js';

const PIECE_NAMES = { K: 'king', Q: 'queen', R: 'rook', B: 'bishop', N: 'knight', P: 'pawn' };
const piece = (c, k) => `<button type="button" class="pc" data-piece="${c}${k}" aria-label="${c === 'w' ? 'white' : 'black'} ${PIECE_NAMES[k]}">${PIECE_SVG[c + k]}</button>`;
const row = (i) => `<button type="button" class="row" data-row="${i}"><span class="num n${i + 1}">${i + 1}</span><span class="san"></span><span class="pts"><span class="score"></span><span class="agree"></span></span><span class="why"></span></button>`;

export const TEMPLATE = `
<div class="game" hidden>
  <div class="board"></div>
  <header class="bar">
    <span class="dot"></span><span class="track"></span><span class="turn"></span><span class="delay"></span>
    <button type="button" class="menuBtn" aria-label="Menu"><i></i><i></i><i></i></button>
  </header>
  <div class="side">
    <section class="play">
      <button type="button" class="best" data-row="0">
        <span class="big"><span class="san"></span><span class="score"></span></span>
        <span class="why"></span>
        <span class="agree"></span>
      </button>
      <div class="rows">${row(1)}${row(2)}</div>
      <div class="controls">
        <div class="chips" role="group" aria-label="Engine"></div>
        <label class="level"><input type="range" min="0" max="100" step="5" aria-label="Level">
          <span class="ends"><span>easy to find</span><span>strongest</span></span></label>
      </div>
      <div class="notice" hidden><span class="text"></span><button type="button" class="act"></button></div>
    </section>
    <section class="line" hidden>
      <div class="head"><button type="button" class="back">Back</button><span class="san"></span><span class="score"></span></div>
      <div class="cols"><span>Bot plays</span><span>You play</span></div>
      <div class="tree"></div>
    </section>
    <section class="fix" hidden>
      <div class="head"><button type="button" class="done">Done</button><span class="what"></span></div>
      <div class="pcs">${['w', 'b'].map((c) => [...'KQRBNP'].map((k) => piece(c, k)).join('')).join('')}</div>
      <div class="tools">
        <button type="button" data-do="empty">Empty square</button>
        <button type="button" data-do="turn"></button>
        <button type="button" data-do="undo">Undo last move</button>
        <button type="button" data-do="flip">Flip board</button>
        <button type="button" data-do="reset" class="wide">Back to start position</button>
      </div>
    </section>
  </div>
</div>

<div class="setup">
  <div class="cam">
    <video playsinline muted autoplay disablepictureinpicture></video>
    <svg class="corners" hidden><path class="shade"/><path class="edge"/>${[0, 1, 2, 3].map((i) => `<g class="h" data-i="${i}"><circle class="hit"/><circle class="ring"/><circle class="ink"/></g>`).join('')}</svg>
    <div class="empty"></div>
  </div>
  <div class="ask">
    <h1 class="say"></h1>
    <p class="more"></p>
    <div class="btns">
      <button type="button" class="go">Start camera</button>
      <button type="button" class="hand">Set corners by hand</button>
      <button type="button" class="menu2">Help and more</button>
    </div>
    <p class="purpose">For games against bots and for reviewing finished games. Not for live games against people.</p>
  </div>
</div>

<div class="menu" hidden>
  <div class="head"><button type="button" class="close">Close</button><h1>Chess helper</h1></div>
  <div class="btns gameOnly">
    <button type="button" data-do="fix">Fix a piece</button>
    <button type="button" data-do="find">Find the board again</button>
  </div>
  <div class="btns"><a class="speed" href="./speedtest/">Speed test</a></div>
  <h2>How to stand the phone</h2>
  <ol>
    <li>Stand the phone next to your laptop, about 30 to 50 cm from the screen. A mug or a phone stand works.</li>
    <li>Point the back camera at the board. The whole board must be in the picture, as large as possible.</li>
    <li>Turn the phone so that no lamp or window shines on the laptop screen.</li>
    <li>Turn the laptop brightness up. Keep the laptop and the phone still during the game.</li>
    <li>Open the start position, wait for "Board found", and play. You don't need to touch the phone again.</li>
  </ol>
  <h2>If a piece is wrong</h2>
  <p>Tap the square on the phone's board and pick the right piece.</p>
  <h2>Put it on your home screen</h2>
  <p>On iPhone, open the page in Safari, tap Share, then Add to Home Screen. On Android, open the Chrome menu, then Add to Home screen.</p>
  <h2>Delay of the last move</h2>
  <table class="times"></table>
  <h2>Licences</h2>
  <ul class="lic">
    <li>Chess pieces by Colin M.L. Burnett, GPL 2 or later</li>
    <li>chess.js by Jeff Hlywa, BSD 2-Clause</li>
    <li>Stockfish and Stockfish.js, GPL 3</li>
    <li>Maia chess networks by the University of Toronto CSSLab (ratings 1100 to 1900) and a Maia 2200 network from the LeelaNets collection, GPL 3</li>
    <li>This app is free software under GPL 3 or later. Its source is the JavaScript on this site, at github.com/N7wl/chess in the folder duet</li>
  </ul>
  <p>For games against bots and for looking back at finished games. Not for live games against people.</p>
</div>`;
