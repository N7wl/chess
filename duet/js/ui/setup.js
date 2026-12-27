// Setup screen. Camera start, live picture, board outline with four handles.
import { convexQuad } from './geometry.js';

const HELP = {
  off: ['Stand the phone next to your laptop', 'Point the back camera at the chess board on the laptop screen, then start the camera.'],
  starting: ['Starting the camera', 'Choose Allow if the phone asks to use the camera.'],
  on: ['Point the camera at the board', 'Get the whole board in the picture, as large as you can.'],
  denied: ['The camera is blocked', 'iPhone. Tap the page menu left of the address, then Website Settings, then Camera, then Allow. Android. Tap the icon left of the address, then Permissions, then Camera. Then try again.'],
  missing: ['No camera found', 'This page needs a phone with a back camera and a secure (https) address.'],
  error: ['The camera did not start', 'Close other apps that use the camera, then try again.'],
};

export function createSetup(root, emit) {
  const $ = (s) => root.querySelector(s);
  const video = $('video');
  const svg = $('.corners');
  const handles = [...svg.querySelectorAll('.h')];
  const [say, more, go, hand, empty] = ['.say', '.more', '.go', '.hand', '.empty'].map($);
  video.muted = true; // iOS needs the property, not only the attribute
  let corners = null;
  let size = [0, 0];
  let forced = null;
  let manual = false;
  let drag = null;
  let last = {};

  const put = (el, v) => { if (el.textContent !== v) el.textContent = v; };

  function drawCorners() {
    const show = !!corners && size[0] > 0 && last.cameraStatus === 'on';
    svg.toggleAttribute('hidden', !show);
    if (!show) return;
    const [w, h] = size;
    svg.setAttribute('viewBox', `0 0 ${w} ${h}`);
    const box = svg.getBoundingClientRect();
    const u = box.width ? 1 / Math.min(box.width / w, box.height / h) : 1; // picture units per css pixel
    const d = `M${corners.map((c) => c.map((n) => n.toFixed(1)).join(' ')).join('L')}Z`;
    svg.children[0].setAttribute('d', `M0 0H${w}V${h}H0Z${d}`);
    svg.children[1].setAttribute('d', d);
    svg.style.setProperty('--u', u);
    handles.forEach((g, i) => {
      g.setAttribute('transform', `translate(${corners[i][0]} ${corners[i][1]})`);
      g.children[0].setAttribute('r', 30 * u);
      g.children[1].setAttribute('r', 15 * u);
      g.children[2].setAttribute('r', 15 * u);
    });
  }

  function measure() {
    size = forced || [video.videoWidth, video.videoHeight];
    drawCorners();
  }
  video.addEventListener('loadedmetadata', measure);
  video.addEventListener('resize', measure);
  new ResizeObserver(drawCorners).observe($('.cam'));

  const toPicture = (e) => {
    const p = new DOMPoint(e.clientX, e.clientY).matrixTransform(svg.getScreenCTM().inverse());
    return [p.x, p.y];
  };
  svg.addEventListener('pointerdown', (e) => {
    const g = e.target.closest('.h');
    if (!g) return;
    e.preventDefault();
    const i = +g.dataset.i;
    const p = toPicture(e);
    drag = { i, dx: corners[i][0] - p[0], dy: corners[i][1] - p[1], id: e.pointerId };
    svg.setPointerCapture(e.pointerId);
  });
  svg.addEventListener('pointermove', (e) => {
    if (!drag || e.pointerId !== drag.id) return;
    const p = toPicture(e);
    const next = corners.map((c) => [...c]);
    next[drag.i] = [Math.min(size[0], Math.max(0, p[0] + drag.dx)), Math.min(size[1], Math.max(0, p[1] + drag.dy))];
    if (!convexQuad(next)) return;
    corners = next;
    drag.moved = true;
    drawCorners();
  });
  const end = (e) => {
    if (!drag || e.pointerId !== drag.id) return;
    const { moved } = drag;
    drag = null;
    if (!moved) return;
    manual = true;
    emit('setCorners', corners.map((c) => [...c]));
    text();
  };
  svg.addEventListener('pointerup', end);
  svg.addEventListener('pointercancel', end);

  go.addEventListener('click', () => emit('startCamera'));
  hand.addEventListener('click', () => {
    if (manual) {
      manual = false;
      emit('autoCorners');
    } else {
      manual = true;
      if (!corners && size[0]) {
        const s = Math.min(...size) * 0.35;
        const [x, y] = [size[0] / 2, size[1] / 2];
        corners = [[x - s, y - s], [x + s, y - s], [x + s, y + s], [x - s, y + s]];
      }
      drawCorners();
      if (corners) emit('setCorners', corners.map((c) => [...c]));
    }
    text();
  });

  function text() {
    const status = last.cameraStatus || 'off';
    let [a, b] = HELP[status] || HELP.off;
    if (status === 'on' && corners) {
      a = manual ? 'Drag the circles to the board corners' : last.busy ? 'Board found. One moment.' : 'Board found. Start your game.';
      b = manual ? 'Put each circle on a corner of the board, then start your game.' : 'If the outline does not fit the board, drag its corners.';
    }
    put(say, a);
    put(more, last.message || b);
    go.hidden = status === 'on' || status === 'starting' || status === 'missing';
    put(go, status === 'off' ? 'Start camera' : 'Try again');
    hand.hidden = status !== 'on';
    put(hand, manual ? 'Find the board for me' : 'Set corners by hand');
    empty.hidden = status === 'on';
  }

  return {
    video,
    update(s) {
      last = s;
      if (s.videoSize && s.videoSize !== forced) { forced = s.videoSize; size = forced; }
      if (!drag && 'corners' in s && s.corners !== undefined && !(manual && !s.corners)) corners = s.corners;
      text();
      drawCorners();
    },
  };
}
