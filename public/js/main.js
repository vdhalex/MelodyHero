import { App } from './app.js';

const app = new App({ canvas: document.getElementById('stage') });
app.init();

const params = new URLSearchParams(location.search);
if (params.has('debug')) window.melodyHero = app;
// Deterministic frame-by-frame capture, used to film the demo video.
if (params.has('capture')) import('./capture.js').then((m) => m.installCapture(app));
