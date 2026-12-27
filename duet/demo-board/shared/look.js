// The look of a chess.com-like board, shared by the Node renderer (rig/sim/render.mjs) and the
// canvas renderer (shared/canvas-board.js). Colours are from docs/DESIGN.md, other themes are close guesses.

export const THEMES = {
  green: { light: [235, 236, 208], dark: [115, 149, 82], tintLight: [245, 246, 130], tintDark: [185, 202, 67], page: [48, 46, 43], pieces: 'soft' },
  brown: { light: [240, 217, 181], dark: [181, 136, 99], tintLight: [247, 236, 116], tintDark: [218, 195, 75], page: [48, 46, 43], pieces: 'classic' },
  blue: { light: [234, 233, 210], dark: [75, 115, 153], tintLight: [181, 214, 232], tintDark: [87, 163, 200], page: [38, 41, 48], pieces: 'soft' },
  gray: { light: [222, 222, 222], dark: [138, 138, 138], tintLight: [238, 236, 132], tintDark: [190, 188, 92], page: [236, 236, 236], pieces: 'classic' },
  // A textured board like the ones some bots bring along (inner borders, grain, cracks across squares). Drawn by texture.js, `light` and `dark` are the averages.
  stone: { light: [220, 229, 201], dark: [146, 161, 151], tintLight: [233, 236, 130], tintDark: [178, 186, 84], page: [62, 78, 72], pieces: 'stone', texture: true, scene: true },
};
/** Colours of things drawn over the board. The dimming was measured on a real page, the arrow and square colours are guesses. */
export const DIM = 0.235;
export const MARKS = { hint: [150, 190, 70, 0.8], threat: [224, 60, 50, 0.75], user: [255, 170, 0, 0.8], square: [235, 97, 80, 0.8] };
/** The box that explains things before a game, in squares from the top left of the board. It hangs over the right edge. */
export const INFO_BOX = { x: 3.14, y: 0.88, w: 5.41, h: 6.25 };

/** Dots and rings on legal targets: black at this opacity, sizes as a share of the square. */
export const DOT = { alpha: 0.14, radius: 0.167, ringOuter: 0.5, ringInner: 0.41 };
/** White frame on the square under a dragged piece. */
export const HOVER = { alpha: 0.75, width: 0.055 };
export const PIECE_SCALE = 1;

/** Laptop screen layout in CSS pixels (1440 x 900 laptop, Chrome toolbar on top). */
export const LAYOUT = {
  width: 1440, height: 900, board: { x: 208, y: 136, size: 704 },
  evalBar: { x: 176, y: 136, w: 24, h: 704 }, topBar: { x: 208, y: 92, w: 704, h: 36 }, bottomBar: { x: 208, y: 848, w: 704, h: 36 },
  panel: { x: 944, y: 92, w: 432, h: 792 }, sidebar: { x: 0, y: 72, w: 144, h: 828 }, chromeBar: { x: 0, y: 0, w: 1440, h: 72 },
};

/** Square index 0..63 (0 = a8, 63 = h1) to screen square [sx, sy] and back. */
export const toScreen = (i, orientation) => (orientation === 'black' ? [7 - (i & 7), 7 - (i >> 3)] : [i & 7, i >> 3]);
export const fromScreen = (sx, sy, orientation) => (orientation === 'black' ? (7 - sy) * 8 + 7 - sx : sy * 8 + sx);
export const sqIndex = (name) => (8 - Number(name[1])) * 8 + name.charCodeAt(0) - 97;
export const sqName = (i) => 'abcdefgh'[i & 7] + (8 - (i >> 3));
