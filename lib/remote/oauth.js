'use strict';

const { randomBytes, createHash, timingSafeEqual } = require('node:crypto');
const { now, addAccount, transaction } = require('../hub/store');
const { storage, maxRedirectUris, validRedirect, clientName, displayClientString, clientAuthMethods, clientAuthMethod } = require('./state');

const random = kind => 'spar_' + kind + '_' + randomBytes(24).toString('hex');
const digest = value => createHash('sha256').update(value || '').digest();
function matchingKey(records, hash) {
  let match;
  for (const key of records.keys()) {
    if (timingSafeEqual(key, hash)) match = key;
  }
  return match;
}
const duplicates = params => new Set(params.keys()).size !== [...params.keys()].length;
// Form keys are user input too. Only print recognized OAuth fields.
const grantFields = [
  'client_id', 'client_secret', 'code', 'code_verifier', 'grant_type', 'redirect_uri',
  'refresh_token', 'resource', 'scope', 'token', 'token_type_hint'
];
function basicCredentials(header) {
  const encoded = /^Basic +([A-Za-z0-9+/]+={0,2})$/i.exec(header)?.[1];
  if (!encoded) return {};
  const bytes = Buffer.from(encoded, 'base64');
  if (bytes.toString('base64').replace(/=+$/, '') !== encoded.replace(/=+$/, '')) return {};
  const value = bytes.toString('utf8');
  const separator = value.indexOf(':');
  if (separator < 0) return {};
  // OAuth applies form encoding to each half before HTTP Basic encodes the pair.
  const decode = part => decodeURIComponent(part.replace(/\+/g, ' '));
  try {
    return { id: decode(value.slice(0, separator)), secret: decode(value.slice(separator + 1)) };
  } catch {
    return {};
  }
}

function validClientSecret(client, secret) {
  return typeof secret === 'string' && hexDigest(client?.client_secret_hash) &&
    timingSafeEqual(digest(secret), Buffer.from(client.client_secret_hash, 'hex'));
}

