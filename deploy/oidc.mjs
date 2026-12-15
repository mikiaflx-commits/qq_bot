import {constants, createPublicKey, verify} from 'node:crypto';
import {performance} from 'node:perf_hooks';

// Fixed from GitHub's discovery document. No token field selects a network endpoint.
const issuer = 'https://token.actions.githubusercontent.com';
const jwksUrl = issuer + '/.well-known/jwks';
const audience = 'https://bot.mikiaflx.uk/_deploy/qq-bot/';
const owner = 'mikiaflx-commits';
const repo = owner + '/qq_bot';
const ownerId = 330775241;
const repoId = 1495868716;
const branch = 'refs/heads/main';
const workflow = repo + '/.github/workflows/deploy.yml@' + branch;
const subjects = new Set([
  'repo:' + repo + ':ref:' + branch,
  'repo:' + owner + '@' + ownerId + '/qq_bot@' + repoId + ':ref:' + branch
]);
const utf8 = new TextDecoder('utf-8', {fatal:true});
const caches = new WeakMap();
const maxJwks = 64 * 1024;

function requireValid(test) {
  if (!test) throw new Error('Invalid deployment identity');
}

function decode(part) {
  const bytes = Buffer.from(part, 'base64url');
  requireValid(bytes.length && bytes.toString('base64url') === part);
  return bytes;
}

function jsonPart(part) {
  const value = JSON.parse(utf8.decode(decode(part)));
  requireValid(value !== null && typeof value === 'object' && !Array.isArray(value));
  return value;
}

function positive(value) {
  // GitHub encodes run_number, run_attempt and repository IDs as decimal strings.
  if (typeof value === 'string' && /^[1-9][0-9]{0,15}$/.test(value)) value = Number(value);
  requireValid(Number.isSafeInteger(value) && value > 0);
  return value;
}

function checkTime({iat, nbf, exp}, clock) {
  const value = typeof clock === 'function' ? clock() : clock;
  requireValid(Number.isFinite(value) && value > 0);
  const now = Math.floor(value >= 1e12 ? value / 1000 : value);
  // GitHub may backdate nbf by ten minutes. Bound the lifetime from iat instead.
  requireValid([iat, nbf, exp].every(Number.isSafeInteger) &&
    nbf > 0 && nbf <= now && nbf < exp && iat <= now + 30 && now - iat <= 330 &&
    exp > now && exp > iat && exp - iat <= 600);
}

function checkClaims(c, digest) {
  requireValid(c.iss === issuer && c.aud === audience + digest && subjects.has(c.sub));
  requireValid(c.repository === repo && positive(c.repository_id) === repoId &&
    positive(c.repository_owner_id) === ownerId && c.repository_visibility === 'private' &&
    c.event_name === 'push' && c.ref === branch && c.workflow_ref === workflow);
  requireValid(typeof c.sha === 'string' && /^[a-f0-9]{40}$/.test(c.sha) && c.workflow_sha === c.sha);
  // A direct job can omit job_workflow_* or refer to the workflow itself.
  for (const [name, expected] of [
    ['repository_owner', owner], ['ref_type', 'branch'], ['job_workflow_ref', workflow],
    ['job_workflow_sha', c.sha], ['base_ref', ''], ['head_ref', '']
  ]) {
    if (Object.hasOwn(c, name)) requireValid(c[name] === expected);
  }
  requireValid(!Object.hasOwn(c, 'environment'));
  return {sha:c.sha, runNumber:positive(c.run_number), attempt:positive(c.run_attempt)};
}

function publicKeys(jwks) {
  requireValid(Array.isArray(jwks?.keys) && jwks.keys.length > 0 && jwks.keys.length <= 64);
  const keys = new Map();
  for (const k of jwks.keys) {
    if (k?.kty !== 'RSA' || (k.alg !== undefined && k.alg !== 'RS256') ||
        (k.use !== undefined && k.use !== 'sig')) continue;
    requireValid(typeof k.kid === 'string' && /^[\w-]{1,128}$/.test(k.kid) && !keys.has(k.kid));
    requireValid(typeof k.n === 'string' && k.n.length <= 1366 && k.e === 'AQAB' &&
      (k.key_ops === undefined || (Array.isArray(k.key_ops) && k.key_ops.includes('verify'))));
    const key = createPublicKey({format:'jwk',key:{kty:'RSA',n:k.n,e:k.e}});
    const bits = key.asymmetricKeyDetails?.modulusLength;
    requireValid(bits >= 2048 && bits <= 8192);
    keys.set(k.kid, key);
  }
  requireValid(keys.size);
  return keys;
}

async function loadKeys(request) {
  const response = await request(jwksUrl, {
    signal:AbortSignal.timeout(5000), redirect:'error', credentials:'omit',
    headers:{Accept:'application/json'}
  });
  if (response.status !== 200 || response.redirected ||
      Number(response.headers.get('content-length')) > maxJwks) {
    await response.body?.cancel();
    throw new Error('Key set unavailable');
  }
  const chunks = [];
  let length = 0;
  for await (const chunk of response.body) {
    length += chunk.length;
    requireValid(length <= maxJwks);
    chunks.push(chunk);
  }
  return publicKeys(JSON.parse(utf8.decode(Buffer.concat(chunks))));
}

async function keyFor(kid, request) {
  // One in-flight request per provider, no unbounded cache of attacker-supplied kids.
  let cache = caches.get(request);
  if (!cache) {
    cache = {keys:new Map(), expires:0, retry:0};
    caches.set(request, cache);
  }
  const time = performance.now();
  if (time < cache.expires && cache.keys.has(kid)) return cache.keys.get(kid);
  if (!cache.pending) {
    requireValid(time >= cache.retry);
    cache.retry = time + 60000;
    cache.pending = loadKeys(request).then(keys => {
      cache.keys = keys;
      cache.expires = performance.now() + 10 * 60000;
    }).finally(() => { cache.pending = undefined; });
  }
  await cache.pending;
  return cache.keys.get(kid);
}

// Production callers supply just token and digest. Test keys bypass, never populate, the network cache.
export async function verifyDeployment(token, digest, {now = Date.now, jwks, fetch = globalThis.fetch} = {}) {
  try {
    requireValid(typeof digest === 'string' && /^[0-9a-f]{64}$/.test(digest));
    requireValid(typeof token === 'string' && token.length <= 16384);
    const parts = token.split('.');
    requireValid(parts.length === 3 && parts[0].length <= 2048 && parts[2].length <= 1366);
    const header = jsonPart(parts[0]);
    requireValid(header.alg === 'RS256' && (header.typ === undefined || header.typ === 'JWT') &&
      typeof header.kid === 'string' && /^[\w-]{1,128}$/.test(header.kid));
    requireValid(Object.keys(header).every(k => ['alg','typ','kid','x5t','x5t#S256'].includes(k)));
    const signature = decode(parts[2]);
    requireValid(signature.length >= 256);
    // Cheap rejection before fetching keys. No claims escape until signature verification.
    const claims = jsonPart(parts[1]);
    const result = checkClaims(claims, digest);
    checkTime(claims, now);
    const key = jwks === undefined ? await keyFor(header.kid, fetch) : publicKeys(jwks).get(header.kid);
    requireValid(key && verify('RSA-SHA256', Buffer.from(parts[0] + '.' + parts[1], 'ascii'),
      {key,padding:constants.RSA_PKCS1_PADDING}, signature));
    checkTime(claims, now);
    return result;
  } catch {
    throw new Error('Invalid deployment identity');
  }
}
