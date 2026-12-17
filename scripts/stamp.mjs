// Put a content hash on engine.js and app.js in index.html and the service worker cache name,
// so every release is fetched fresh and open phones notice it. Run before pushing.
import { readFileSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
const root = new URL('..', import.meta.url);
const hash = f => createHash('sha256').update(readFileSync(new URL(f, root))).digest('hex').slice(0, 10);
let html = readFileSync(new URL('index.html', root), 'utf8');
const e = hash('engine.js'), a = hash('app.js');
html = html.replace(/engine\.js\?v=[\w.-]+/, 'engine.js?v=' + e).replace(/app\.js\?v=[\w.-]+/, 'app.js?v=' + a);
writeFileSync(new URL('index.html', root), html);
let sw = readFileSync(new URL('sw.js', root), 'utf8');
sw = sw.replace(/const CACHE = '[^']+';/, `const CACHE = 'our-day-${a.slice(0, 6)}${e.slice(0, 4)}';`);
writeFileSync(new URL('sw.js', root), sw);
console.log('engine', e, 'app', a);
