// Turn a SAN move into short spoken English. Pure, runs in Node and the browser.

const PIECES = { K: 'king', Q: 'queen', R: 'rook', B: 'bishop', N: 'knight' };
const SAN = /^([KQRBN])?([a-h])?([1-8])?(x)?([a-h][1-8])(?:=?([QRBN]))?$/;

/** 'Bxc4+' -> 'bishop takes c4 check'. Returns '' when the text is not a SAN move. */
export function moveToWords(san) {
  if (typeof san !== 'string') return '';
  const text = san.trim().replace(/\s*e\.?p\.?$/, '').replace(/[!?]+$/, '');
  const end = text.endsWith('#') ? ' checkmate' : text.endsWith('+') ? ' check' : '';
  const body = text.replace(/[+#]+$/, '');

  if (/^[O0]-[O0]-[O0]$/.test(body)) return 'castle long' + end;
  if (/^[O0]-[O0]$/.test(body)) return 'castle short' + end;

  const m = SAN.exec(body);
  if (!m) return '';
  const [, piece, file = '', rank = '', takes, to, promo] = m;
  const from = file + rank;
  if (piece ? promo : !takes !== !from) return ''; // also rejects UCI such as e2e4

  const words = [];
  if (piece) {
    words.push(PIECES[piece]);
    if (from) words.push(from);
  } else {
    words.push(takes && from ? from : 'pawn');
  }
  if (takes) words.push('takes');
  else if (promo) words.push('to');
  words.push(to);
  if (promo) words.push(PIECES[promo]);
  return words.join(' ') + end;
}
