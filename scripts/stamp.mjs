// Put a content hash on engine.js and app.js in index.html and the service worker, so every
// release is fetched fresh, cached as one set, and open phones notice it. Run before pushing.
import { readFileSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
const root = new URL('..', import.meta.url);
const read = f => readFileSync(new URL(f, root), 'utf8');
const hash = f => createHash('sha256').update(readFileSync(new URL(f, root))).digest('hex').slice(0, 10);
const e = hash('engine.js'), a = hash('app.js');
let html = read('index.html');
html = html.replace(/engine\.js\?v=[\w.-]+/, 'engine.js?v=' + e).replace(/app\.js\?v=[\w.-]+/, 'app.js?v=' + a);
writeFileSync(new URL('index.html', root), html);
let sw = read('sw.js');
sw = sw.replace(/const CACHE = '[^']+';/, `const CACHE = 'our-day-${a.slice(0, 6)}${e.slice(0, 4)}';`)
  .replace(/'\.\/engine\.js(\?v=[\w.-]+)?'/, `'./engine.js?v=${e}'`)
  .replace(/'\.\/app\.js(\?v=[\w.-]+)?'/, `'./app.js?v=${a}'`);
writeFileSync(new URL('sw.js', root), sw);
if (read('app.js').includes('__WORKER_ORIGIN__') || html.includes('__WORKER_ORIGIN__')) {
  console.error('warning: __WORKER_ORIGIN__ is still a placeholder in app.js or index.html');
  process.exitCode = 1;
}
console.log('engine', e, 'app', a);
