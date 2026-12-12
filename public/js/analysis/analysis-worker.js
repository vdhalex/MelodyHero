// Module Web Worker entry for the in-browser analyzer (see browser-analyzer.js).
//
// Protocol
//   in : { type: 'analyze', samples: Float32Array (mono, transferred), sampleRate }
//   out: { type: 'progress', progress: 0..1 }   (first one is sent right away)
//        { type: 'result', result: Analysis }
//        { type: 'error', name, message }
//
// Cancellation is done by the caller terminating the worker.

import { analyzeSamples } from './browser-analyzer.js';

self.addEventListener('message', (event) => {
  const msg = event.data || {};
  if (msg.type !== 'analyze') return;
  try {
    const samples = msg.samples instanceof Float32Array ? msg.samples : Float32Array.from(msg.samples || []);
    const result = analyzeSamples(samples, msg.sampleRate, {
      onProgress: (progress) => self.postMessage({ type: 'progress', progress }),
    });
    self.postMessage({ type: 'result', result });
  } catch (err) {
    self.postMessage({
      type: 'error',
      name: (err && err.name) || 'Error',
      message: (err && err.message) || String(err),
    });
  }
});
