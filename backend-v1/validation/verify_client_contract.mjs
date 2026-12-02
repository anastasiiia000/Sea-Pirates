import { readFile } from 'node:fs/promises';

const read = (path) => readFile(new URL(path, import.meta.url), 'utf8');
const edge = await read('../supabase/functions/game-api/index.ts');
const frontend = await read('../../frontend/app.js');
const envExample = await read('../supabase/functions/.env.example');

const assert = (condition, message) => {
  if (!condition) throw new Error(message);
};

assert(edge.includes("return `${base}/?role=${encodeURIComponent(role)}#invite=${encodeURIComponent(token)}`"),
  'Invite URLs must point to the static app root and keep the token in the URL hash.');
assert(!edge.includes("return `${base}/join?role="),
  'Invite URLs must not depend on an unconfigured /join server route.');
assert(frontend.includes("new URLSearchParams(location.hash.slice(1))"),
  'Frontend must read the invite token from the URL hash.');
assert(frontend.includes("hash.get('invite')"),
  'Frontend must use the invite hash key.');
assert(envExample.includes('APP_BASE_URL=http://localhost:8080'),
  'Local APP_BASE_URL must match the documented frontend server port.');

console.log('PASS: invite URLs target the static app root and frontend reads the hash token.');
console.log('PASS: local APP_BASE_URL matches the documented port 8080.');
