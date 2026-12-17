// Make a login for one parent and print their join link.
//   npm run invite --silent -- <worker url> <name> [app url] | pbcopy
// Reads ADMIN_KEY from .secrets.local (or the environment). The link holds that parent's key:
// send it only to them. Revoke with: npm run invite -- <worker url> --revoke <parent id>
import { readFileSync } from 'node:fs';

const APP = 'https://dave-grech.github.io/routine/';

function adminKey() {
  if (process.env.ADMIN_KEY) return process.env.ADMIN_KEY;
  try {
    const line = readFileSync(new URL('../.secrets.local', import.meta.url), 'utf8').split('\n').find(l => l.startsWith('ADMIN_KEY='));
    if (line) return line.slice('ADMIN_KEY='.length).trim();
  } catch {}
  throw new Error('No ADMIN_KEY in .secrets.local or the environment');
}

const [worker, name, third] = process.argv.slice(2);
if (!worker || !name) {
  console.error('usage: npm run invite --silent -- <worker url> <name> [app url]');
  process.exit(1);
}
const base = worker.replace(/\/+$/, '');
const headers = { authorization: `Bearer ${adminKey()}`, 'content-type': 'application/json' };

if (name === '--list') {
  const r = await fetch(base + '/admin/parents', { headers });
  if (!r.ok) { console.error('failed: ' + r.status); process.exit(1); }
  console.log(JSON.stringify(await r.json(), null, 2));
} else if (name === '--revoke') {
  if (!third) { console.error('usage: npm run invite -- <worker url> --revoke <parent id>   (ids from --list)'); process.exit(1); }
  const r = await fetch(base + '/admin/parents/' + encodeURIComponent(third), { method: 'DELETE', headers });
  if (!r.ok) { console.error('failed: ' + r.status + ' ' + await r.text()); process.exit(1); }
  console.error('revoked ' + third);
} else {
  const r = await fetch(base + '/admin/parents', { method: 'POST', headers, body: JSON.stringify({ name }) });
  if (!r.ok) { console.error('failed: ' + r.status + ' ' + await r.text()); process.exit(1); }
  const p = await r.json();
  const token = Buffer.from(JSON.stringify({ u: base, k: p.key })).toString('base64url');
  console.error(`made ${p.name} (${p.id})`);
  process.stdout.write((third || APP) + '#join=' + token);
}
