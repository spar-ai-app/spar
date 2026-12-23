'use strict';

// Redaction rules for hub history: formats that must be removed, ordinary text that must survive,
// JSON that must stay valid, and inputs large enough to break a careless pattern.
// Synthetic values only. Credential-shaped strings are assembled at run time, so no line here looks like one.
const assert = require('node:assert/strict');
const { MARK, redactor, redactBytes } = require('../lib/hub/redact');

module.exports = function testRedact(ok) {
  const { redactCredentials } = require('../lib/hub/redact');
  const { fileArtifact } = require('../lib/hub/artifacts');
  const fake = 'FixtureOnly12345';
  const begin = '-----BEGIN ' + 'PRIVATE KEY-----';
  const end = begin.replace('BEGIN', 'END');
  const pgp = begin.replace('PRIVATE KEY', 'PGP PRIVATE KEY BLOCK');
  const example = [begin, 'ExampleWords', end].join('\n');
  const proseEnd = example + ' is the closing marker.';
  // All 20 padded values were masked by d3d1cb2.
  const padded = Array.from({ length: 10 }, (_, i) =>
    ['Demo' + i + '/Sample=', '/Sample' + i + 'AB==']).flat();
  const messages = [
    ...padded.map(value => ['legacy padded ' + value, 'API_KEY=' + value, 'API_KEY=' + MARK]),
    ...['a1b2cccc!/x', 'a1b2cccc/x.123', 'a1b2cccc/x.abcdef', 'x/a1b2cccc.txt',
      'x/a1b2cccc.abc12', 'a1b2cccc/x.a-b'].map(value =>
      ['slash punctuation ' + value, 'API_KEY=' + value, 'API_KEY=' + MARK]),
    ...['a1b2cccc/x.a', 'a1b2cccc/x.1234z', 'https://example.org/a1b2cccc'].map(value =>
      ['slash exception ' + value, 'API_KEY=' + value, 'API_KEY=' + value]),
    ...[' \t', '\\nnext', '"', "'", ',', ']', '}', ')'].map(tail =>
      ['PEM boundary ' + JSON.stringify(tail), example + tail, MARK + tail]),
    ['PEM prose', proseEnd, proseEnd],
    ['PEM JSON', JSON.stringify({ key: example }), JSON.stringify({ key: MARK })],
    ['PEM YAML', 'key: |\n  ' + example.replaceAll('\n', '\n  ') + '\nnext: ok', 'key: |\n  ' + MARK + '\nnext: ok'],
    ...['m7k4q9v2n8x5/tzqwmxpnrsvk', 'x/a1b2cccc', 'x/Abcdefghijk1'].map(value =>
      ['opaque part ' + value, 'API_KEY=' + value, 'API_KEY=' + MARK]),
    ...['config2/keys3', 'src/v2/keys', 'secrets/prod-2026/key1', 'src/myFolder123',
      '/m7k4q9v2/x', './m7k4q9v2/x', '../m7k4q9v2/x', '~/m7k4q9v2/x', 'C:/m7k4q9v2/x',
      'm7k4q9v2/x.txt'].map(value => ['path ' + value, 'API_KEY=' + value, 'API_KEY=' + value]),
    ...['\n', '\r\n'].flatMap(eol => [[], ['=Ab3+']].map(checksum =>
      ['PGP ' + JSON.stringify(eol) + checksum, [pgp, '', 'A'.repeat(64), ...checksum,
        pgp.replace('BEGIN', 'END')].join(eol), MARK])),
    ['dash API key', '--api-key=-Ab3Cd4Ef5Gh6', '--api-key=' + MARK],
    ...['--token=-1', '--max-tokens=-1', '--password --verbose'].map(input => [input, input, input]),
    ['slash in API key', 'api_key=AbC-123_/def456', 'api_key=' + MARK],
    ['slash in lowercase API key', 'api_key=abc123/def456', 'api_key=' + MARK],
    ['bearer field', JSON.stringify({ bearer: fake }), JSON.stringify({ bearer: MARK })],
    ['PowerShell', `$env:API_KEY = "${fake}"`, `$env:API_KEY = "${MARK}"`],
    ['letters in PEM', [begin, 'A'.repeat(64), 'FakeDataOnly1234', end].join('\n'), MARK],
    ['short PEM lines', [begin, 'AAAA', 'BBBB', end].join('\n'), MARK],
    ['short dash password', 'tool --password=-x', 'tool --password=' + MARK],
    ['dash in password', 'tool --password=-hunter2', 'tool --password=' + MARK],
  ];
  for (const [label, input, expected] of messages) {
    ok.check('message redaction: ' + label, () => {
      const record = redactCredentials({ content: 'password=' + fake + '\n' + input }, {});
      assert.equal(record.content, 'password=' + MARK + '\n' + expected);
    });
  }
  for (const order of ['LE', 'BE']) {
    ok.check('created file redaction: UTF-16' + order, () => {
      const copy = text => {
        const bytes = Buffer.from('\ufeff' + text, 'utf16le');
        return fileArtifact('notes.txt', order === 'BE' ? bytes.swap16() : bytes, true, process.cwd());
      };
      const secret = copy('password=' + fake);
      const clean = copy('ordinary notes');
      assert.ok(secret.bytes && clean.bytes);
      const { artifacts } = redactCredentials({ artifacts: [secret, clean] }, {});
      assert.equal(artifacts[0].sha256, secret.sha256);
      assert.ok(!Object.hasOwn(artifacts[0], 'bytes'));
      assert.equal(artifacts[1].bytes, clean.bytes);
    });
  }

  const mixed = n => 'Ab3'.repeat(n);
  const key = mixed(8);
  const pass = 'Synth3tic!' + 'Pass';
  const word = 'PRIVATE';
  const env = {
    DEMO_SERVICE_TOKEN: 'env-' + 'Zx9'.repeat(6), MAX_OUTPUT_TOKENS: '32000', SHORT_SECRET: 'abc',
    DEMO_TOKEN_FILE: '/tmp/demo/token-file.json', MARK_SECRET: 'redacted',
  };
  const run = text => {
    const counts = {};
    return { out: redactor({ env, counts })(text), counts };
  };
  const synthetic = /Ab3|Synth3tic|hunter2|Zx9/;

  const pw = 'hunter' + '2xQ9';
  const token = 'Zq8Lm2Xv9Tn4' + 'Rk7Wp3Jd6Hs1';
  const options = [
    [`tool --extra=--password=${pw}`, 'tool --extra=--password=[redacted]'],
    [`pytest --addopts=--api-key=${token} tests/`, 'pytest --addopts=--api-key=[redacted] tests/'],
    [`helm --set=--auth-token=${token}`, 'helm --set=--auth-token=[redacted]'],
    [`mvn -Dargs=-Dpassword=${pw}`, 'mvn -Dargs=-Dpassword=[redacted]'],
    ['wrap --args=--password="hunter2x Q9"', 'wrap --args=--password="[redacted]"'],
    [`tool --args=${pw}`, `tool --args=${pw}`],
    [`tool --args=-${pw}`, `tool --args=-${pw}`],
    [`tool --args=--token=${token}`, 'tool --args=--token=[redacted]'],
    [`tool --args="${pw}"`, `tool --args="${pw}"`],
    [`tool --args="-${pw}"`, `tool --args="-${pw}"`],
    [`tool --args="--token=${token}"`, 'tool --args="--token=[redacted]"'],
    [`tool --args='${pw}'`, `tool --args='${pw}'`],
    [`tool --args='-${pw}'`, `tool --args='-${pw}'`],
    [`tool --args='--token=${token}'`, "tool --args='--token=[redacted]'"],
    [`tool --args ${pw}`, `tool --args ${pw}`],
    [`tool --args -${pw}`, `tool --args -${pw}`],
    [`tool --args --token=${token}`, 'tool --args --token=[redacted]'],
    [`tool --args "${pw}"`, `tool --args "${pw}"`],
    [`tool --args "-${pw}"`, `tool --args "-${pw}"`],
    [`tool --args "--token=${token}"`, 'tool --args "--token=[redacted]"'],
    [`tool --args '${pw}'`, `tool --args '${pw}'`],
    [`tool --args '-${pw}'`, `tool --args '-${pw}'`],
    [`tool --args '--token=${token}'`, "tool --args '--token=[redacted]'"],
    [`tool --password=${pw}`, 'tool --password=[redacted]'],
    [`tool --password=-${pw}`, 'tool --password=[redacted]'],
    [`tool --password=--token=${token}`, 'tool --password=[redacted]'],
    [`tool --password="${pw}"`, 'tool --password="[redacted]"'],
    [`tool --password="-${pw}"`, 'tool --password="[redacted]"'],
    [`tool --password="--token=${token}"`, 'tool --password="[redacted]"'],
    [`tool --password='${pw}'`, "tool --password='[redacted]'"],
    [`tool --password='-${pw}'`, "tool --password='[redacted]'"],
    [`tool --password='--token=${token}'`, "tool --password='[redacted]'"],
    [`tool --password ${pw}`, 'tool --password [redacted]'],
    [`tool --password -${pw}`, `tool --password -${pw}`],
    [`tool --password --token=${token}`, 'tool --password --token=[redacted]'],
    [`tool --password "${pw}"`, 'tool --password "[redacted]"'],
    [`tool --password "-${pw}"`, 'tool --password "[redacted]"'],
    [`tool --password "--token=${token}"`, 'tool --password "[redacted]"'],
    [`tool --password '${pw}'`, "tool --password '[redacted]'"],
    [`tool --password '-${pw}'`, "tool --password '[redacted]'"],
    [`tool --password '--token=${token}'`, "tool --password '[redacted]'"],
    ['gcc --opt=-O2', 'gcc --opt=-O2'],
    [`tool --extra=--args=--password=${pw}`, 'tool --extra=--args=--password=[redacted]'],
    [`tool --extra="--args=--password=${pw}"`, 'tool --extra="--args=--password=[redacted]"'],
    [`tool --extra='--args=--password=${pw}'`, "tool --extra='--args=--password=[redacted]'"],
    [`tool --password=--token="${token}"`, 'tool --password=[redacted]"[redacted]"'],
    [`tool --extra=--password=-${pw}`, 'tool --extra=--password=[redacted]'],
  ];
  for (const [input, expected] of options) {
    ok.check('option redaction: ' + input, () => assert.equal(run(input).out, expected));
  }

  // Each entry: what it is, the text, the one rule that must fire, and text that must survive.
  const formats = [
    ['quoted API key header', `curl -H "X-Api-Key: ${key}" https://example.com/v1`, 'field', ['https://example.com/v1']],
    ['API key header line', `x-api-key: ${key}\nAccept: application/json`, 'assignment', ['Accept: application/json']],
    ['curl -v request header', `> Authorization: Bearer ${key}\n> Accept: */*`, 'header', ['> Accept: */*']],
    ['proxy header', `Proxy-Authorization: Basic ${key}`, 'header', []],
    ['variable before a command', `PGPASSWORD=${pass} psql -h db.example.com`, 'assignment', ['psql -h db.example.com']],
    ['variable before a quoted command', `permission check failed for command "API_KEY=${key} node -e 1": denied`, 'assignment',
      ['for command "API_KEY=', ' node -e 1": denied']],
    ['docker -e', `docker run -e SERVICE_TOKEN=${key} -e MODE=test image:1`, 'assignment', ['-e MODE=test image:1']],
    ['log field', `level=info token=${key} user=demo`, 'assignment', ['level=info ', ' user=demo']],
    ['URL query', `GET https://api.example.com/v1?user=demo&api_key=${key}&page=2`, 'parameter', ['?user=demo&', '&page=2']],
    ['URL query in a Markdown link', `[docs](https://example.com/v1?token=${key})`, 'parameter', ['[docs](', ')']],
    ['form body', `client_secret=${key}&grant_type=client_credentials`, 'parameter', ['&grant_type=client_credentials']],
    ['connection string', `Server=db;Database=app;User Id=demo;Password=${pass};Encrypt=true`, 'parameter',
      ['User Id=demo;', ';Encrypt=true']],
    ['option with equals', `mysql --password=${pass} --host db`, 'option', ['--host db']],
    ['option with a space', `tool --api-key ${key} run`, 'option', [' run']],
    ['curl -u with a short password', `curl -u demo:${'hunter' + '2'} https://example.com`, 'basic_auth',
      ['curl -u demo:', 'https://example.com']],
    ['JSON that was escaped into a log line', `body: "{\\"password\\":\\"${pass}\\",\\"user\\":\\"demo\\"}"`, 'field',
      ['\\"user\\":\\"demo\\"']],
    ['passphrase field', `passphrase: "${key}"`, 'field', []],
    ['pwd variable', `DB_PWD=${key}`, 'assignment', []],
    ['value of a secret environment variable', `the value ${env.DEMO_SERVICE_TOKEN} was printed`, 'environment',
      ['the value ', ' was printed']],
    ['key cut off before its END line', `-----BEGIN OPENSSH ${word} KEY-----\n${(mixed(20) + '\n').repeat(3)}Then the output stopped.`,
      'private_key', ['Then the output stopped.']],
    ['PGP block', `-----BEGIN PGP ${word} KEY BLOCK-----\n\n${mixed(20)}\n-----END PGP ${word} KEY BLOCK-----\nafter`,
      'private_key', ['after']],
    ...[['glpat-', 7], ['npm_', 12], ['hf_', 11], ['ya29.', 8], ['sk_' + 'live_', 8], ['tskey-auth-kAb3CNTRL-', 8]]
      .map(([prefix, n]) => ['service prefix ' + prefix, `use ${prefix}${mixed(n)} here`, 'service_token', ['use ', ' here']]),
    ['SendGrid shape', `use SG.${mixed(6)}.${mixed(8)} here`, 'service_token', ['use ', ' here']],
    ['GitHub user token', `use ${'ghu' + '_'}${mixed(12)} here`, 'github_token', ['use ', ' here']],
  ];
  for (const [name, text, label, kept] of formats) {
    const { out, counts } = run(text);
    assert.doesNotMatch(out, synthetic, name);
    assert.deepEqual(counts, { [label]: 1 }, name);
    for (const part of kept) assert.ok(out.includes(part), name + ' keeps ' + part);
  }
  ok('redaction covers headers, command lines, URLs, connection strings, escaped JSON, cut-off keys and service prefixes');

  // Formats the match history already covered. They are only checked for repeat runs below.
  const classic = [
    'Bearer ' + 'Ab3/'.repeat(5) + '==. Keep this sentence.',
    'postgres://demo:Zx9-pass@localhost/db',
    'Authorization: Custom Ab3-header\nCookie: sid=Ab3-cookie; other=Ab3-second',
    'DEMO_TOKEN: ' + mixed(8) + ' # keep this comment',
    `curl -H "Authorization: Basic ${mixed(4)}" -H 'authorization: token Ab3-example' https://example.com`,
  ];
  for (const text of classic) assert.doesNotMatch(run(text).out, synthetic);

  const ordinary = [
    'MY_TOKEN: ordinary prose\nMAX_TOKEN=32000\nAPI_KEY=process.env.API_KEY\nPRIVATE_KEY = getPrivateKey()',
    'const config = { password: productionPassword2024, tokenPath: "/tmp/production2024/token.json" };',
    '{"tokenizer":"o200k_harmony","max_tokens":4096,"token_type":"bearer","input_tokens":1200}',
    'tokenizer: "o200k_harmony"',
    '.sk-folding-cube-wrapper-large { color: red }',
    'fetch(url, { headers: { Authorization: `Bearer ${token}`, Accept: "application/json" } });',
    'headers: {\n  Authorization: "Bearer " + token,\n  Cookie: cookieHeader,\n  Authorization: `Bearer ${session.token}`\n}',
    'curl -H "Authorization: Bearer $OPENAI_API_KEY" https://api.example.com/v1/models',
    'Authorization: Bearer <token>',
    'Authorization: required for every request\nCookie: a small piece of data',
    '"Authorization": f"Bearer {token}",',
    'docker run -u 1000:1000 image && curl -u "$USER:$PASS" https://example.com && curl --user-agent demo/1.0 https://example.com',
    'curl https://example.com/health && docker run -u 1000:1000 image',
    'docker login --password-stdin registry.example.com',
    'tool --token-file /run/secrets/token --max-tokens 4096 --password "$PASSWORD"',
    'https://example.com/search?token_count=42&page_size=10&sort=name',
    'GOOGLE_APPLICATION_CREDENTIALS=/home/demo/keys/service.json node app.js',
    'open /tmp/demo/token-file.json and read 32000 bytes',
    'session 0b9d8c7e-1f2a-4b3c-8d4e-5f6a7b8c9d0e at 2026-12-04T10:00:00.000Z, commit ' + 'c0ffee12'.repeat(5),
    'sha256: ' + 'ab12'.repeat(16),
    '{"type":"tool_result","tool_use_id":"toolu_01' + mixed(7) + '","is_error":false}',
    'data:image/png;base64,' + Buffer.alloc(3000, 7).toString('base64'),
    // Encrypted or encoded data in the URL-safe alphabet can hold any short prefix by chance.
    'gAAAAAB' + 'x9-sk-' + mixed(20) + '-hf_' + mixed(12) + '-ghp_' + mixed(12) + '-AKIA' + 'AB12'.repeat(4) + '-xoxb-' + mixed(6),
    `-----BEGIN ${word} KEY----- is the first line of a PEM file.`,
    'for (const token of tokens) total += token.length;',
    'connect(host=db, password=db_password_2024, timeout=30)\nlogin(user, token=oauth2_access_token)',
    'PATH=/usr/local/bin:/usr/bin node script.js',
    'git clone https://github.com/example/repo.git && ssh git@github.com:example/repo.git',
    'Use https://docs.example.com/foo and leave https://user@example.com alone.',
    'A sentence that already says [redacted] stays as it is.',
    '{ "tool_calls": [ { "name": "synthetic" } ],\n  "usage": {"input_tokens": 1200, "ratio": 0.10, "big": 12345678901234567890} }',
  ];
  for (const text of ordinary) {
    const { out, counts } = run(text);
    assert.equal(out, text);
    assert.deepEqual(counts, {});
  }
  ok('redaction leaves ordinary code, prose, placeholders, paths, hashes and formatted JSON byte for byte');

  const nested = JSON.stringify({ command: 'deploy', api_key: key, retries: 3, note: 'line one\n"quoted"' });
  const event = '{ "type" : "function_call",\n  "big": 12345678901234567890, "ratio": 0.10,\n  "client\\u0054oken": "' + key +
    '",\n  "arguments": ' + JSON.stringify(nested) + ', "headers": {"Authorization": "Bearer ' + key +
    '", "Accept": "*/*"}, "text": "caf\\u00e9 \\ud83d\\ude00 \\\\ \\"" }';
  const structured = run(event);
  const parsed = JSON.parse(structured.out);
  assert.equal(parsed.clientToken, MARK);
  assert.deepEqual(JSON.parse(parsed.arguments), { command: 'deploy', api_key: MARK, retries: 3, note: 'line one\n"quoted"' });
  assert.deepEqual(parsed.headers, { Authorization: MARK, Accept: '*/*' });
  assert.equal(parsed.text, 'café 😀 \\ "');
  // Everything that needed no change keeps its bytes: spacing, the long number, the escaped key and the escapes.
  assert.ok(structured.out.startsWith('{ "type" : "function_call",\n  "big": 12345678901234567890, "ratio": 0.10,\n  "client\\u0054oken": "[redacted]"'));
  assert.ok(structured.out.endsWith('"text": "caf\\u00e9 \\ud83d\\ude00 \\\\ \\"" }'));
  assert.deepEqual(structured.counts, { field: 2, header: 1 });
  // Text that is not JSON after all falls back to the text rules.
  assert.equal(run('invalid JSON token=' + key).out, 'invalid JSON token=[redacted]');

  const redact = redactor({ env });
  const dotenv = Buffer.from('SERVICE_API_KEY=' + key + '\nMODE=test\n');
  assert.equal(redactBytes(redact, dotenv).toString(), 'SERVICE_API_KEY=[redacted]\nMODE=test\n');
  for (const binary of [Buffer.concat([Buffer.from([0]), dotenv]), Buffer.concat([Buffer.from([0xff, 0xfe]), dotenv])]) {
    assert.equal(redactBytes(redact, binary), binary);
  }
  ok('redaction rewrites JSON one string at a time, including JSON nested in a string, and skips binary data');

  for (const text of [...formats.map(entry => entry[1]), ...classic, ...ordinary, event]) {
    const once = run(text).out;
    const again = run(once);
    assert.equal(again.out, once);
    assert.deepEqual(again.counts, {});
  }
  ok('a second redaction pass changes nothing and counts nothing');

  // One line of 24 MiB, like a base64 image in a session file. Before the rules were bounded, the
  // JSON and quoted-value cases overflowed the regex stack and the hyphenated case took minutes.
  const cpuMs = start => {
    const { user, system } = process.cpuUsage(start);
    return (user + system) / 1000;
  };
  const started = process.cpuUsage();
  // The same noise on every run, so a failure can be reproduced.
  const noise = size => {
    const bytes = Buffer.alloc(size);
    for (let at = 0, x = 0x9e3779b9; at < size; at += 4) {
      x ^= x << 13; x ^= x >>> 17; x ^= x << 5;
      bytes.writeInt32LE(x | 0, at);
    }
    return bytes;
  };
  const base64 = noise(18 * 1024 * 1024).toString('base64');
  const image = JSON.stringify({ type: 'image', data: base64, api_key: key });
  const cleanImage = run(image).out;
  assert.equal(cleanImage.length, image.length - key.length + MARK.length);
  assert.ok(cleanImage.endsWith('"api_key":"[redacted]"}'));
  const code = 'const a = { name: "value", list: [1, 2, 3], run() { return this.name + \'x\'; } };\n'.repeat(100000);
  const escaped = JSON.stringify({ text: code, token: key });
  assert.equal(run(escaped).out, escaped.replace(key, MARK));
  const quoted = run('data: "' + base64 + '"\npassword: "' + pass + '"').out;
  assert.ok(quoted.endsWith('"\npassword: "[redacted]"'));
  const unclosed = run('x "Authorization: ' + base64 + '\nCookie: sid=' + key).out;
  assert.ok(unclosed.endsWith('\nCookie: [redacted]'));
  const hyphenated = noise(1536 * 1024).toString('base64url');
  assert.equal(run(hyphenated + ' token=' + key).out, hyphenated + ' token=[redacted]');
  const cutOff = run((`-----BEGIN RSA ${word} KEY-----\n` + mixed(20) + '\n').repeat(2000) + base64.slice(0, 4 * 1024 * 1024));
  assert.equal(cutOff.counts.private_key, 2000);
  assert.ok(cpuMs(started) < 120000, 'large inputs must stay linear');
  ok('redaction stays linear and does not overflow on 24 MiB lines, long escapes and repeated cut-off keys');

  // Review of 4 Dec 2026. Every changed rule has text it must redact and text it must leave byte for byte.
  // `gone` also checks that a second pass finds nothing.
  const gone = (text, expected, redact = run) => {
    const { out } = redact(text);
    if (expected === undefined) assert.doesNotMatch(out, synthetic, text.slice(0, 90));
    else assert.equal(out, expected);
    assert.deepEqual(redact(out), { out, counts: {} }, 'second pass: ' + text.slice(0, 90));
  };
  const kept = (text, redact = run) => assert.deepEqual(redact(text), { out: text, counts: {} }, text.slice(0, 90));
  const lines = (mixed(20) + '\n').repeat(3);

  ok.check('review 3: generated passwords with # * ? & and AWS_SECRET_KEY are redacted, code and addresses are kept', () => {
    gone(`DB_PASSWORD="Ab3#mP2*${pass}"`, 'DB_PASSWORD="[redacted]"');
    gone(`{"password": "Ab3*Synth3tic", "user": "demo"}`, '{"password": "[redacted]", "user": "demo"}');
    gone('Server=db;Password=Ab3#Synth3tic;Encrypt=true', 'Server=db;Password=[redacted];Encrypt=true');
    gone('mysql --password=Ab3#mP2vSynth3tic --host db', 'mysql --password=[redacted] --host db');
    gone('password: Ab3:mP2&Synth3tic', 'password: [redacted]');
    gone('AWS_SECRET_KEY=' + 'Ab3/'.repeat(10), 'AWS_SECRET_KEY=[redacted]');
    for (const text of [
      'token_expires_at: "2026-12-04T10:00:00Z"', 'secret_store: "vault01:8200"', 'passwordSelector: "#newPassword2"',
      'tokenColor: "#1A2b3C4d"', 'secretName: "AzureAd:ClientSecret"', 'max_tokens=maxTokens*2', 'token_glob: "prod*2024"',
      '  token = session?.accessTokenV2', '  token = this.#cachedTokenV2',
      'secret_arn: "arn:aws:secretsmanager:us-east-1:123456789012:secret:MyDbSecret-a1B2c3"',
      'AWS_SECRET_KEY=/home/demo/project/config/aws/secret.key1',
    ]) kept(text);
  });

  ok.check('review 4: URLs with an empty user name and curl -u with quotes or no user name are redacted', () => {
    gone('redis://:Ab3Synth3ticPass@redis.example.com:6379/0', 'redis://[redacted]@redis.example.com:6379/0');
    gone('curl -u :Ab3Synth3ticKey https://api.example.com', 'curl -u :[redacted] https://api.example.com');
    gone('curl -u "demo:my Synth3tic pass" https://example.com', 'curl -u "demo:[redacted]" https://example.com');
    gone(`(curl -u demo:${'hunter' + '2'})`, '(curl -u demo:[redacted])');
    for (const text of [
      'REDIS_URL=redis://:${REDIS_PASSWORD}@redis:6379/0', 'curl -u :$TOKEN https://api.example.com',
      'curl -u "demo:$PASS" https://example.com', 'listen on tcp://:8080 and mail admin@example.com',
    ]) kept(text);
  });

  ok.check('review 5: header names in TypeScript, JavaScript and Python code, and URLs before a later @, are kept', () => {
    kept('interface Headers {\n  Authorization: string;\n  Cookie: string | undefined;\n}\nconst headers = {\n' +
      '  Authorization: getAuthHeader(req),\n  Cookie: req.headers[\'cookie\'],\n  Authorization: authHeader\n};\n' +
      'const other = {\n  Cookie: cookie2,\n  Authorization: token ? `Bearer ${token}` : undefined,\n};');
    kept('async def read(\n    authorization: str | None = Header(default=None),\n    cookie: Optional[str] = None,\n):');
    kept('Authorization: see RFC 7235');
    kept('Authorization: "Bearer " + token, ' + 'x'.repeat(5000));
    kept('http://localhost:3000,admin@example.com');
    kept('(http://127.0.0.1:8080)user@host');
    gone('postgres://u:Zx9p@db1:5432,db2:5432,ops@example.com', 'postgres://[redacted]@db1:5432,db2:5432,ops@example.com');
    gone('postgres://demo:Zx9-pa,ss@db.example.com/app', 'postgres://[redacted]@db.example.com/app');
    gone('postgres://demo:Zx9@pass@db.example.com/app', 'postgres://[redacted]@db.example.com/app');
    gone('Authorization: ' + key, 'Authorization: [redacted]');
    gone('  Authorization: Ab3.Ab3Ab3.Ab3x', '  Authorization: [redacted]');
    gone(`Cookie: sid=${key}; theme=dark`, 'Cookie: [redacted]');
    gone(`Cookie: theme; sid=${key}`, 'Cookie: [redacted]');
  });

  ok.check('review 6: a header that already holds [redacted] or starts with a quote is still redacted in full', () => {
    gone(`Cookie: old=[redacted]; session=${key}`, 'Cookie: [redacted]');
    gone('Authorization: [redacted] Basic ' + 'QWIz'.repeat(4), 'Authorization: [redacted]');
    gone(`{"Cookie":"old=[redacted]; session=${key}"}`, '{"Cookie":"[redacted]"}');
    gone(`Set-Cookie: "sid"=${key}; Path=/`, 'Set-Cookie: [redacted]');
    gone('Authorization: \'Custom\' Ab3-header', 'Authorization: [redacted]');
    for (const text of ['Authorization: Bearer [redacted]', 'curl -H "Authorization: Basic [redacted]" https://example.com',
      '  Authorization: "Bearer " + token,']) kept(text);
  });

  ok.check('review 7: a long run of backslashes takes linear time, and deeper escaped JSON is still redacted', () => {
    const begun = process.cpuUsage();
    kept('\\'.repeat(60000) + ' end');
    assert.ok(cpuMs(begun) < 3000, `60000 backslashes took ${cpuMs(begun)} ms`);
    const q = '\\'.repeat(3) + '"';
    gone(`body: {${q}password${q}:${q}${pass}${q},${q}user${q}:${q}demo-user-01${q}}`,
      `body: {${q}password${q}:${q}[redacted]${q},${q}user${q}:${q}demo-user-01${q}}`);
    kept(`body: {${q}user${q}:${q}demo-user-01${q}}`);
  });

  ok.check('review 8: a record keeps its own ID while the rest of it is redacted', () => {
    const id = 'sk-' + mixed(9);
    const record = `{ "id": "${id}", "task": "clone https://demo:${pass}@git.example.com/r.git", "turns": [{"id": "sk-${key}"}] }`;
    const redact = redactor({ env });
    assert.equal(redact(record, { id }),
      `{ "id": "${id}", "task": "clone https://[redacted]@git.example.com/r.git", "turns": [{"id": "[redacted]"}] }`);
    assert.equal(JSON.parse(redact(record)).id, MARK);
  });

  ok.check('review 9: JSON keys, lists under a credential name and cut-off keys with header lines are redacted', () => {
    const map = JSON.stringify({ [`https://demo:${pass}@host.example.com/api`]: 200, ['sk-' + key]: 'active',
      ['sk-' + mixed(9)]: 'revoked', '[redacted]': 'earlier run', plain_key_name: 1 });
    const cleaned = run(map);
    assert.deepEqual(JSON.parse(cleaned.out), { 'https://[redacted]@host.example.com/api': 200, '[redacted] 2': 'active',
      '[redacted] 3': 'revoked', '[redacted]': 'earlier run', plain_key_name: 1 });
    assert.deepEqual(cleaned.counts, { url_credentials: 1, api_key: 2 });
    gone(map, cleaned.out);
    gone(`{"Authorization": ["Basic ${'QWIz'.repeat(4)}"], "Cookie": ["sid=${key}"], "passwords": ["${pass}", "plain"], ` +
      '"nested": {"list": ["Bearer", "ordinary text here"]}, "after": "ordinary"}',
      '{"Authorization": ["[redacted]"], "Cookie": ["[redacted]"], "passwords": ["[redacted]", "plain"], ' +
      '"nested": {"list": ["Bearer", "ordinary text here"]}, "after": "ordinary"}');
    kept('{"stop_tokens": ["</s>", "<|endoftext|>"], "token_ids": [101, 2023, 102], "Accept": ["application/json"], "long_key_name": [["x"]]}');
    gone(`-----BEGIN RSA ${word} KEY-----\nProc-Type: 4,ENCRYPTED\nDEK-Info: AES-256-CBC,${'0123456789ABCDEF'.repeat(2)}\n\n${lines}then the output stopped`,
      '[redacted]\nthen the output stopped');
    gone(`-----BEGIN PGP ${word} KEY BLOCK-----\nVersion: GnuPG v2\n\n${lines}then the output stopped`, '[redacted]\nthen the output stopped');
    // A key file as a session shows it: numbered lines, or one line with escaped line breaks.
    gone(`     1→-----BEGIN OPENSSH ${word} KEY-----\n     2→${mixed(20)}\n     3→${mixed(20)}\n     4→-----END OPENSSH ${word} KEY-----\n     5→after`,
      '     1→[redacted]\n     5→after');
    gone(`"key": "-----BEGIN ${word} KEY-----\\n${mixed(20)}\\n${mixed(20)}\\nAb3=\\n-----END ${word} KEY-----\\n"`, '"key": "[redacted]\\n"');
  });

  ok.check('review 10: prose that names the BEGIN and END lines of a key keeps the text between them', () => {
    kept(`-----BEGIN ${word} KEY----- opens a PEM file.\n${'An ordinary paragraph. '.repeat(40)}\nThe last line is -----END ${word} KEY-----.`);
    kept(`-----BEGIN ${word} KEY-----\n...\n-----END ${word} KEY-----`);
    gone(`-----BEGIN ${word} KEY-----\n${lines}-----END ${word} KEY-----\nafter`, '[redacted]\nafter');
  });

  ok.check('review 11: an ordinary word or a path in a secret-named variable is not replaced everywhere', () => {
    const aws = '/' + 'Ab3/'.repeat(9) + 'Ab3';
    const shell = { AUTH_TOKEN_MODE: 'standard', SOME_TOKEN: 'assistant', GOOGLE_APPLICATION_CREDENTIALS: '/Users/demo/keys/adc.json',
      DEMO_SERVICE_TOKEN: env.DEMO_SERVICE_TOKEN, AWS_SECRET_ACCESS_KEY: aws };
    const withShell = text => {
      const counts = {};
      return { out: redactor({ env: shell, counts })(text), counts };
    };
    const record = '{"role":"assistant","status":"standard","path":"/Users/demo/keys/adc.json","note":"ordinary"}';
    kept(record, withShell);
    gone(`{"role":"assistant","note":"saw ${env.DEMO_SERVICE_TOKEN} and ${aws} in the log"}`,
      '{"role":"assistant","note":"saw [redacted] and [redacted] in the log"}', withShell);
  });

  ok.check('review 12: only lowercase sk- starts a key', () => {
    kept('SK-2026-12-04-release-notes and Sk-DefaultButtonComponentLarge');
    gone(`use sk-${key} here`, 'use [redacted] here');
  });

  ok.check('explicit password names redact short and word-only values', () => {
    for (const [input, expected] of [
      ['DB_PASSWORD=Summer2024', 'DB_PASSWORD=[redacted]'],
      ['password: "secret"\ntoken = "value"\nPASSWORD=changeme',
        'password: "[redacted]"\ntoken = "value"\nPASSWORD=[redacted]'],
      ['PGPASSWORD=letmein123 psql -h db', 'PGPASSWORD=[redacted] psql -h db'],
      ['{"password": "hunter22"}', '{"password": "[redacted]"}'],
      ['password: correcthorsebatterystaple', 'password: [redacted]'],
      ['tool --password hunter22', 'tool --password [redacted]'],
    ]) gone(input, expected);
    for (const input of ['password: ${DB_PASSWORD}', 'password: <password>', 'password: config.db.password',
      'password: /run/secrets/database', 'password: ../private/password']) kept(input);
  });

  ok.check('common mail and API credential names are redacted', () => {
    gone("auth: { user: 'me@example.com', pass: 'Tr0ub4dor&3x', pw: 'hunter22' }",
      "auth: { user: 'me@example.com', pass: '[redacted]', pw: '[redacted]' }");
    gone('curl -H "X-Auth: 9f8e7d6c5b4a3210ffee" -H "Ocp-Apim-Subscription-Key: ' + '0123456789abcdef'.repeat(2) + '"',
      'curl -H "X-Auth: [redacted]" -H "Ocp-Apim-Subscription-Key: [redacted]"');
  });

  ok.check('short password options redact attached and separate values', () => {
    gone('mysql -u root -pS3cretPass; sshpass -p S3cretPass1 ssh host',
      'mysql -u root -p[redacted]; sshpass -p [redacted] ssh host');
    gone("mysqldump -p'a b c' db; mariadb -p\"hunter22\" db",
      "mysqldump -p'[redacted]' db; mariadb -p\"[redacted]\" db");
    kept('mysql -p db; sshpass -p "$SSH_PASSWORD" ssh host; grep -pSomething file');
  });

  ok.check('environment metadata stays in prose and JSON keys while secrets are replaced', () => {
    const metadata = {
      OAUTH_TOKEN_URL: 'https://oauth2.googleapis.com/token',
      ACTIONS_ID_TOKEN_REQUEST_URL: 'https://example.com/plans/0b9d8c7e-1f2a-4b3c-8d4e-5f6a7b8c9d0e/' +
        'jobs/1c9d8c7e-1f2a-4b3c-8d4e-5f6a7b8c9d0e/idtoken?api-version=2.0',
      API_KEY_HEADER: 'X-Api-Key', AUTHORIZATION_HEADER: 'Authorization',
      GOOGLE_APPLICATION_CREDENTIALS: 'key.json', PASSWORD_PROMPT: 'Enter password:',
    };
    const plain = Object.values(metadata).join(' and ');
    const source = JSON.stringify({ Authorization: 'see RFC 7235', note: plain + ' and ' + env.DEMO_SERVICE_TOKEN });
    const opaque = 'Pv8'.repeat(6);
    const credentialUrl = 'https://example.com/retrieve?ticket=' + 'Qx7'.repeat(6);
    const credentialPath = 'https://example.com/' + 'Wp6'.repeat(6);
    const redact = redactor({ env: { ...env, ...metadata, LOCAL_PASSWORD: 'shortCase9',
      OTHER_TOKEN_HEADER: opaque, OTHER_TOKEN_URL: credentialUrl, ANOTHER_TOKEN_URL: credentialPath } });
    assert.deepEqual(JSON.parse(redact(source)), { Authorization: 'see RFC 7235', note: plain + ' and [redacted]' });
    assert.equal(redact('Printed shortCase9 in the log'), 'Printed [redacted] in the log');
    assert.equal(redact('Printed ' + opaque + ', ' + credentialUrl + ' and ' + credentialPath),
      'Printed [redacted], [redacted] and [redacted]');
  });

  ok.check('password code references and types survive redaction', () => {
    for (const input of ['connect(user=u, password=password)', 'password: string;',
      'password = password', 'pass: passCount,', 'password: db_password_2024;']) kept(input);
    gone('PASSWORD="password"', 'PASSWORD="[redacted]"');
    gone('DB_PASSWORD=db_password_2024', 'DB_PASSWORD=[redacted]');
    gone('password: ' + 'data_'.repeat(500) + 'data;', 'password: [redacted]');
  });

  ok.check('secret identifiers survive while similarly shaped passwords are removed', () => {
    kept('secretName: prod-tls-cert-01');
    kept('credentialsId: aws-deploy-2023');
    gone('DB_PASSWORD=prod-tls-cert-01', 'DB_PASSWORD=[redacted]');
  });

  ok.check('descriptive environment values stay in prose and literal secrets are matched', () => {
    const metadata = { PASSWORD_PROMPT: 'Password: ', TOKEN_SCOPE: 'repo,read:org',
      SECRET_BACKEND: 'hashicorp-vault', CREDENTIAL_PROVIDER: 'aws-sso-profile',
      AUTH_TOKEN_NAME: 'my-service-token' };
    const redact = redactor({ env: { ...metadata, DB_PASSWORD: 'literal test phrase',
      API_TOKEN: 'word-word-word' } });
    for (const value of Object.values(metadata)) assert.equal(redact('Example: ' + value), 'Example: ' + value);
    assert.equal(redact('Example: literal test phrase, word-word-word'), 'Example: [redacted], [redacted]');
  });

  ok.check('quoted MySQL client names and arguments still redact attached passwords', () => {
    gone('"mysql" -pSynthetic9', '"mysql" -p[redacted]');
    gone('mysql -u "mysql" -pX -pY', 'mysql -u "mysql" -p[redacted] -p[redacted]');
    gone('mysql -p"has | ; & separators" -pZ', 'mysql -p"[redacted]" -p[redacted]');
    gone('mysql -pX\nother -pY', 'mysql -p[redacted]\nother -pY');
    kept('mysql -p db | other -pX; other -pY & other -pZ');
    kept('mysql -p"$DB_PASSWORD" -p"%s" "-p$DB_PASSWORD" "-p%s"');
    gone("mysql -u 'mysql' -pSynthetic9", "mysql -u 'mysql' -p[redacted]");
  });

  ok.check('MySQL attached password inside a double-quoted option', () => {
    gone('mysql "-pquoted-option"', 'mysql "-p[redacted]"');
  });

  for (const [label, input] of [
    ['single-quoted option', "mysql '-pS3cretPass'"],
    ['uppercase client with executable extension', 'MYSQL.EXE -pS3cretPass'],
    ['trailing apostrophe', "users' mysql -pS3cretPass … 'x'"],
    ['mid-word apostrophe', "I can't connect: mysql -u root -pS3cretPass"],
    ['prose contraction', "Don't run mysql -pS3cretPass"],
    ['double-quoted command', 'sh -c "mysql -uroot -pS3cretPass db"'],
    ['single-quoted command', "ssh host 'mysql -pS3cretPass'"],
    ['path-qualified client', '/usr/bin/mysql -pS3cretPass'],
  ]) {
    ok.check('MySQL attached password after ' + label, () => {
      gone(input, input.replace('S3cretPass', MARK));
    });
  }

  for (const [label, prefix, repeated, suffix = ''] of [
    ['repeated double-quoted client', '', '"mysql" '],
    ['repeated single-quoted client', '', "'mysql' "],
    ['alternating bare and quoted clients', '', 'mysql "mysql" '],
    ['one unclosed double quote', '"mysql ', 'x'],
    ['nested quoted commands', `'"mysql `, 'mysql ', `"'`],
  ]) {
    ok.check('24 MiB single-line MySQL timing with ' + label, () => {
      const { spawnSync } = require('node:child_process');
      const result = spawnSync(process.execPath, ['-e', `
        const assert = require('node:assert/strict');
        const { redactor } = require('./lib/hub/redact');
        const [prefix, repeated, suffix] = process.argv.slice(1);
        const remaining = 24 * 1024 * 1024 - prefix.length - suffix.length;
        const input = prefix + repeated.repeat(Math.ceil(remaining / repeated.length)).slice(0, remaining) + suffix;
        const redact = redactor({ env: {} });
        let quoteTableBytes = 0;
        global.Int32Array = class extends Int32Array {
          constructor(length) {
            super(length);
            quoteTableBytes += this.byteLength;
          }
        };
        const begun = process.cpuUsage();
        const output = redact(input);
        const { user, system } = process.cpuUsage(begun);
        const elapsed = (user + system) / 1000;
        console.log(elapsed.toFixed(0) + ' ms of CPU time');
        assert.ok(output === input, 'the input should be preserved');
        // CPU time catches quadratic scans without charging time spent off the CPU.
        assert.ok(elapsed < 15000, 'redaction used ' + elapsed.toFixed(0) + ' ms of CPU time');
        assert.ok(quoteTableBytes <= input.length * Int32Array.BYTES_PER_ELEMENT,
          'quote tables allocated ' + quoteTableBytes + ' bytes');
      `, prefix, repeated, suffix], { cwd: require('node:path').join(__dirname, '..'), timeout: 180000, encoding: 'utf8' });
      assert.ifError(result.error);
      assert.equal(result.status, 0, result.stderr);
      console.log('    ' + label + ' took ' + result.stdout.trim());
    });
  }

  ok.check('UTF-16 attachments are redacted with their byte order and BOM intact', () => {
    const redact = redactor({ env: {} });
    const dirty = Buffer.from('\uFEFFDB_PASSWORD=Summer2024\r\nMODE=café\r\n', 'utf16le');
    const clean = Buffer.from('\uFEFFDB_PASSWORD=[redacted]\r\nMODE=café\r\n', 'utf16le');
    for (const [source, expected] of [[dirty, clean], [Buffer.from(dirty).swap16(), Buffer.from(clean).swap16()]]) {
      assert.deepEqual(redactBytes(redact, source), expected);
      assert.equal(redactBytes(redact, expected), expected);
    }
  });

  ok.check('PowerShell environment tables redact named passwords in UTF-16 attachments', () => {
    const table = 'Name             Value\r\n----             -----\r\n' +
      'DB_PASSWORD      Summer2024\r\nMODE             normal\r\n';
    const encode = value => Buffer.from('\uFEFF' + value, 'utf16le');
    assert.deepEqual(redactBytes(redactor({ env: {} }), encode(table)), encode(table.replace('Summer2024', MARK)));
  });

  // Second review of 4 Dec 2026: five findings, then the same two problems in the other patterns.
  const basic = 'Basic ' + 'QWIz'.repeat(4);
  const within = (limit, text) => {
    const begun = process.cpuUsage();
    kept(text);
    assert.ok(cpuMs(begun) < limit, `${text.slice(0, 20)} took ${cpuMs(begun)} ms`);
  };

  ok.check('shared credential rules preserve paths, URLs, commits, images, prose, certificates and code', () => {
    for (const text of [
      'API_KEY=/Users/demo/Keys2026/private.txt', 'API_KEY=config/keys/v123456', 'API_KEY=config/Keys2026',
      'API_KEY=https://example.org/Keys2026', 'git show ' + 'abcdef12'.repeat(5),
      'data:image/png;base64,' + 'Ab3/'.repeat(1000),
      begin + ' introduces a private key.', 'The bearer of this letter is welcome.',
      '$env:API_KEY = $config.Keys2026', 'tool --password --verbose',
      '-----BEGIN CERTIFICATE-----\n' + mixed(20) + '\n-----END CERTIFICATE-----',
    ]) kept(text);
  });

  ok.check('shared credential rules bound hostile single lines', () => {
    within(5000, 'API_KEY=' + 'abc/'.repeat(125_000));
    within(5000, 'API_KEY=' + 'a.'.repeat(200_000) + 'a/x.abc12');
    within(5000, example.replaceAll('\n', '\\n') + ' '.repeat(500_000) + 'prose');
    within(5000, pgp + '\\nAAAA\\n=' + 'A'.repeat(500_000));
    within(5000, 'API_KEY=Ab3/' + 'a'.repeat(500_000) + '.txt');
    within(5000, JSON.stringify({ bearer: 'g'.repeat(500_000) }));
    within(5000, '$env:API_KEY' + ' '.repeat(500_000) + '!');
    within(5000, (begin + '\\n' + 'A'.repeat(64)).repeat(5000));
    within(5000, ('--password' + ' '.repeat(100) + '--verbose ').repeat(5000));
  });

  ok.check('second review 1: megabytes of dotted names or key label words do not overflow, and both rules still work', () => {
    const dotted = 'a.'.repeat(2_000_000) + '!';
    within(20000, 'token=' + dotted);
    within(20000, JSON.stringify({ token: dotted }));
    within(20000, '-----BEGIN ' + 'A '.repeat(4_000_000) + word + ' KEY');
    // Dotted text too long to be a member expression is data.
    gone('SESSION_TOKEN=' + 'Ab3x.'.repeat(500) + 'Ab3x', 'SESSION_TOKEN=[redacted]');
    gone(`-----BEGIN ENCRYPTED ${word} KEY-----\n${lines}after`, '[redacted]\nafter');
    kept('  token = config.services.auth.providers.primary.credentials.accessTokenV2');
    kept(`-----BEGIN ENCRYPTED ${word} KEY----- starts an encrypted key file.`);
  });

  ok.check('second review 2: escaped quotes in front of names take linear time, and a header in escaped quotes is redacted', () => {
    within(5000, '\\"a: '.repeat(200_000));
    // Third review: a long run of spaces after the colon with no closing quote was retried from every space.
    within(5000, '"a:' + ' '.repeat(2_000_000));
    within(5000, '\\"Cookie:' + ' '.repeat(2_000_000));
    within(5000, '"a:' + ' '.repeat(2_000_000) + 'x'.repeat(16_385) + '"');
    gone(`ssh host "curl -H \\"Authorization: ${basic}\\" -H \\"Cookie: sid=${key}\\" https://example.com/v1"`,
      'ssh host "curl -H \\"Authorization: [redacted]\\" -H \\"Cookie: [redacted]\\" https://example.com/v1"');
    gone(`x \\\\"Authorization: ${basic}" y`, 'x \\\\"Authorization: [redacted]" y');
    gone(`curl -H "X-Api-Key: ${key}" https://example.com/v1`, 'curl -H "X-Api-Key: [redacted]" https://example.com/v1');
    kept('ssh host "curl -H \\"Authorization: Bearer $TOKEN\\" -H \\"Accept: */*\\" https://example.com/v1"');
    kept('say \\"note: plain words\\" and \\"a: b\\"');
  });

  ok.check('second review 3: a header value with a comma after its first word is redacted, code that ends the line is kept', () => {
    gone(`Cookie: theme, sid=${key}`, 'Cookie: [redacted]');
    gone('Authorization: Custom, ' + key, 'Authorization: [redacted]');
    gone(`{"Authorization": "Custom, ${key}"}`, '{"Authorization": "[redacted]"}');
    gone(`curl -H "Cookie: theme, sid=${key}" https://example.com`, 'curl -H "Cookie: [redacted]" https://example.com');
    kept('const headers = {\n  Cookie: cookie2,\n  Authorization: getAuthHeader(req), // set by the proxy\n' +
      '  Cookie: jar, # read from disk\n  Authorization: authHeader,\n};');
  });

  ok.check('second review 4: generic types and Annotated parameters named like headers are kept', () => {
    kept('interface Headers {\n  Authorization: Promise<string>;\n  Cookie: Array<string>;\n}');
    kept('async def read(\n    authorization: Annotated[str | None, Header()] = None,\n' +
      '    cookie: Annotated[str | None, Cookie()] = None,\n):');
    // Angle brackets without the end of a declaration are not a type.
    gone(`Authorization: Custom<${key}>`, 'Authorization: [redacted]');
    gone(`Cookie: Annotated ${key} = None`, 'Cookie: [redacted]');
  });

  ok.check('second review 5: a header list inside a credential-named list is redacted, and the outer list still applies after it', () => {
    gone(`{"token_events": [{"headers": {"Authorization": ["${basic}"], "Cookie": ["sid=${key}"]}}]}`,
      '{"token_events": [{"headers": {"Authorization": ["[redacted]"], "Cookie": ["[redacted]"]}}]}');
    gone(`{"auth_tokens": [{"passwords": ["${pass}", "plain"]}, "${key}"], "after": ["sid=plain"]}`,
      '{"auth_tokens": [{"passwords": ["[redacted]", "plain"]}, "[redacted]"], "after": ["sid=plain"]}');
    kept('{"token_events": [{"type": "refresh", "list": ["Bearer", "ordinary text here"]}, "refresh", ["sid=plain-value"]], "Accept": ["text/html"]}');
    kept('{"secret_scans": [{"Cookie": ["a small piece of data"], "token_types": ["refresh", "access"]}, "pending"]}');
  });

  ok.check('second review, other patterns: repeated name= and repeated curl take linear time, and both rules still work', () => {
    within(5000, 'a='.repeat(500_000));
    within(5000, 'curl '.repeat(200_000));
    gone(`curl -d "client_secret=${key}&grant_type=client_credentials" https://example.com/token`,
      'curl -d "client_secret=[redacted]&grant_type=client_credentials" https://example.com/token');
    gone(`curl -s https://example.com/a -o a.txt, then curl -u demo:${'hunter' + '2'} https://example.com/b`,
      'curl -s https://example.com/a -o a.txt, then curl -u demo:[redacted] https://example.com/b');
    kept('mode=fast&retries=3 and curl -s https://example.com/a, then curl -u "$USER:$PASS" https://example.com/b');
  });

  ok.check('texts under 8 characters are looked at too', () => {
    gone('--pw=-x', '--pw=[redacted]');
    gone('-pw=-x', '-pw=[redacted]');
    gone('a://:b@', 'a://[redacted]@');
    gone('{"a":"--pw=-x"}', '{"a":"--pw=[redacted]"}');
    gone('{"--pw=-x":1}', '{"--pw=[redacted]":1}');
  });

  ok.check('short ordinary text is not damaged', () => {
    for (const input of ['', 'a', 'Ok.', 'Hi all.', 'Ship it', 'pw: no', 'pw: yes', 'pw=open', 'pwd=/a', 'token=1',
      '--pw x', '--pw -x', '-p x', 'a@b.co', 'a://b@', 'mysql', 'mariadb', 'sk-abc', '"pw"', '{"pw":1}', '--x=-y',
      '?q=1&r=2', 'Cookie:', '12:30', 'C:\\a', '$PW', '<pw>', '{"a":"b"}']) kept(input);
  });
};