const htmlText = value => value.replace(/[&<>]/g, char => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' })[char]);
const minute = 60_000;
function registrationExpired(client, time) {
  if (client.approved) return false;
  const age = time - Date.parse(client.pending_since ?? client.created);
  return !(age >= 0 && age < 10 * minute);
}

const day = 24 * 60 * minute;
// A sign-in lasts until it goes unused this long. Each refresh moves the deadline forward.
const idleLifetime = 90 * day;
const maxFamilies = 100;
// Largest spent list accepted from a saved file (older files kept up to this many).
const maxSpent = 10_000;
// Spent refresh digests kept per sign-in for reuse detection, so the saved file stays small. An older
// token is still refused; it just no longer revokes its sign-in.
const keepSpent = 200;
// A just-rotated refresh token used again within this window gets the same answer, not a revocation:
// a client may send two refreshes at once, or retry when the response was lost.
const graceWindow = 15_000;
const hexDigest = value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
const time = value => Number.isSafeInteger(value) && value > 0;

// Persisted sign-ins hold only digests, never raw tokens.
function validTokens(data) {
  return data && data.version === 1 && Array.isArray(data.families) && data.families.length <= maxFamilies * 2 &&
    data.families.every(family => family && typeof family.client_id === 'string' && typeof family.issuer === 'string' &&
      typeof family.resource === 'string' && typeof family.scope === 'string' && time(family.expires) &&
      typeof family.revoked === 'boolean' && (family.refresh === null || hexDigest(family.refresh)) &&
      Array.isArray(family.spent) && family.spent.length <= maxSpent &&
      family.spent.every(entry => Array.isArray(entry) && entry.length === 2 && hexDigest(entry[0]) && time(entry[1])));
}

function clearPrivateGrants(db, clientId) {
  if (db.prepare("SELECT 1 FROM sqlite_schema WHERE name = 'remote_checkpoint_grants'").get()) {
    db.prepare('DELETE FROM main.remote_checkpoint_grants WHERE account_id = ?').run(clientId);
  }
  db.prepare('DELETE FROM main.access_grants WHERE provider_account_id = ?').run(clientId);
  if (db.prepare("SELECT 1 FROM sqlite_schema WHERE name = 'connector_permissions'").get()) {
    db.prepare('DELETE FROM main.connector_permissions WHERE account_id = ?').run(clientId);
  }
}

// Version 1 is the in-memory contract between a running front and installed handlers.
const oauthSessionVersion = 1;

function createSession() {
  return {
    pending: new Map(), codes: new Map(), access: new Map(), refresh: new Map(),
    spentRefresh: new Map(), spentCodes: new Map(),
    // Spent refresh digest to its response within the retry grace window.
    recent: new Map(), families: new Set(),
    // Keep failed revocation saves pending across reloads.
    dirty: false, warned: false
  };
}

function createOAuth({ issuer, db, store, run, mode, print, clock = Date.now }, previousSession) {
  const scope = mode === 'RUNS' ? 'continuity:run' : 'spar';
  const resource = issuer + '/mcp';
  const metadata = issuer + '/.well-known/oauth-protected-resource/mcp';
  const session = previousSession ?? createSession();
  const { pending, codes, access, refresh, spentRefresh, spentCodes, recent, families } = session;
  const persist = mode === 'PRIVATE';

  // Constructing a replacement handler must leave the live session and files untouched.
  if (persist && !previousSession) {
    const saved = store.tokens();
    if (saved !== undefined && !validTokens(saved)) {
      throw new Error('Private remote sign-ins are invalid. Delete ~/.spar/remote/private-tokens.json to sign every client out.');
    }
    const loaded = clock();
    for (const record of saved?.families ?? []) {
      if (record.expires <= loaded) continue;
      const family = {
        clientId: record.client_id, issuer: record.issuer, resource: record.resource, scope: record.scope,
        expires: record.expires, revoked: record.revoked, spent: []
      };
      const binding = { issuer: family.issuer, resource: family.resource, scope: family.scope, family };
      if (record.refresh && !record.revoked) {
        family.refresh = Buffer.from(record.refresh, 'hex');
        refresh.set(family.refresh, { ...binding, expires: family.expires });
      }
      for (const [hash, expires] of record.spent.slice(-keepSpent)) {
        if (expires <= loaded) continue;
        const key = Buffer.from(hash, 'hex');
        spentRefresh.set(key, { ...binding, expires });
        family.spent.push(key);
      }
      if (family.refresh || family.spent.length) families.add(family);
    }
  }

  function save() {
    if (!persist) return;
    store.saveTokens({ version: 1, families: [...families].map(family => ({
      client_id: family.clientId, issuer: family.issuer, resource: family.resource, scope: family.scope,
      expires: family.expires, revoked: Boolean(family.revoked),
      refresh: family.refresh && refresh.has(family.refresh) ? family.refresh.toString('hex') : null,
      spent: family.spent.filter(key => spentRefresh.has(key))
        .map(key => [key.toString('hex'), spentRefresh.get(key).expires])
    })) });
  }

  function prune() {
    const time = clock();
    for (const records of [pending, codes, access, refresh, spentRefresh, spentCodes, recent]) {
      for (const [key, record] of records) {
        if (record.expires <= time) records.delete(key);
      }
    }
    for (const family of families) {
      family.spent = family.spent.filter(key => spentRefresh.has(key));
      // A revoked sign-in refuses its tokens whether or not its digests are kept, so it is forgotten.
      if (family.revoked) for (const key of family.spent) spentRefresh.delete(key);
      if (family.revoked || (!refresh.has(family.refresh) && !family.spent.length)) families.delete(family);
    }
  }

  function revoke(family) {
    family.revoked = true;
    if (family.access) access.delete(family.access);
    if (family.refresh) refresh.delete(family.refresh);
    for (const [key, entry] of recent) if (entry.family === family) recent.delete(key);
  }

  // Saves a pending revocation or removal. A failure leaves dirty set for the next request.
  function flush() {
    if (!session.dirty) return true;
    try { save(); session.dirty = false; session.warned = false; }
    catch (error) {
      // Retried on the next request; said once so the owner can see why refreshes fail.
      if (!session.warned) print?.(`spar remote could not save sign-ins (${error.message}). Token requests wait until it can.`);
      session.warned = true;
    }
    return !session.dirty;
  }

  function revokeSaved(family) {
    revoke(family);
    session.dirty = true;
    flush();
  }

  // A removed or revoked private client loses its sign-ins at once, including the spent digests.
  // Only private mode keeps client records whose sign-ins are tied to this check.
  function dropClients(config) {
    if (!persist) return;
    for (const family of families) {
      if (clientFor(config, family.clientId)?.approved) continue;
      revoke(family);
      for (const key of family.spent) spentRefresh.delete(key);
      families.delete(family);
      session.dirty = true;
    }
    flush();
  }

  const validResource = params => !params.has('resource') || params.get('resource') === resource;
  const validScope = params => !params.has('scope') || params.get('scope') === scope;
  const clientFor = (config, id) => config.clients.find(client => client.id === id && !client.revoked);
  const bound = record => record.issuer === issuer && record.resource === resource && record.scope === scope;

  function authenticate(header, config) {
    const bearer = /^Bearer (spar_access_[a-f0-9]{48})$/i.exec(header || '')?.[1];
    const record = bearer && access.get(matchingKey(access, digest(bearer)));
    if (record && bound(record) && record.expires > clock() && !record.family.revoked) {
      const client = clientFor(config, record.family.clientId);
      if (client?.approved) return client;
    }
  }

  const grantClientMethod = (config, grant) =>
    clientAuthMethod(grant && clientFor(config, grant.clientId ?? grant.family.clientId));

  // Saves the refresh digest and expiry before answering. If saving fails, undo restores the old state, so the
  // client can retry with the token it holds without tripping reuse detection.
  // spentKey: the refresh digest this call spent, if any. Its response is kept for graceWindow.
  function issue(family, json, undo, spentKey, stableToken) {
    const accessToken = random('access');
    const refreshToken = stableToken ?? random('refresh');
    const previous = family.refresh;
    family.refresh = stableToken === undefined ? digest(refreshToken) : previous;
    refresh.set(family.refresh, { issuer, resource, scope, family, expires: family.expires });
    families.add(family);
    // The whole state is written, so this also saves any pending revocation.
    try { save(); session.dirty = false; }
    catch (error) {
      refresh.delete(family.refresh);
      family.refresh = previous;
      undo();
      throw error;
    }
    if (family.access) access.delete(family.access);
    family.access = digest(accessToken);
    access.set(family.access, { issuer, resource, scope, family, expires: Math.min(clock() + 15 * minute, family.expires) });
    const response = { access_token: accessToken, refresh_token: refreshToken, token_type: 'Bearer', scope };
    if (spentKey) recent.set(spentKey, { family, refreshKey: family.refresh, response, expires: clock() + graceWindow });
    return json(200, { ...response, expires_in: Math.floor((access.get(family.access).expires - clock()) / 1000) });
  }

  // The answer already given for a just-spent refresh token, while the tokens it carried are still current.
  function replay(hash, family) {
    const entry = recent.get(matchingKey(recent, hash));
    const current = entry && access.get(family.access);
    if (!entry || entry.family !== family || entry.expires <= clock() || family.revoked ||
        family.refresh !== entry.refreshKey || !refresh.has(entry.refreshKey) || !current || current.expires <= clock()) return;
    return { ...entry.response, expires_in: Math.floor((current.expires - clock()) / 1000) };
  }

  function handle(route, method, query, raw, config, send, json, authorization = '') {
    prune();
    dropClients(config);
    flush();
    const error = (name, status = 400) => json(status, { error: name });
    if (route === '/.well-known/oauth-authorization-server') {
      return json(200, {
        issuer, authorization_endpoint: issuer + '/authorize', token_endpoint: issuer + '/token',
        registration_endpoint: issuer + '/register', revocation_endpoint: issuer + '/revoke',
        response_types_supported: ['code'], grant_types_supported: ['authorization_code', 'refresh_token'],
        code_challenge_methods_supported: ['S256'], token_endpoint_auth_methods_supported: clientAuthMethods,
        revocation_endpoint_auth_methods_supported: clientAuthMethods, scopes_supported: [scope]
      });
    }
    if (route.startsWith('/.well-known/oauth-protected-resource')) {
      return json(200, { resource, authorization_servers: [issuer], scopes_supported: [scope], bearer_methods_supported: ['header'] });
    }

    if (route === '/register') {
      const refused = (code, field, status = 400) => {
        print?.(`spar remote /register refused: ${code} (${field})`);
        return error(code, status);
      };
      let data;
      try { data = JSON.parse(raw); }
      catch { return refused('invalid_client_metadata', 'JSON body'); }
      const redirects = data?.redirect_uris;
      if (!Array.isArray(redirects) || !redirects.length) {
        return refused('invalid_redirect_uri', 'redirect_uris: expected a non-empty array');
      }
      if (redirects.length > maxRedirectUris) {
        return refused('invalid_redirect_uri', `redirect_uris: too many (${redirects.length}, max ${maxRedirectUris})`);
      }
      const invalidRedirect = redirects.findIndex(uri => !validRedirect(uri));
      if (invalidRedirect !== -1) {
        return refused('invalid_redirect_uri', `redirect_uris: invalid URI at position ${invalidRedirect + 1}`);
      }
      if (data.client_name !== undefined && !clientName(data.client_name)) {
        return refused('invalid_client_metadata', 'client_name');
      }
      const authMethod = data.token_endpoint_auth_method === undefined ? 'none' : data.token_endpoint_auth_method;
      if (!clientAuthMethods.includes(authMethod)) {
        return refused('invalid_client_metadata', 'token_endpoint_auth_method not supported' + (typeof authMethod === 'string' && /^[a-z_]{1,40}$/.test(authMethod) ? ': ' + authMethod : ''));
      }
      const beforeExpired = config.clients;
      const expired = config.clients.filter(client => !client.revoked && registrationExpired(client, clock()));
      config.clients = config.clients.filter(client => !expired.includes(client));
      if (config.clients.length >= 100 || config.clients.filter(client => !client.approved && !client.revoked).length >= 30) {
        return refused('temporarily_unavailable', 'client registration limit', 503);
      }
      const id = random('client');
      const secret = authMethod === 'none' ? undefined : randomBytes(32).toString('base64url');
      const client = {
        id, name: data.client_name ?? 'MCP client', redirects,
        created: now(), last_used: null, approved: false, revoked: false,
        ...(secret && { token_endpoint_auth_method: authMethod, client_secret_hash: digest(secret).toString('hex') })
      };
      let saved = false;
      try {
        transaction(db, () => {
          const remove = db.prepare("DELETE FROM provider_accounts WHERE id = ? AND provider = 'remote'");
          for (const stale of expired) {
            if (mode === 'PRIVATE') clearPrivateGrants(db, stale.id);
            remove.run(stale.id);
          }
          addAccount(db, 'remote', id, client.created, id);
          config.clients.push(client);
          store.saveConfig(config, mode);
          saved = true;
        });
      } catch (error) {
        config.clients = beforeExpired;
        if (saved) { try { store.saveConfig(config, mode); } catch { /* keep the first error */ } }
        throw error;
      }
      // Removed clients lose any saved sign-ins too.
      if (expired.length) dropClients(config);
      return json(201, {
        client_id: id, client_name: client.name, redirect_uris: client.redirects, token_endpoint_auth_method: authMethod,
        ...(secret && { client_secret: secret, client_secret_expires_at: 0 }),
        response_types: ['code'], grant_types: ['authorization_code', 'refresh_token']
      });
    }

    if (route === '/authorize' && method === 'GET') {
      const client = clientFor(config, query.get('client_id'));
      const redirect = query.get('redirect_uri');
      if (duplicates(query) || !client?.redirects.includes(redirect)) return error('invalid_request');
      const challenge = query.get('code_challenge');
      if (query.get('response_type') !== 'code') return error('unsupported_response_type');
      // A 32-byte digest has two zero pad bits in the last base64url character.
      if (query.get('code_challenge_method') !== 'S256' || !/^[A-Za-z0-9_-]{42}[AEIMQUYcgkosw048]$/.test(challenge)) {
        return error('invalid_request');
      }
      const challengeHash = Buffer.from(challenge, 'base64url');
      if (!validScope(query)) return error('invalid_scope');
      if (!validResource(query)) return error('invalid_target');
      if (pending.size >= 100 || codes.size >= 1000) return error('temporarily_unavailable', 503);
      const id = randomBytes(8).toString('hex');
      const csrf = random('csrf');
      const created = clock();
      const expires = created + 5 * minute;
      let requests = store.pending(run, created);
      if (['PRIVATE', 'RUNS'].includes(mode) && !client.approved) {
        // Grants from a previous request must not carry over to this one.
        if (mode === 'PRIVATE') transaction(db, () => clearPrivateGrants(db, client.id));
        for (const [requestId, request] of pending) {
          if (request.clientId === client.id) pending.delete(requestId);
        }
        requests = requests.filter(request => request.clientId !== client.id);
      }
      if (!client.approved) {
        client.pending_since = new Date(created).toISOString();
        store.saveConfig(config, mode);
      }
      const name = displayClientString(client.name, 80);
      requests.push({
        // Show only the callback's origin: it identifies the app without exposing paths or query values.
        id, clientId: client.id, name, redirect_uri: new URL(redirect).origin,
        created: new Date(created).toISOString(), expires, approved: false
      });
      store.savePending(run, requests);
      pending.set(id, {
        clientId: client.id, redirect, challenge: challengeHash, state: query.get('state'),
        csrfHash: digest(csrf), expires
      });
      const uri = displayClientString(redirect, 16384);
      print(`Approval request ${id} from ${name} (callback ${new URL(redirect).origin}). Approve with: spar remote approve ${id}`);
      return send(200, `<!doctype html><html lang="en"><meta charset="utf-8"><title>Authorize SPAR</title>
<h1>Authorize SPAR</h1>
<p>Match this request to the line in your terminal. Approve only a connection you started. Projects require a separate grant.</p>
<dl><dt>Request ID</dt><dd>${id}</dd>
<dt>Client-supplied name</dt><dd>${htmlText(name)}</dd>
<dt>Client-supplied redirect URI</dt><dd>${htmlText(uri)}</dd></dl>
<form action="/authorize" method="post">
<input type="hidden" name="request_id" value="${id}">
<input type="hidden" name="csrf" value="${csrf}">
<p>Approve this request by running: <code>spar remote approve ${id}</code></p>
<button type="submit">Continue</button>
</form></html>`, {
        'Content-Type': 'text/html; charset=utf-8',
        'Content-Security-Policy': "default-src 'none'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'"
      });
    }

    const form = new URLSearchParams(raw);
    const basic = /^Basic(?:\s|$)/i.test(authorization);
    const refused = (name, reason, status = 400, headers) => {
      const auth = basic ? 'basic' : form.has('client_secret') ? 'post' : 'none';
      const fields = grantFields.filter(field => form.has(field)).join(',');
      const other = new Set([...form.keys()].filter(field => !grantFields.includes(field))).size;
      print?.(`spar remote ${route} refused: ${name} (${reason}) auth=${auth} fields=${fields}${other ? ` +${other} other` : ''}`);
      return json(status, { error: name }, headers);
    };
    if (duplicates(form)) {
      return route === '/authorize' ? send(403, 'Not approved yet') : refused('invalid_request', 'duplicate_fields');
    }
    if (route === '/authorize') {
      const requestId = form.get('request_id');
      const request = pending.get(requestId);
      const client = request && clientFor(config, request.clientId);
      const requests = store.pending(run, clock());
      const approval = requests.find(record => record.id === requestId && record.approved);
      if (!client?.redirects.includes(request.redirect) || registrationExpired(client, clock()) ||
          !timingSafeEqual(digest(form.get('csrf')), request.csrfHash) ||
          !approval) {
        return send(403, 'Not approved yet');
      }
      pending.delete(requestId);
      store.savePending(run, requests.filter(record => record.id !== requestId));
      db.prepare('INSERT OR IGNORE INTO provider_accounts VALUES (?, ?, ?, ?)')
        .run(client.id, 'remote', client.id, client.created);
      if (approval.images === true) client.images = true;
      client.approved = true;
      delete client.pending_since;
      if (mode === 'RUNS' && approval.runGrants?.length) {
        transaction(db, () => {
          const grant = db.prepare(`INSERT OR IGNORE INTO connector_permissions (account_id, project_id, scope)
            SELECT ?, id, ? FROM projects WHERE id = ?`);
          for (const [project, scope] of approval.runGrants) grant.run(client.id, scope, project);
          store.saveConfig(config, mode);
        });
      } else store.saveConfig(config, mode);
      const code = random('code');
      codes.set(digest(code), {
        clientId: request.clientId, redirect: request.redirect, challenge: request.challenge,
        issuer, resource, scope, expires: clock() + minute
      });
      const redirect = new URL(request.redirect);
      redirect.searchParams.set('code', code);
      redirect.searchParams.delete('error');
      if (request.state === null) redirect.searchParams.delete('state');
      else redirect.searchParams.set('state', request.state);
      // Start a new navigation so form-action does not govern the client's redirects.
      const url = htmlText(redirect.href).replace(/"/g, '&quot;');
      return send(200, `<!doctype html><html lang="en"><meta charset="utf-8"><title>Continue to client</title>
<meta http-equiv="refresh" content="0;url=${url}">
<p><a href="${url}">Continue to ${htmlText(redirect.origin)}</a></p></html>`, {
        'Content-Type': 'text/html; charset=utf-8',
        'Content-Security-Policy': "default-src 'none'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'",
        'Referrer-Policy': 'no-referrer',
        'Cache-Control': 'no-store'
      });
    }

    const formId = form.get('client_id');
    const credentials = basic ? basicCredentials(authorization) : {};
    const clientId = basic ? credentials.id : formId;
    const type = form.get('grant_type');
    const client = clientFor(config, clientId) ??
      (route === '/token' && type === 'refresh_token' ? config.clients.find(record =>
        record.id === clientId && record.revoked && clientAuthMethod(record) !== 'none') : undefined);
    const authMethod = clientAuthMethod(client);
    const invalidClient = (method, reason) => refused('invalid_client', reason, 401,
      basic || method === 'client_secret_basic' ? { 'WWW-Authenticate': 'Basic realm="spar"' } : undefined);
    if (basic || authMethod !== 'none') {
      const registeredMethod = basic ? 'client_secret_basic' : 'client_secret_post';
      const secret = basic ? credentials.secret : form.get('client_secret');
      if (!client) return invalidClient(authMethod, 'unknown_client');
      if (!client.approved) return invalidClient(authMethod, 'client_not_approved');
      if (authMethod !== registeredMethod ||
          (basic && (form.has('client_secret') || (form.has('client_id') && formId !== client.id)))) {
        return invalidClient(authMethod, 'client_auth_method');
      }
      if (!validClientSecret(client, secret)) return invalidClient(authMethod, 'client_secret');
      if (client.revoked) return refused('invalid_grant', 'client_revoked');
    }

    if (route === '/revoke') {
      if (!form.get('token')) return refused('invalid_request', 'token_missing');
      const hash = digest(form.get('token'));
      const record = access.get(matchingKey(access, hash)) || refresh.get(matchingKey(refresh, hash)) ||
        spentRefresh.get(matchingKey(spentRefresh, hash));
      const callerId = basic ? client.id : formId;
      // Public clients may omit their ID, so use the token binding before allowing anonymous revocation.
      if (callerId === null) {
        const ownerMethod = grantClientMethod(config, record);
        if (ownerMethod !== 'none') return invalidClient(ownerMethod, 'client_auth_method');
      }
      if (record && (callerId === null || callerId === record.family.clientId)) {
        revokeSaved(record.family);
      }
      return send(200, '');
    }

    if (session.dirty) return refused('temporarily_unavailable', 'busy', 503);
    if (!client?.approved) {
      // A Basic client can omit client_id from the form. Challenge it even if the header is missing.
      if (formId === null) {
        let grant;
        if (type === 'authorization_code') {
          const hash = digest(form.get('code'));
          grant = codes.get(matchingKey(codes, hash)) || spentCodes.get(matchingKey(spentCodes, hash));
        } else if (type === 'refresh_token') {
          const hash = digest(form.get('refresh_token'));
          grant = refresh.get(matchingKey(refresh, hash)) || spentRefresh.get(matchingKey(spentRefresh, hash));
        }
        const ownerMethod = grantClientMethod(config, grant);
        if (ownerMethod !== 'none') return invalidClient(ownerMethod, 'client_auth_method');
      }
      return refused('invalid_client', client ? 'client_not_approved' : 'unknown_client');
    }
    if (!validResource(form)) return refused('invalid_target', 'resource');
    if (!validScope(form)) return refused('invalid_scope', 'scope');
    if (type === 'authorization_code') {
      const hash = digest(form.get('code'));
      const key = matchingKey(codes, hash);
      const previous = spentCodes.get(matchingKey(spentCodes, hash));
      const code = previous || codes.get(key);
      const verifier = form.get('code_verifier') || '';
      if (!code || !bound(code)) return refused('invalid_grant', 'code_unknown');
      if (code.clientId !== client.id) return refused('invalid_grant', 'code_client');
      if (code.redirect !== form.get('redirect_uri')) return refused('invalid_grant', 'redirect_uri');
      if (!/^[A-Za-z0-9._~-]{43,128}$/.test(verifier) || !timingSafeEqual(digest(verifier), code.challenge)) {
        return refused('invalid_grant', 'code_verifier');
      }
      if (previous) {
        revokeSaved(previous.family);
        return refused('invalid_grant', 'code_replayed');
      }
      // Recheck expiry at the moment of use, not only when expired codes are pruned.
      if (code.expires <= clock()) {
        codes.delete(key);
        return refused('invalid_grant', 'code_expired');
      }
      if (spentCodes.size >= 1000) return refused('temporarily_unavailable', 'busy', 503);
      // At the sign-in limit, the one unused longest is signed out to make room.
      if (refresh.size >= maxFamilies) {
        const idlest = [...refresh.values()].reduce((a, b) => (b.family.expires < a.family.expires ? b : a)).family;
        revoke(idlest);
        // Saved by issue below; if that save fails, session.dirty keeps it pending.
        session.dirty = true;
      }
      codes.delete(key);
      const family = { clientId: client.id, issuer, resource, scope, expires: clock() + idleLifetime, spent: [] };
      // A replayed code revokes the sign-in it created. That check only needs to outlast the code itself by a margin.
      spentCodes.set(key, { ...code, family, expires: clock() + day });
      return issue(family, json, () => {
        codes.set(key, code);
        spentCodes.delete(key);
        families.delete(family);
      });
    }

    if (type === 'refresh_token') {
      const refreshToken = form.get('refresh_token');
      const hash = digest(refreshToken);
      const key = matchingKey(refresh, hash);
      const previous = authMethod === 'none' ? spentRefresh.get(matchingKey(spentRefresh, hash)) : undefined;
      const record = refresh.get(key) || previous;
      if (!record || !bound(record) || record.family.revoked) return refused('invalid_grant', 'refresh_unknown');
      if (record.family.clientId !== client.id) return refused('invalid_grant', 'refresh_client');
      if (previous) {
        const again = replay(hash, record.family);
        if (again) return json(200, again);
        // Reuse after the grace window, or after the new token was used: revoke the whole sign-in.
        revokeSaved(record.family);
        return refused('invalid_grant', 'refresh_replayed');
      }
      const family = record.family;
      if (authMethod !== 'none') {
        const expires = family.expires;
        family.expires = clock() + idleLifetime;
        return issue(family, json, () => {
          family.expires = expires;
          refresh.set(key, record);
        }, undefined, refreshToken);
      }
      const before = { expires: family.expires, spent: family.spent.slice() };
      const dropped = family.spent.length >= keepSpent ? family.spent.shift() : undefined;
      const droppedRecord = dropped && spentRefresh.get(dropped);
      if (dropped) spentRefresh.delete(dropped);
      refresh.delete(key);
      // Sliding idle expiry: every refresh moves the deadline to idleLifetime from now. There is no absolute cap.
      family.expires = clock() + idleLifetime;
      spentRefresh.set(key, { ...record, expires: family.expires });
      family.spent.push(key);
      return issue(family, json, () => {
        spentRefresh.delete(key);
        if (dropped) spentRefresh.set(dropped, droppedRecord);
        refresh.set(key, record);
        Object.assign(family, before);
      }, key);
    }
    return refused('unsupported_grant_type', 'grant_type');
  }

  // Refresh the client config reader on the first request after a live swap. The
  // front still holds the original store object, including its operation locks.
  let refreshConfig = Boolean(previousSession && store.tunnelFile);
  const sync = config => {
    if (refreshConfig) {
      const installedStore = storage();
      if (installedStore.tunnelFile !== store.tunnelFile) throw new Error('Remote configuration location changed.');
      store.config = installedStore.config;
      refreshConfig = false;
    }
    dropClients(config);
    flush();
  };
  return { authenticate, handle, sync, session, challenge: `Bearer resource_metadata="${metadata}", scope="${scope}"` };
}

module.exports = { createOAuth, registrationExpired, clearPrivateGrants, oauthSessionVersion };
