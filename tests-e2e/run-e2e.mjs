/**
 * Orchestrates the browser-level viewport sync checks: starts the throwaway Vite harness,
 * runs the Playwright spec against it, and tears the server down again.
 *
 * GL_BACKEND=swiftshader (default) or d3d11 (hardware ANGLE, exercises post-processing passes).
 */
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = join(here, '..');
const PORT = 5199;

const vite = spawn(
  process.execPath,
  [join(repoRoot, 'node_modules', 'vite', 'bin', 'vite.js'), '--config', 'tests-e2e/vite.config.mjs'],
  {
    cwd: repoRoot,
    stdio: ['ignore', 'pipe', 'inherit'],
    env: process.env,
  },
);
vite.stdout.on('data', () => {});

async function serverUp() {
  try {
    const res = await fetch(`http://127.0.0.1:${PORT}/`);
    return res.ok;
  } catch {
    return false;
  }
}

const deadline = Date.now() + 30000;
while (!(await serverUp()) && Date.now() < deadline) {
  await new Promise((r) => setTimeout(r, 100));
}
if (!(await serverUp())) {
  vite.kill();
  throw new Error('harness Vite server did not start within 30s');
}

const spec = spawn(process.execPath, [join(here, 'viewport-sync.test.mjs')], {
  cwd: repoRoot,
  stdio: 'inherit',
  env: process.env,
});

const exitCode = await new Promise((resolve) => {
  spec.on('exit', (code) => resolve(code ?? 1));
});

if (process.platform === 'win32') {
  // taskkill /T removes the whole Vite process tree; this only targets the PID we just spawned.
  spawnSync('taskkill', ['/pid', String(vite.pid), '/T', '/F'], { stdio: 'ignore' });
} else {
  vite.kill();
}
process.exit(exitCode);
