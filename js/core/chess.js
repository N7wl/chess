// One place to import the chess rules library from, in the browser and in Node tests.
// Browser: resolved through the import map in index.html ("chess.js" -> ./vendor/chess/chess.js).
// Node: resolved from node_modules.
export * from 'chess.js';
