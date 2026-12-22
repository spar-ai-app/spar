'use strict';

// Private connector sign-ins: sliding idle expiry and refresh families that survive a restart.
const assert = require('node:assert/strict');
const handoffUrl = require('./oauth-handoff');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createHash } = require('node:crypto');

module.exports = async function testRemoteOAuth(ok = console.log) {
  const { openHub, sqlite } = require('../lib/hub/store');
  if (!sqlite()) return;
  const { storage } = require('../lib/remote/state');
  const { createOAuth } = require('../lib/remote/oauth');
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'spar-oauth-test-'));
  const saved = { HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE };
  const restore = () => {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  };
  let db;
  try {
    process.env.HOME = process.env.USERPROFILE = home;
    const store = storage();
    restore();
    const root = path.join(home, '.spar', 'remote');
    fs.mkdirSync(root, { recursive: true, mode: 0o700 });
    if (process.platform !== 'win32') fs.chmodSync(root, 0o700);
    const tokensFile = path.join(root, 'private-tokens.json');
    db = openHub(path.join(home, 'hub'));
    require('../lib/hub/runs').initialize(db);

    const minute = 60_000;
    const day = 24 * 60 * minute;
    let now = Date.now();
    const clock = () => now;
    const config = { clients: [] };
    let requests = [];
    let failSave = false;
    const fakeStore = {
      pending: (run, time) => requests.filter(request => request.expires > time),
      savePending: (run, list) => { requests = list; },
      saveConfig: () => {},
      tokens: () => store.tokens(),
      saveTokens: data => {
        if (failSave) throw new Error('Injected save failure.');
        store.saveTokens(data);
      }
    };
    const issuer = 'https://spar.example.invalid';
    const redirect = `https://client.invalid/callback"<tag>?keep="'<>&error=stale&state=stale&iss=fixture`;
    const state = 'client "&<> state';
    const verifier = 'q'.repeat(48);
    const make = () => createOAuth({ issuer, db, store: fakeStore, run: 'run', mode: 'PRIVATE', print: () => {}, clock });
    let oauth = make();
    const send = (status, body, headers = {}) => ({ status, body, headers });
    const json = (status, data) => ({ status, data });
    const call = (route, method, { query, form, body, authorization } = {}) => oauth.handle(route, method,
      new URLSearchParams(query), form ? new URLSearchParams(form).toString() : body ?? '', config, send, json, authorization);
    const issued = [];
    const keep = tokens => { if (tokens) issued.push(tokens.access_token, tokens.refresh_token); return tokens; };

    async function signIn(name, method = 'none') {
      const registered = call('/register', 'POST', { body: JSON.stringify({
        client_name: name, redirect_uris: [redirect], token_endpoint_auth_method: method
      }) });
      assert.equal(registered.status, 201);
      const id = registered.data.client_id;
      const page = call('/authorize', 'GET', { query: {
        client_id: id, redirect_uri: redirect, state, response_type: 'code', code_challenge_method: 'S256',
        code_challenge: createHash('sha256').update(verifier).digest('base64url')
      } });
      assert.equal(page.status, 200);
      const request_id = page.body.match(/name="request_id" value="([^"]+)"/)[1];
      const csrf = page.body.match(/name="csrf" value="([^"]+)"/)[1];
      for (const request of requests) if (request.id === request_id) request.approved = true;
      const approved = call('/authorize', 'POST', { form: { request_id, csrf } });
      assert.equal(approved.status, 200);
      assert.equal(approved.headers['Content-Type'], 'text/html; charset=utf-8');
      assert.equal(approved.headers['Content-Security-Policy'],
        "default-src 'none'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'");
      assert.equal(approved.headers['Referrer-Policy'], 'no-referrer');
      assert.equal(approved.headers['Cache-Control'], 'no-store');
      assert.equal(approved.headers.Location, undefined);
      assert.equal(page.headers['Content-Security-Policy'],
        "default-src 'none'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'");
      assert.match(page.body, /callback"&lt;tag&gt;\?keep="'&lt;&gt;&amp;error/);
      assert.doesNotMatch(approved.body, /<script\b/i);
      const destination = handoffUrl(approved.body);
      const code = destination.searchParams.get('code');
      assert.match(code, /^spar_code_[a-f0-9]{48}$/);
      const query = new URLSearchParams({ keep: `"'<>`, state, iss: 'fixture', code });
      const expected = 'https://client.invalid/callback%22%3Ctag%3E?' + query;
      assert.equal(destination.href, expected);
      const escaped = expected.replace(/&/g, '&amp;');
      assert.ok(approved.body.includes(`content="0;url=${escaped}"`));
      assert.ok(approved.body.includes(`<a href="${escaped}">Continue to https://client.invalid</a>`));
      const secret = registered.data.client_secret;
      const authenticated = (route, form) => method === 'client_secret_basic'
        ? call(route, 'POST', { form, authorization: 'Basic ' + Buffer.from(id + ':' + secret).toString('base64') })
        : call(route, 'POST', { form: { ...form, client_id: id, ...(secret && { client_secret: secret }) } });
      const token = authenticated('/token', {
        grant_type: 'authorization_code', code, code_verifier: verifier, redirect_uri: redirect
      });
      assert.equal(token.status, 200);
      return { id, tokens: keep(token.data), authenticated };
    }
    const refresh = (id, token) => {
      const result = call('/token', 'POST', { form: { client_id: id, grant_type: 'refresh_token', refresh_token: token } });
      if (result.status === 200) keep(result.data);
      return result;
    };
    const signedIn = token => Boolean(oauth.authenticate('Bearer ' + token, config));
    const persisted = () => JSON.parse(fs.readFileSync(tokensFile, 'utf8')).families;

    for (const method of ['client_secret_post', 'client_secret_basic']) {
      const client = await signIn('Confidential client', method);
      const other = await signIn('Other confidential client', method);
      const token = client.tokens.refresh_token;
      const form = { grant_type: 'refresh_token', refresh_token: token };
      const renew = () => client.authenticated('/token', form);
      const family = () => persisted().find(record => record.client_id === client.id);
      let access = client.tokens.access_token;
      let expires = family().expires;
      for (let count = 0; count < 3; count++) {
        now += 2 * 60 * minute;
        if (count === 1) oauth = make();
        const result = renew();
        assert.equal(result.status, 200);
        assert.ok(result.data.refresh_token === token, method + ' must return the original refresh token');
        assert.notEqual(result.data.access_token, access);
        access = result.data.access_token;
        assert.equal(signedIn(access), true);
        assert.ok(family().expires > expires);
        expires = family().expires;
        assert.equal(family().refresh, createHash('sha256').update(token).digest('hex'));
        assert.deepEqual(family().spent, []);
      }
      now += minute;
      failSave = true;
      assert.throws(renew, /Injected save failure/);
      failSave = false;
      assert.equal(family().expires, expires);
      assert.equal(signedIn(access), true);
      const retried = renew();
      assert.equal(retried.status, 200);
      assert.equal(other.authenticated('/token', form).data.error, 'invalid_grant');
      assert.equal(client.authenticated('/revoke', { token }).status, 200);
      assert.equal(signedIn(retried.data.access_token), false);
      oauth = make();
      assert.equal(renew().data.error, 'invalid_grant');
      now = persisted().find(record => record.client_id === other.id).expires;
      assert.equal(other.authenticated('/token', { ...form, refresh_token: other.tokens.refresh_token }).data.error,
        'invalid_grant');
      now = Date.now();
    }
    ok('remote sign-in: both confidential methods keep one refresh token across retries and restart, until revocation or expiry');

    const a = await signIn('Sliding client');
    const b = await signIn('Restart client');
    const c = await signIn('Revoked by command');
    const d = await signIn('Revoked while running');

    // A save failure leaves the old refresh token usable, without tripping reuse detection.
    failSave = true;
    assert.throws(() => refresh(b.id, b.tokens.refresh_token), /Injected save failure/);
    failSave = false;
    const rotated = refresh(b.id, b.tokens.refresh_token);
    assert.equal(rotated.status, 200);
    ok('remote sign-in: a failed save keeps the old refresh token usable');

    oauth = make();
    assert.equal(signedIn(rotated.data.access_token), false);
    const afterRestart = refresh(b.id, rotated.data.refresh_token);
    assert.equal(afterRestart.status, 200);
    assert.equal(signedIn(afterRestart.data.access_token), true);
    ok('remote sign-in: a restart keeps a client signed in through one silent refresh');

    oauth = make();
    assert.equal(refresh(b.id, rotated.data.refresh_token).data.error, 'invalid_grant');
    assert.equal(refresh(b.id, afterRestart.data.refresh_token).data.error, 'invalid_grant');
    oauth = make();
    assert.equal(refresh(b.id, afterRestart.data.refresh_token).data.error, 'invalid_grant');
    assert.ok(!persisted().some(family => family.client_id === b.id && family.refresh));
    ok('remote sign-in: reusing a rotated refresh token after a restart revokes the whole sign-in');

    assert.ok(persisted().some(family => family.client_id === c.id));
    config.clients.find(client => client.id === c.id).revoked = true;
    store.removeTokens(c.id);
    assert.ok(!persisted().some(family => family.client_id === c.id));
    config.clients.find(client => client.id === d.id).revoked = true;
    call('/.well-known/oauth-authorization-server', 'GET');
    assert.ok(!persisted().some(family => family.client_id === d.id));
    for (const client of [c, d]) {
      config.clients.find(record => record.id === client.id).revoked = false;
      assert.equal(refresh(client.id, client.tokens.refresh_token).data.error, 'invalid_grant');
    }
    ok('remote sign-in: revoking a client deletes its saved sign-ins at once');

    // Two refreshes with the same token: both get the same answer, and the sign-in stays.
    const e = await signIn('Double refresh');
    const first = refresh(e.id, e.tokens.refresh_token);
    const second = refresh(e.id, e.tokens.refresh_token);
    assert.equal(first.status, 200);
    assert.equal(second.status, 200, JSON.stringify(second.data));
    assert.equal(second.data.refresh_token, first.data.refresh_token);
    assert.equal(second.data.access_token, first.data.access_token);
    assert.equal(signedIn(first.data.access_token), true);
    ok('remote sign-in: a double refresh gets the same tokens twice and stays signed in');

    // A retry after a lost response, within the window, gets the same answer too.
    now += 10_000;
    const retried = refresh(e.id, e.tokens.refresh_token);
    assert.equal(retried.status, 200);
    assert.equal(retried.data.refresh_token, first.data.refresh_token);
    const next = refresh(e.id, first.data.refresh_token);
    assert.equal(next.status, 200);
    assert.equal(signedIn(next.data.access_token), true);
    ok('remote sign-in: a retried refresh within 15 seconds is answered again, and the new token works');

    // After the window, reuse of a spent token still revokes the whole sign-in.
    now += 61_000;
    assert.equal(refresh(e.id, first.data.refresh_token).data.error, 'invalid_grant');
    assert.equal(refresh(e.id, next.data.refresh_token).data.error, 'invalid_grant');
    assert.equal(signedIn(next.data.access_token), false);
    ok('remote sign-in: reuse after the grace window revokes the sign-in');

    // A revocation whose save fails is retried, no tokens are issued meanwhile, and a restart keeps it.
    const f = await signIn('Unsaved revoke');
    const g = await signIn('Waits for the save');
    failSave = true;
    assert.equal(call('/revoke', 'POST', { form: { token: f.tokens.refresh_token } }).status, 200);
    assert.equal(refresh(g.id, g.tokens.refresh_token).status, 503);
    call('/.well-known/oauth-authorization-server', 'GET');
    assert.ok(persisted().some(family => family.client_id === f.id && family.refresh));
    failSave = false;
    call('/.well-known/oauth-authorization-server', 'GET');
    assert.ok(!persisted().some(family => family.client_id === f.id));
    oauth = make();
    assert.equal(refresh(f.id, f.tokens.refresh_token).data.error, 'invalid_grant');
    assert.equal(refresh(g.id, g.tokens.refresh_token).status, 200);
    ok('remote sign-in: a failed save after a revoke is retried, blocks new tokens, and survives a restart');

    // Spent digests are capped, so the saved file stays small.
    const h = await signIn('Many refreshes');
    let latest = h.tokens;
    for (let count = 0; count < 210; count++) latest = refresh(h.id, latest.refresh_token).data;
    assert.equal(persisted().find(family => family.client_id === h.id).spent.length, 200);
    assert.equal(refresh(h.id, latest.refresh_token).status, 200);
    ok('remote sign-in: spent refresh digests are pruned to a fixed number per sign-in');

    const raw = fs.readFileSync(tokensFile, 'utf8');
    assert.ok(issued.length >= 10);
    for (const token of issued) assert.equal(raw.includes(token), false);
    assert.doesNotMatch(raw, /spar_(access|refresh|code)_/);
    if (process.platform !== 'win32') assert.equal(fs.statSync(tokensFile).mode & 0o777, 0o600);
    assert.deepEqual(fs.readdirSync(root).filter(name => name.startsWith('private-tokens')), ['private-tokens.json']);
    ok('remote sign-in: the saved file holds digests only, with mode 0600');

    let current = a.tokens;
    now += 25 * 60 * minute;
    assert.equal(signedIn(current.access_token), false);
    for (const step of [0, 89 * day, 89 * day]) {
      now += step;
      const next = refresh(a.id, current.refresh_token);
      assert.equal(next.status, 200, JSON.stringify(next.data));
      assert.equal(next.data.expires_in, 15 * 60);
      current = next.data;
    }
    oauth = make();
    now += 91 * day;
    assert.equal(refresh(a.id, current.refresh_token).data.error, 'invalid_grant');
    oauth = make();
    assert.equal(refresh(a.id, current.refresh_token).data.error, 'invalid_grant');
    ok('remote sign-in: each refresh slides the 90-day idle expiry, and 91 idle days sign the client out');

    // Synthetic and runs-only bridges do not drop sign-ins by the private client check or touch the file.
    const savedFile = fs.readFileSync(tokensFile, 'utf8');
    // Fresh bridges: registration times come from the real clock.
    now = Date.now();
    for (const mode of ['SYNTHETIC', 'RUNS']) {
      oauth = createOAuth({ issuer, db, store: fakeStore, run: 'run', mode, print: () => {}, clock });
      const other = await signIn(mode + ' client');
      const record = config.clients.find(client => client.id === other.id);
      delete record.approved;
      call('/.well-known/oauth-authorization-server', 'GET');
      record.approved = true;
      assert.equal(signedIn(other.tokens.access_token), true, mode);
      assert.equal(refresh(other.id, other.tokens.refresh_token).status, 200, mode);
    }
    assert.equal(fs.readFileSync(tokensFile, 'utf8'), savedFile);
    ok('remote sign-in: synthetic and runs-only records are left untouched');

    // The handler is synchronous. Exercise both orders at the same clock time.
    for (const mode of ['PRIVATE', 'RUNS']) {
      oauth = createOAuth({ issuer, db, store: fakeStore, run: 'run', mode, print: () => {}, clock });
      const owner = await signIn(mode + ' refresh first');
      const other = await signIn(mode + ' revoke first');
      const old = owner.tokens.refresh_token;
      const rotated = refresh(owner.id, old);
      assert.equal(rotated.status, 200);
      assert.notEqual(rotated.data.refresh_token, old);
      const revoke = (client, token) => {
        assert.deepEqual(client.authenticated('/revoke', { token }), send(200, ''));
      };
      revoke(owner, 'unknown');
      revoke(other, old);
      assert.equal(signedIn(rotated.data.access_token), true);
      assert.deepEqual(refresh(owner.id, old), rotated);
      revoke(owner, old);
      assert.deepEqual([refresh(owner.id, old).status, refresh(owner.id, rotated.data.refresh_token).status], [400, 400]);
      assert.equal(signedIn(rotated.data.access_token), false);
      assert.equal(signedIn(owner.tokens.access_token), false);

      assert.equal(signedIn(other.tokens.access_token), true);
      revoke(other, other.tokens.refresh_token);
      assert.equal(refresh(other.id, other.tokens.refresh_token).data.error, 'invalid_grant');
      assert.equal(signedIn(other.tokens.access_token), false);

      const access = await signIn(mode + ' access revoke');
      revoke(access, access.tokens.access_token);
      assert.equal(signedIn(access.tokens.access_token), false);
      assert.equal(refresh(access.id, access.tokens.refresh_token).data.error, 'invalid_grant');
      ok('remote sign-in: ' + mode + ' revocation ends only the owning sign-in in either refresh order');
    }

    oauth = make();
    const lost = await signIn('Lost response');
    const original = lost.tokens.refresh_token;
    const middle = refresh(lost.id, original).data;
    oauth = make();
    const replacement = refresh(lost.id, middle.refresh_token).data;
    failSave = true;
    assert.equal(lost.authenticated('/revoke', { token: original }).status, 200);
    assert.equal(signedIn(replacement.access_token), false);
    for (const token of [middle.refresh_token, replacement.refresh_token]) {
      assert.equal(refresh(lost.id, token).status, 503);
    }
    failSave = false;
    call('/.well-known/oauth-authorization-server', 'GET');
    assert.ok(!persisted().some(family => family.client_id === lost.id));
    oauth = make();
    assert.equal(refresh(lost.id, replacement.refresh_token).data.error, 'invalid_grant');
    ok('remote sign-in: revoking an older saved digest retries a failed save and survives restart');
  } finally {
    restore();
    db?.close();
    fs.rmSync(home, { recursive: true, force: true });
  }
};

if (require.main === module) module.exports().catch(error => { console.error(error); process.exitCode = 1; });
