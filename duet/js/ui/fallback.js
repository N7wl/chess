// Shown when js/main.js is missing or cannot be loaded.
import { createUI } from './ui.js';

const ui = createUI(document.getElementById('app'));
ui.set({ phase: 'searching', cameraStatus: 'off', message: 'The app did not load fully. Check the connection and open it again.' });
ui.on('startCamera', () => location.reload());
