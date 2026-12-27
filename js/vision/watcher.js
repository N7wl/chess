// Point the phone at a board and it is read, with no button: this ties findBoard and the tracker together for
// a phone held by hand. Pure logic, no DOM. The caller hands in two functions per camera frame, so the browser
// can use its fast GPU grabber and the test rig can use the plain CPU warp.
//
//   const watcher = createWatcher({ tracker, findBoard });
//   const events = watcher.frame({ t, full: () => ({ rgba, width, height }), board: (corners) => boardRGBA });
//
// full() returns the whole camera picture (a small copy is enough, about 480 pixels wide). board(corners) returns
// the board warped to N x N with those corners (corners are in the pixel units of the picture full() returned).
// Events: everything the tracker emits ('start', 'read', 'move', 'correction', ...), plus
//   { type: 'board', corners, t }  a board came into view (or jumped to another place in the picture)
//   { type: 'gone', t }            the board left the view. The game is kept aside. When a board comes back it is
//                                  read from scratch: the same position or one or two legal moves on keeps the
//                                  history ('read' with kept: true), anything else starts fresh (kept: false).
export function createWatcher({ tracker, findBoard, searchEvery = 2, followEvery = 1, missLimit = 2 } = {}) {
  if (!tracker || !findBoard) throw new Error('createWatcher needs a tracker and findBoard');
  let mode = 'searching', corners = null, n = 0, miss = 0;
  const far = (a, b) => Math.max(...a.map((p, i) => Math.hypot(p[0] - b[i][0], p[1] - b[i][1]))) > 0.3 * Math.hypot(a[1][0] - a[0][0], a[1][1] - a[0][1]);

  function frame({ t, full, board }) {
    const out = [];
    n++;
    if (mode === 'searching') {
      // looking for a board costs a few milliseconds, so not on every frame
      if (n % searchEvery) return out;
      const f = full(), r = f && findBoard(f.rgba, f.width, f.height);
      if (!r) return out;
      corners = r.corners; mode = 'following'; miss = 0;
      out.push({ type: 'board', corners, t });
    } else if (n % followEvery === 0) {
      // the hand never holds still: follow the corners (cheap when they moved a little, a full search when not)
      const f = full(), r = f && findBoard(f.rgba, f.width, f.height, corners);
      if (!r) {
        if (++miss >= missLimit) { mode = 'searching'; corners = null; tracker.lookAgain(); out.push({ type: 'gone', t }); }
        return out;         // a picture without a board is not shown to the tracker, it would only see noise
      }
      miss = 0;
      if (far(corners, r.corners)) { tracker.lookAgain(); out.push({ type: 'board', corners: r.corners, t }); }
      corners = r.corners;
    }
    for (const e of tracker.push(board(corners), t)) out.push(e);
    return out;
  }
  return {
    frame,
    state: () => ({ mode, corners, ...tracker.state() }),
    reset() { mode = 'searching'; corners = null; miss = 0; },
  };
}
