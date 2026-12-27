// Module worker that runs the move tracker off the main thread. See tracker-protocol.js.
import { createTracker } from './tracker.js';
import { createTrackerHost, READY } from './tracker-protocol.js';

const handle = createTrackerHost(createTracker(), (m, transfer) => self.postMessage(m, transfer));
self.onmessage = (e) => handle(e.data);
self.postMessage({ type: READY });
