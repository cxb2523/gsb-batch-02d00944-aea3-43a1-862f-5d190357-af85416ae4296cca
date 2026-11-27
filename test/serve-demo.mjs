/**
 * Zero-dependency static server for the local lifecycle demo.
 *
 *   npm run test:demo
 *   -> http://localhost:8080/test/demo.html
 *
 * Besides the repository files it exposes a few demo-only endpoints:
 *
 *   /demo/midi/<file>.mid?delay=MS   Serve a MIDI file after a delay, so that
 *                                    request races can be triggered by hand.
 *   /demo/soundfont/<id>/...         A tiny generated SoundFont (two variants)
 *                                    so sound-font switching works offline.
 *
 * Open test/demo.html and use the buttons, or add `?autorun=1` to run the three
 * scenarios automatically and print PASS/FAIL plus the final observable state.
 */
import http from 'node:http';
import {createReadStream, readFileSync, statSync} from 'node:fs';
import path from 'node:path';
import {fileURLToPath} from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, '..');
const port = Number(process.env.PORT || 8080);

const CONTENT_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.mid': 'audio/midi',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.mp3': 'audio/mpeg',
  '.wav': 'audio/wav',
};

function send(res, status, type, body) {
  res.writeHead(status, {'Content-Type': type, 'Cache-Control': 'no-store'});
  res.end(body);
}

/**
 * Build a short mono 16-bit WAV. Magenta's SoundFont loader fetches `.mp3`
 * sample URLs, but the browser sniffs the actual container, so serving WAV
 * bytes avoids shipping binary assets with the demo.
 */
function makeWave({freq = 440, seconds = 0.4, sampleRate = 22050} = {}) {
  const frames = Math.floor(seconds * sampleRate);
  const dataSize = frames * 2;
  const buffer = Buffer.alloc(44 + dataSize);
  buffer.write('RIFF', 0);
  buffer.writeUInt32LE(36 + dataSize, 4);
  buffer.write('WAVE', 8);
  buffer.write('fmt ', 12);
  buffer.writeUInt32LE(16, 16);              // PCM chunk size
  buffer.writeUInt16LE(1, 20);               // PCM
  buffer.writeUInt16LE(1, 22);               // mono
  buffer.writeUInt32LE(sampleRate, 24);
  buffer.writeUInt32LE(sampleRate * 2, 28);  // byte rate
  buffer.writeUInt16LE(2, 32);               // block align
  buffer.writeUInt16LE(16, 34);              // bits per sample
  buffer.write('data', 36);
  buffer.writeUInt32LE(dataSize, 40);
  for (let i = 0; i < frames; i++) {
    const t = i / sampleRate;
    const envelope = Math.min(1, t * 50) * Math.exp(-4 * t);
    const sample = Math.sin(2 * Math.PI * freq * t) * envelope;
    buffer.writeInt16LE(Math.round(sample * 12000), 44 + i * 2);
  }
  return buffer;
}

const waveCache = new Map();
function waveFor(pitch) {
  const freq = 440 * Math.pow(2, (pitch - 69) / 12);
  const key = Math.round(freq * 10);
  if (!waveCache.has(key)) {
    waveCache.set(key, makeWave({freq}));
  }
  return waveCache.get(key);
}

function soundFontSpec(id) {
  const name = id === 'bright' ? 'demo-bright' : 'demo-mellow';
  return JSON.stringify({name, instruments: {0: 'piano'}});
}

function instrumentSpec(id) {
  return JSON.stringify({
    name: id === 'bright' ? 'demo-bright-piano' : 'demo-mellow-piano',
    minPitch: 0,
    maxPitch: 127,
    durationSeconds: 0.4,
    releaseSeconds: 0.1,
    percussive: id === 'bright',
    velocities: undefined,
  });
}

function serveFile(res, filePath) {
  let stats;
  try {
    stats = statSync(filePath);
  } catch (error) {
    send(res, 404, 'text/plain; charset=utf-8', 'Not found');
    return;
  }
  if (!stats.isFile()) {
    send(res, 404, 'text/plain; charset=utf-8', 'Not found');
    return;
  }
  const type = CONTENT_TYPES[path.extname(filePath).toLowerCase()] || 'text/plain';
  res.writeHead(200, {
    'Content-Type': type,
    'Content-Length': stats.size,
    'Cache-Control': 'no-store',
  });
  createReadStream(filePath).pipe(res);
}

const server = http.createServer((req, res) => {
  const url = new URL(req.url, `http://localhost:${port}`);
  const pathname = decodeURIComponent(url.pathname);

  // Delayed MIDI endpoint: /demo/midi/jazz.mid?delay=1500
  const midiMatch = pathname.match(/^\/demo\/midi\/([A-Za-z0-9_.-]+)$/);
  if (midiMatch) {
    const file = path.join(repoRoot, midiMatch[1]);
    if (!file.startsWith(repoRoot)) {
      send(res, 403, 'text/plain', 'Forbidden');
      return;
    }
    const delay = Math.min(Number(url.searchParams.get('delay') || 0) || 0, 10000);
    let body;
    try {
      body = readFileSync(file);
    } catch (error) {
      send(res, 404, 'text/plain', 'Not found');
      return;
    }
    setTimeout(() => {
      if (!res.writableEnded) {
        send(res, 200, 'audio/midi', body);
      }
    }, delay);
    return;
  }

  // Generated SoundFont: /demo/soundfont/<id>/soundfont.json etc.
  const sfMatch = pathname.match(/^\/demo\/soundfont\/([A-Za-z0-9_-]+)\/(.+)$/);
  if (sfMatch) {
    const [, id, rest] = sfMatch;
    if (rest === 'soundfont.json') {
      send(res, 200, 'application/json', soundFontSpec(id));
      return;
    }
    const parts = rest.split('/');
    if (parts.length === 2 && parts[1] === 'instrument.json') {
      send(res, 200, 'application/json', instrumentSpec(id));
      return;
    }
    const sampleMatch = parts[parts.length - 1].match(/^p(\d+)(?:_v\d+)?\.(mp3|wav)$/);
    if (parts.length === 2 && sampleMatch) {
      send(res, 200, 'audio/wav', waveFor(Number(sampleMatch[1])));
      return;
    }
    send(res, 404, 'text/plain', 'Not found');
    return;
  }

  if (pathname === '/test/demo.html' || pathname === '/demo/') {
    serveFile(res, path.join(repoRoot, 'test', 'demo.html'));
    return;
  }

  const resolved = path.resolve(repoRoot, '.' + pathname);
  if (!resolved.startsWith(repoRoot) || resolved === repoRoot) {
    send(res, 403, 'text/plain', 'Forbidden');
    return;
  }
  serveFile(res, resolved);
});

server.listen(port, () => {
  console.log(`Lifecycle demo: http://localhost:${port}/test/demo.html`);
  console.log(`Autorun:        http://localhost:${port}/test/demo.html?autorun=1`);
});
