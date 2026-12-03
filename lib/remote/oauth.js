'use strict';

// OAuth flow adapted from docs/reference/phase0-oauth-bridge.mjs.
const { randomBytes, createHash, timingSafeEqual } = require('node:crypto');
const { now, addAccount, transaction } = require('../hub/store');
const { validRedirect, clientName, displayClientString } = require('./state');

const random = kind => 'spar_' + kind + '_' + randomBytes(24).toString('hex');
const digest = (value, encoding = 'hex') => createHash('sha256').update(value || '').digest(encoding);
const duplicates = params => new Set(params.keys()).size !== [...params.keys()].length;
const htmlText = value => value.replace(/[&<>]/g, char => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' })[char]);
const scope = 'spar';
const minute = 60_000;
const refreshLifetime = 24 * 60 * minute;

function createOAuth({ issuer, db, store, print, clock = Date.now }) {
  const resource = issuer + '/mcp';
  const metadata = issuer + '/.well-known/oauth-protected-resource/mcp';
  const pending = new Map();
  const codes = new Map();
  const access = new Map();
  const refresh = new Map();
  const spentRefresh = new Map();
  const spentCodes = new Map();

  function prune() {
    const time = clock();
    for (const records of [pending, codes, access, refresh, spentRefresh, spentCodes]) {
      for (const [key, record] of records) {
        if (record.expires <= time) records.delete(key);
      }
    }
  }

  function revoke(family) {
    family.revoked = true;
    if (family.access) access.delete(family.access);
    if (family.refresh) refresh.delete(family.refresh);
  }

  const validResource = params => !params.has('resource') || params.get('resource') === resource;
  const validScope = params => !params.has('scope') || params.get('scope') === scope;
  const clientFor = (config, id) => config.clients.find(client => client.id === id && !client.revoked);
  const bound = record => record.issuer === issuer && record.resource === resource && record.scope === scope;

  function authenticate(header, config) {
    const bearer = /^Bearer (spar_access_[a-f0-9]{48})$/i.exec(header || '')?.[1];
    const record = bearer && access.get(digest(bearer));
    if (record && bound(record) && record.expires > clock() && !record.family.revoked) {
      const client = clientFor(config, record.family.clientId);
      if (client?.approved) return client;
    }
  }

  function issue(family, json) {
    const accessToken = random('access');
    const refreshToken = random('refresh');
    if (family.access) access.delete(family.access);
    family.access = digest(accessToken);
    family.refresh = digest(refreshToken);
    access.set(family.access, { issuer, resource, scope, family, expires: Math.min(clock() + 15 * minute, family.expires) });
    refresh.set(family.refresh, { issuer, resource, scope, family, expires: family.expires });
    return json(200, {
      access_token: accessToken, refresh_token: refreshToken, token_type: 'Bearer', scope,
      expires_in: Math.floor((access.get(family.access).expires - clock()) / 1000)
    });
  }

  function handle(route, method, query, raw, config, send, json) {
    prune();
    const error = (name, status = 400) => json(status, { error: name });
    if (route === '/.well-known/oauth-authorization-server') {
      return json(200, {
        issuer, authorization_endpoint: issuer + '/authorize', token_endpoint: issuer + '/token',
        registration_endpoint: issuer + '/register', revocation_endpoint: issuer + '/revoke',
        response_types_supported: ['code'], grant_types_supported: ['authorization_code', 'refresh_token'],
        code_challenge_methods_supported: ['S256'], token_endpoint_auth_methods_supported: ['none'],
        revocation_endpoint_auth_methods_supported: ['none'], scopes_supported: [scope]
      });
    }
    if (route.startsWith('/.well-known/oauth-protected-resource')) {
      return json(200, { resource, authorization_servers: [issuer], scopes_supported: [scope], bearer_methods_supported: ['header'] });
    }

    if (route === '/register') {
      let data;
      try { data = JSON.parse(raw); }
      catch { return error('invalid_client_metadata'); }
      if (!Array.isArray(data?.redirect_uris) || !data.redirect_uris.length || data.redirect_uris.length > 5 ||
          !data.redirect_uris.every(validRedirect)) return error('invalid_redirect_uri');
      if ((data.client_name !== undefined && !clientName(data.client_name)) ||
          (data.token_endpoint_auth_method !== undefined && data.token_endpoint_auth_method !== 'none')) {
        return error('invalid_client_metadata');
      }
      const expired = config.clients.filter(client => !client.approved && !client.revoked &&
        clock() - Date.parse(client.created) >= 10 * minute);
      config.clients = config.clients.filter(client => !expired.includes(client));
      if (config.clients.length >= 100 || config.clients.filter(client => !client.approved && !client.revoked).length >= 30) {
        return error('temporarily_unavailable', 503);
      }
      const id = random('client');
      const client = {
        id, name: data.client_name ?? 'MCP client', redirects: data.redirect_uris,
        created: now(), last_used: null, approved: false, revoked: false
      };
      transaction(db, () => {
        const remove = db.prepare("DELETE FROM provider_accounts WHERE id = ? AND provider = 'remote'");
        for (const stale of expired) remove.run(stale.id);
        addAccount(db, 'remote', id, client.created, id);
      });
      config.clients.push(client);
      store.saveConfig(config);
      return json(201, {
        client_id: id, client_name: client.name, redirect_uris: client.redirects, token_endpoint_auth_method: 'none',
        response_types: ['code'], grant_types: ['authorization_code', 'refresh_token']
      });
    }

    if (route === '/authorize' && method === 'GET') {
      const client = clientFor(config, query.get('client_id'));
      const redirect = query.get('redirect_uri');
      if (duplicates(query) || !client?.redirects.includes(redirect)) return error('invalid_request');
      const challenge = query.get('code_challenge');
      if (query.get('response_type') !== 'code') return error('unsupported_response_type');
      if (query.get('code_challenge_method') !== 'S256' || !/^[A-Za-z0-9_-]{43}$/.test(challenge)) {
        return error('invalid_request');
      }
      if (!validScope(query)) return error('invalid_scope');
      if (!validResource(query)) return error('invalid_target');
      if (pending.size >= 100) return error('temporarily_unavailable', 503);
      const id = randomBytes(8).toString('hex');
      const consent = random('consent');
      pending.set(id, {
        clientId: client.id, redirect, challenge, state: query.get('state'),
        consentHash: Buffer.from(digest(consent), 'hex'), expires: clock() + 5 * minute
      });
      const name = displayClientString(client.name, 80);
      const uri = displayClientString(redirect, 16384);
      print(`Approval request ${id} | Client-supplied name: ${name} | Client-supplied redirect URI: ${uri} | One-time owner code: ${consent}`);
      const destination = new URL(redirect);
      return send(200, `<!doctype html><html lang="en"><meta charset="utf-8"><title>Authorize SPAR</title>
<h1>Authorize SPAR</h1>
<p>Match this request to the line in your terminal. Approve only a connection you started. Projects require a separate grant.</p>
<dl><dt>Request ID</dt><dd>${id}</dd>
<dt>Client-supplied name</dt><dd>${htmlText(name)}</dd>
<dt>Client-supplied redirect URI</dt><dd>${htmlText(uri)}</dd></dl>
<form action="/authorize" method="post">
<input type="hidden" name="request_id" value="${id}">
<label>One-time owner code <input type="password" name="consent_code" required></label>
<button type="submit">Authorize</button>
</form></html>`, {
        'Content-Type': 'text/html; charset=utf-8',
        'Content-Security-Policy': `default-src 'none'; form-action 'self' ${destination.origin}; frame-ancestors 'none'; base-uri 'none'`
      });
    }

    const form = new URLSearchParams(raw);
    if (duplicates(form)) return error('invalid_request');
    if (route === '/authorize') {
      const requestId = form.get('request_id');
      const request = pending.get(requestId);
      const client = request && clientFor(config, request.clientId);
      if (!client || (!client.approved && clock() - Date.parse(client.created) >= 10 * minute) ||
          !timingSafeEqual(Buffer.from(digest(form.get('consent_code')), 'hex'), request.consentHash)) {
        return error('access_denied', 403);
      }
      pending.delete(requestId);
      db.prepare('INSERT OR IGNORE INTO provider_accounts VALUES (?, ?, ?, ?)')
        .run(client.id, 'remote', client.id, client.created);
      client.approved = true;
      store.saveConfig(config);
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
      return send(303, '', { Location: redirect.href });
    }

    if (route === '/revoke') {
      if (!form.get('token')) return error('invalid_request');
      const key = digest(form.get('token'));
      const record = access.get(key) || refresh.get(key);
      if (record && (!form.has('client_id') || form.get('client_id') === record.family.clientId)) revoke(record.family);
      return send(200, '');
    }

    const client = clientFor(config, form.get('client_id'));
    if (!client?.approved) return error('invalid_client');
    if (!validResource(form)) return error('invalid_target');
    if (!validScope(form)) return error('invalid_scope');
    const type = form.get('grant_type');
    if (type === 'authorization_code') {
      const key = digest(form.get('code'));
      const previous = spentCodes.get(key);
      const code = previous || codes.get(key);
      const verifier = form.get('code_verifier') || '';
      if (!code || !bound(code) || code.clientId !== client.id || code.redirect !== form.get('redirect_uri') ||
          !/^[A-Za-z0-9._~-]{43,128}$/.test(verifier) || digest(verifier, 'base64url') !== code.challenge) {
        return error('invalid_grant');
      }
      if (previous) {
        revoke(previous.family);
        return error('invalid_grant');
      }
      if (refresh.size >= 100 || spentCodes.size >= 1000) return error('temporarily_unavailable', 503);
      codes.delete(key);
      const family = { clientId: client.id, expires: clock() + refreshLifetime };
      spentCodes.set(key, { ...code, family, expires: family.expires });
      return issue(family, json);
    }

    if (type === 'refresh_token') {
      const key = digest(form.get('refresh_token'));
      const record = refresh.get(key) || spentRefresh.get(key);
      if (!record || !bound(record) || record.family.clientId !== client.id || record.family.revoked) return error('invalid_grant');
      if (spentRefresh.has(key)) {
        revoke(record.family);
        return error('invalid_grant');
      }
      if (spentRefresh.size >= 10_000) return error('temporarily_unavailable', 503);
      refresh.delete(key);
      spentRefresh.set(key, record);
      return issue(record.family, json);
    }
    return error('unsupported_grant_type');
  }

  return { authenticate, handle, challenge: `Bearer resource_metadata="${metadata}", scope="${scope}"` };
}

module.exports = { createOAuth };
