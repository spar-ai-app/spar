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
  // Every short text of this file, for the comparison with commit c36baf38 at the end.
  const seen = [];
  const run = text => {
    const counts = {};
    if (text.length <= 300) seen.push([text, env]);
    return { out: redactor({ env, counts })(text), counts };
  };
  const { redactor: oldRedactor } = require('./fixtures/redact-c36baf3');
  // At the end of a line, commit c36baf38 masks some values with the comma or bracket after them.
  // Those characters stay masked. Everywhere else they stay in the text.
  const withEnd = (start, value, end) => {
    const whole = start + MARK + end.replace(/^[,.;)\]}]+/, '');
    return oldRedactor({ env })(start + value + end) === whole ? whole : start + MARK + end;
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
    [`tool --args="--token=${token}"`, 'tool --args="--token=[redacted]'],
    [`tool --args='${pw}'`, `tool --args='${pw}'`],
    [`tool --args='-${pw}'`, `tool --args='-${pw}'`],
    [`tool --args='--token=${token}'`, "tool --args='--token=[redacted]"],
    [`tool --args ${pw}`, `tool --args ${pw}`],
    [`tool --args -${pw}`, `tool --args -${pw}`],
    [`tool --args --token=${token}`, 'tool --args --token=[redacted]'],
    [`tool --args "${pw}"`, `tool --args "${pw}"`],
    [`tool --args "-${pw}"`, `tool --args "-${pw}"`],
    [`tool --args "--token=${token}"`, 'tool --args "--token=[redacted]'],
    [`tool --args '${pw}'`, `tool --args '${pw}'`],
    [`tool --args '-${pw}'`, `tool --args '-${pw}'`],
    [`tool --args '--token=${token}'`, "tool --args '--token=[redacted]"],
    [`tool --password=${pw}`, 'tool --password=[redacted]'],
    [`tool --password=-${pw}`, 'tool --password=[redacted]'],
    [`tool --password=--token=${token}`, 'tool --password=[redacted]'],
    [`tool --password="${pw}"`, 'tool --password="[redacted]"'],
    [`tool --password="-${pw}"`, 'tool --password="[redacted]"'],
    [`tool --password="--token=${token}"`, 'tool --password=[redacted]'],
    [`tool --password='${pw}'`, "tool --password='[redacted]'"],
    [`tool --password='-${pw}'`, "tool --password='[redacted]'"],
    [`tool --password='--token=${token}'`, 'tool --password=[redacted]'],
    [`tool --password ${pw}`, 'tool --password [redacted]'],
    [`tool --password -${pw}`, `tool --password -${pw}`],
    [`tool --password --token=${token}`, 'tool --password --token=[redacted]'],
    [`tool --password "${pw}"`, 'tool --password "[redacted]"'],
    [`tool --password "-${pw}"`, 'tool --password "[redacted]"'],
    [`tool --password "--token=${token}"`, 'tool --password [redacted]'],
    [`tool --password '${pw}'`, "tool --password '[redacted]'"],
    [`tool --password '-${pw}'`, "tool --password '[redacted]'"],
    [`tool --password '--token=${token}'`, 'tool --password [redacted]'],
    ['gcc --opt=-O2', 'gcc --opt=-O2'],
    [`tool --extra=--args=--password=${pw}`, 'tool --extra=--args=--password=[redacted]'],
    [`tool --extra="--args=--password=${pw}"`, 'tool --extra="--args=--password=[redacted]'],
    [`tool --extra='--args=--password=${pw}'`, "tool --extra='--args=--password=[redacted]"],
    [`tool --password=--token="${token}"`, 'tool --password=[redacted]'],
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
    ['option with equals', `mysql --password=${pass} --host db`, 'option', ['mysql --password=']],
    ['option with a space', `tool --api-key ${key} run`, 'option', [' run']],
    ['curl -u with a short password', `curl -u demo:${'hunter' + '2'} https://example.com`, 'basic_auth',
      ['curl -u demo:', 'https://example.com']],
    ['JSON that was escaped into a log line', `body: "{\\"password\\":\\"${pass}\\",\\"user\\":\\"demo\\"}"`, 'field',
      ['body: "{\\"password\\":']],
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
    gone('mysql --password=Ab3#mP2vSynth3tic --host db', 'mysql --password=[redacted]');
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
    gone('curl -u :$TOKEN https://api.example.com', 'curl -u [redacted]');
    gone('redis://:Ab3Synth3ticPass@redis.example.com:6379/0', 'redis://[redacted]@redis.example.com:6379/0');
    gone('curl -u :Ab3Synth3ticKey https://api.example.com', 'curl -u :[redacted] https://api.example.com');
    gone('curl -u "demo:my Synth3tic pass" https://example.com', 'curl -u "demo:[redacted]" https://example.com');
    gone(`(curl -u demo:${'hunter' + '2'})`, '(curl -u [redacted]');
    for (const text of [
      'REDIS_URL=redis://:${REDIS_PASSWORD}@redis:6379/0',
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
      // Line 8: the backslashes around the value take the rest of the line.
      `body: {${q}password${q}:[redacted]`);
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
      'mysql -u root -p[redacted]');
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
      'password = password', 'pass: passCount,']) kept(input);
    gone('password: db_password_2024;', 'password: [redacted];');
    gone('PASSWORD="password"', 'PASSWORD="[redacted]"');
    gone('DB_PASSWORD=db_password_2024', 'DB_PASSWORD=[redacted]');
    gone('password: ' + 'data_'.repeat(500) + 'data;', 'password: [redacted]');
  });

  ok.check('a password in braces is masked, also when it can be a variable name', () => {
    gone('db: { password: myPassword123, user: demo }', 'db: { password: [redacted], user: demo }');
    gone('{ user: demo, password: maple42x, enabled: true }', '{ user: demo, password: [redacted], enabled: true }');
    gone('const config = { password: productionPassword2024, tokenPath: "/tmp/production2024/token.json" };',
      'const config = { password: [redacted], tokenPath: "/tmp/production2024/token.json" };');
    for (const value of ['maple42x', 'maple42', 'Maple2024', 'maple_42_river', 'productionPassword2024', 'db_password_2024']) {
      for (const [before, after] of [['{ password: ', ', user: demo }'],
        ['- { name: app, password: ', ', state: present }'],
        ['db: { user: demo, password: ', ', enabled: true }'],
        ['{ user, password: ', ', enabled: true }'],
        ['login({ "user": "Demo User", tries: 3, password: ', ', enabled: true })']]) {
        gone(before + value + after, before + '[redacted]' + after);
      }
      // At the end of a line the comma stays too.
      gone(`{\n  password: ${value},\n  user: demo\n}`, '{\n  password: [redacted],\n  user: demo\n}');
      gone(`{\n  user: username,\n  password: ${value},\n  enabled: true\n}`, '{\n  user: username,\n  password: [redacted],\n  enabled: true\n}');
    }
    for (const value of ['string', 'input.value']) kept(`{ password: ${value}, user: demo }`);
    gone('{ password: input.value2, user: demo }', '{ password: [redacted], user: demo }');
    kept('{\n  password: string,\n  user: demo\n}');
  });

  ok.check('a dotted password with a comma, an ordinary word and a bracket are masked', () => {
    // Commit c36baf38 masks the comma here too, so it stays masked.
    gone('password: maple.river42,', 'password: [redacted]');
    gone('{\n  password: input.value,\n  user: demo\n}', '{\n  password: [redacted]\n  user: demo\n}');
    kept('password: [redacted],');
    for (const word of ['required', 'Optional', 'protected', 'hidden', 'string']) gone('password: ' + word, 'password: [redacted]');
    gone('{"password":"incorrect"}', '{"password":"[redacted]"}');
    for (const value of ['maple(42x', 'maple[42x']) gone(`Use password: ${value} then go`, 'Use password: [redacted] then go');
  });

  ok.check('a password in a sentence stays masked before a comma, a dot or a bracket', () => {
    gone('Use password: maple42x, then go', 'Use password: [redacted], then go');
    gone('Set user: demo, password: maple42x, note: keep', 'Set user: demo, password: [redacted], note: keep');
    gone('Open { and wait, password: maple42x, note: keep', 'Open { and wait, password: [redacted], note: keep');
    for (const end of ['.', ')', ']', '}', ').', '),']) {
      const { out } = run('Use (the password: maple42x' + end + ' then go');
      assert.ok(!out.includes('maple42x'), out);
      assert.ok(out.startsWith('Use (the password: [redacted]') && out.endsWith(' then go'), out);
    }
  });

  ok.check('a value that is not masked keeps all its text, and a masked one keeps its comma', () => {
    for (const input of ['password: ', 'Enter password: ', 'Enter password: , then go',
      'Use password: ${DB_PASS2}, then go']) kept(input);
    gone('Use password: config.db2, then go', 'Use password: [redacted], then go');
    gone('Use password: config.db2,, then go', 'Use password: [redacted],, then go');
    gone('{ password: maple!42xyz, enabled: true }', '{ password: [redacted], enabled: true }');
    gone('{ user: username, password: maple!42xyz, enabled: true }', '{ user: username, password: [redacted], enabled: true }');
  });

  ok.check('a value with a letter and a digit after a password word is always masked, and counted once', () => {
    const once = (text, expected) => {
      assert.deepEqual(run(text), { out: expected, counts: { assignment: 1 } }, text);
      gone(text, expected);
    };
    once('db: { password: maple.river42, user: demo }', 'db: { password: [redacted], user: demo }');
    once('password: maple42x,', 'password: [redacted],');
    once('password: obj.field1', 'password: [redacted]');
    // Without a space between the fields the next name is masked too (DECISIONS 45).
    once('db: {password: maple42x,user: demo}', 'db: {password: [redacted] demo}');
    once('Use password: ' + 'a'.repeat(4096) + '1, then go', 'Use password: [redacted], then go');
    assert.deepEqual(run('{password: maple42x,pwd: river43}'), {
      out: '{password: [redacted] [redacted]}', counts: { assignment: 2 }
    });
    const ends = ['', ',', ' then go', ', then go', '}', ' }', ')', ']', '},', ')],', ', # note'];
    for (const word of ['password', 'passwd', 'passphrase', 'pwd', 'Password']) {
      for (const value of ['a1', 'maple42x', 'maple.river42', 'obj?.field1', 'maple/river42', './maple42', 'getMaple(42)x',
        '$maple.river42', '${MAPLE:-river42}x', '${MAPLE1}x', '{{maple1}}x']) {
        for (const end of ends) once(word + ': ' + value + end, withEnd(word + ': ', value, end));
        once(`{\n  ${word}: ${value},\n  user: demo\n}`, withEnd(`{\n  ${word}: `, value, ',\n  user: demo\n}'));
      }
      // Only an exact variable stays, also in front of a comma or a bracket, unless c36baf38 masks it.
      for (const value of ['${MAPLE_42}', '${MAPLE}', '$MAPLE_42', '$MAPLE', '{{maple42}}', '{{maple}}', '%s']) {
        for (const [start, end] of [...ends.map(end => [word + ': ', end]), [`{\n  ${word}: `, ',\n  user: demo\n}']]) {
          const text = start + value + end;
          if (oldRedactor({ env })(text) === text) kept(text);
          else gone(text, withEnd(start, value, end));
        }
      }
    }
  });

  ok.check('a placeholder and the punctuation after a value stay where commit c36baf38 leaves them', () => {
    const left = text => assert.equal(oldRedactor({ env })(text), text);
    const ends = ['', ',', ';', '.', ')', ']', '}', ').', '};'];
    for (const value of ['${MAPLE_42}', '$MAPLE_42', '<maple>', '<maple-river>', '%MAPLE_42%', '{{maple}}']) {
      for (const end of ends) {
        left(`Use password: ${value}${end} then go`);
        kept(`Use password: ${value}${end} then go`);
      }
    }
    for (const text of [...ends.map(end => `Use password=<maple>${end} then go`), 'Use password=$MAPLE_42, then go',
      'password: <maple>', 'password: %MAP%', '{"password":"<maple>"}', 'login({ user, password: getPassword() })']) {
      left(text);
      kept(text);
    }
    for (const [separator, after] of [[': ', ends], ['=', ['', ',', ';', ')', ');']]]) {
      for (const end of after) {
        const before = 'Use password' + separator;
        const rest = end + ' then go';
        // Commit c36baf38 leaves this punctuation in the text.
        assert.ok(oldRedactor({ env })(before + 'maple42x' + rest).endsWith(rest));
        gone(before + 'maple42x' + rest, before + MARK + rest);
      }
    }
    // Every place that c36baf38 masks stays masked, also where the value is only a placeholder. Its rule
    // for a name and a value alone on a line, and for name=value anywhere, masks each value of six or more
    // characters under a password name that is not exactly ${NAME}, $NAME, <name>, {{name}} or %s. So
    // %NAME% does not count there, and neither does ${NAME} with a comma. In a sentence after "password: "
    // that rule does not apply, and the rule for password words keeps every placeholder.
    for (const value of ['${MAPLE},', '%MAPLE_42%', '%MAPLE_42%,', '%MAPLE%']) {
      for (const [before, after] of [['password: ', ''], ['first\npassword: ', '\nlast'], ['  password: ', ''],
        ['password=', ''], ['Use password=', ' then go']]) {
        assert.equal(oldRedactor({ env })(before + value + after), before + MARK + after);
        gone(before + value + after, before + MARK + after);
      }
      for (const text of [`Use password: ${value} then go`, `password: ${value} then go`]) {
        left(text);
        kept(text);
      }
    }
    for (const text of ['password: ${MAPLE}', 'first\npassword: ${MAPLE}\nlast', 'Use password: ${MAPLE} then go', 'first\npassword: %MAP%\nlast']) {
      left(text);
      kept(text);
    }
    // A value of punctuation only is masked whole, behind both separators.
    for (const separator of [': ', '=']) {
      for (const value of [',,,,', '....', ',.,.', ')),,', '))))']) {
        gone(`Use password${separator}${value} then go`, `Use password${separator}[redacted] then go`);
      }
    }
    // What closes the text around an empty field is not a value.
    for (const text of ['(enter your password:) then go', '{password:}', '{password: }', '{"note":"{password:},"}',
      'password:, user', 'login({ password: }), then go']) kept(text);
    // Commit c36baf38 masks these with the value.
    for (const end of ['.', ']', '}']) gone(`Use password=maple42x${end} then go`, 'Use password=[redacted] then go');
    // A bracket that opens inside the value belongs to the value.
    gone('Use password: maple(42x), then go', 'Use password: [redacted], then go');
    const known = { MAPLE_PASSWORD: 'maple42x' };
    const text = 'API_KEY=maple42xriver, then go';
    seen.push([text, known]);
    assert.equal(oldRedactor({ env: known })(text), 'API_KEY=[redacted]river, then go');
    assert.equal(redactor({ env: known })(text), 'API_KEY=[redacted], then go');
  });

  ok.check('known values are masked first, then the value after a password word is masked whole, each place once', () => {
    const word1 = { assignment: 1 }, known = { environment: 1 }, none = {};
    // A known value (or null), the text, the exact result and the exact count.
    const table = [
      ...['maple42<river73', "maple42'river73", 'maple42,river73', 'maple42,user:river73', 'maple42"river73', 'maple42 river73']
        .flatMap(value => [
          [value, 'DB_PASSWORD=' + value, 'DB_PASSWORD=[redacted]', known],
          [value, 'password: ' + value, 'password: [redacted]', known],
          [value, `Use password: ${value}, then go`, /["']/.test(value) ? 'Use password: [redacted]' : 'Use password: [redacted], then go', known],
          [value, `saw ${value} twice: ${value}`, 'saw [redacted] twice: [redacted]', { environment: 2 }],
          [value, JSON.stringify({ note: 'DB_PASSWORD=' + value }), '{"note":"DB_PASSWORD=[redacted]"}', known],
        ]),
      // A known value inside a longer one: one place, one count, nothing left over.
      ['maple42x', 'password: maple42xriver', 'password: [redacted]', word1],
      ['maple42x', 'password: maple42x,user:demo', 'password: [redacted]', word1],
      ['maple42x', 'API_KEY=maple42xriver', 'API_KEY=[redacted]', word1],
      [null, 'DB_PASSWORD=maple42<river73', 'DB_PASSWORD=[redacted]', word1],
      [null, 'Use password=maple42x, then go', 'Use password=[redacted], then go', word1],
      [null, 'password: maple42<river73', 'password: [redacted]', word1],
      [null, 'password: maple42x,user:demo', 'password: [redacted]', word1],
      [null, 'password: maple42x,pwd:river43', 'password: [redacted]', word1],
      [null, '{password: maple42x,pwd:river43}', '{password: [redacted]}', word1],
      [null, '{ password: maple42x, pwd: river43 }', '{ password: [redacted], pwd: [redacted] }', { assignment: 2 }],
      [null, 'password: maple42x and pwd: river43', 'password: [redacted] and pwd: [redacted]', { assignment: 2 }],
      [null, 'password: "maple 42,user:x" then go', 'password: "[redacted]" then go', { field: 1 }],
      [null, 'password: "ab1" then go', 'password: "[redacted]" then go', word1],
      [null, "password='maple 42<x' then go", "password='[redacted]' then go", word1],
      [null, JSON.stringify({ note: 'password: maple42x,pwd:river43', n: 1 }), '{"note":"password: [redacted]","n":1}', word1],
      [null, 'Use password: Xy7,ab:Q9z then go', 'Use password: [redacted] then go', word1],
      [null, 'Use password: abc,de:f1 then go', 'Use password: [redacted] then go', word1],
      // A masked place does not hide the rest of its line from the other rules.
      ['maple42x9', 'Cookie: sid=maple42x9; session=river73abc', 'Cookie: [redacted]', { header: 1 }],
      ['maple42x9', 'https://maple42x9:river73@example.com/a', 'https://[redacted]@example.com/a', { url_credentials: 1 }],
      [null, 'Cookie: pwd=a1; session=river73abc', 'Cookie: [redacted]', { header: 1 }],
      [null, 'Use db-password: maple42x then go', 'Use db-password: [redacted] then go', word1],
      [null, 'Use password = 12!45 then go', 'Use password = [redacted] then go', word1],
      [null, 'Use password: $maple then go', 'Use password: [redacted] then go', word1],
      [null, 'Use password: "a b" then go', 'Use password: "[redacted]" then go', word1],
      [null, 'Use password: maple then go', 'Use password: [redacted] then go', word1],
      [null, 'password: 1234', 'password: [redacted]', word1],
      [null, 'password: !!!', 'password: [redacted]', word1],
      // The quoted field rule finds it at any length now, so it counts as a field, like a short one.
      [null, 'Use password: "a1' + 'b'.repeat(4100) + '" now', 'Use password: "[redacted]" now', { field: 1 }],
      [null, 'password: ${maple_42}', 'password: [redacted]', word1],
      [null, 'Use password: maple then go.', 'Use password: [redacted] then go.', word1],
      [null, '{"password":"a1"}', '{"password":"[redacted]"}', { field: 1 }],
      [null, 'plain \ufdd0 and \ufdd1', 'plain \ufdd0 and \ufdd1', none],
      ['maple42x', '{"password":"maple42x"}', '{"password":"[redacted]"}', known],
      ['maple42 password:', 'plain maple42 password: river73', 'plain [redacted] river73', known],
      [null, 'password: $ummer2024', 'password: [redacted]', word1],
      [null, 'token: $abc123', 'token: [redacted]', word1],
      [null, 'Use password: $ecret99, then go', 'Use password: [redacted], then go', word1],
      ...['password: [redacted]', 'password: $MAPLE_42', 'password: ${MAPLE_42}',
        'Use password: $MAPLE_42, then go', 'token: $MAPLE_42', 'DB_PASSWORD=$MAPLE_42',
        'The password has 12 letters and no value here.', 'Type your password: then press key 5.',
        'PWD=/home/demo/project2 node app.js', 'PWD="/home/demo/project2" node app.js', 'OLDPWD=/home/demo/project2',
        '{"pwd":"/home/demo/project2"}', 'if (password == null) return;', 'password => hash(password)',
        'PASSWORD = config.productionPassword2024',
        'const config = { password: productionPassword, tokenPath: "/tmp/production2024/token.json" };'].map(text => [null, text, text, none]),
    ];
    // Every row runs, so one run names all rows that fail.
    const wrong = [];
    for (const [value, text, out, expected] of table) {
      if (text.length <= 300) seen.push([text, value ? { DB_PASSWORD: value } : {}]);
      const mask = input => {
        const counts = {};
        return { out: redactor({ env: value ? { DB_PASSWORD: value } : {}, counts })(input), counts };
      };
      try {
        assert.deepEqual(mask(text), { out, counts: expected });
        assert.deepEqual(mask(out), { out, counts: {} });
      } catch { wrong.push(`${text} -> ${JSON.stringify(mask(text))}`); }
    }
    assert.deepEqual(wrong, []);
  });

  ok.check('the longest known value wins even when the caller knows a shorter one', () => {
    const counts = {};
    const mask = redactor({ env: { DB_PASSWORD: 'maple-42<river, 73' }, counts,
      extra: text => text.replaceAll('maple-42', MARK) });
    assert.equal(mask('plain maple-42<river, 73 then go'), 'plain [redacted] then go');
    assert.deepEqual(counts, { environment: 1 });
    assert.equal(mask('[redacted] maple-42 maple-42'), '[redacted] [redacted] [redacted]');
    assert.deepEqual(counts, { environment: 3 });
    assert.equal(redactor({ env: {}, extra: text => text.replaceAll('fir7', MARK) })('fir7'), MARK);
  });

  ok.check('a value only the caller knows is masked before any rule can cut it', () => {
    const redact = redactor({ env: { DB_PASSWORD: 'maple-42' }, extra: text => text.replaceAll('maple-42<river, 73', MARK) });
    assert.equal(redact('password: maple-42<river, 73 then go'), 'password: [redacted] then go');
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
    gone('mysql "-pquoted-option"', 'mysql "-p[redacted]');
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
      // Behind a single-quoted password the closing quote goes too (line 7).
      gone(input, input.replace(input.includes("S3cretPass'") ? "S3cretPass'" : 'S3cretPass', MARK));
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

  ok.check('more option names, names that end in a short password word, and a later PowerShell table', () => {
    const value = 'Qx7' + 'made-up' + '93Lm';
    const redact = redactor({ env: {} });
    const hidden = text => assert.ok(!redact(text).includes(value), text + ' => ' + redact(text));
    for (const option of ['--secret-key', '--secret_key', '--access-key', '--access_key', '--private-key', '--private_key',
      '--api-secret', '--api_secret', '--auth-token', '--auth_token', '--pass', '--db_pass', '--user_pw', '--client-secret']) {
      for (const text of [`tool ${option} ${value}`, `tool ${option}=${value}`, `tool ${option} "${value}" --verbose`]) hidden(text);
    }
    for (const name of ['DB_PASS', 'db_pass', 'Db_Pass', 'user_pw', 'USER_PW', 'ADMIN_PWD', 'ROOT_PASSWD', 'KEY_PASSPHRASE']) {
      for (const text of [`${name}=${value}`, `export ${name}="${value}"`, `${name}: ${value}`, `  ${name.toLowerCase()}: ${value}`,
        `docker run -e ${name}=${value} image`, `the log said ${name}: ${value} and stopped`, JSON.stringify({ [name]: value }),
        'sent ' + JSON.stringify(JSON.stringify({ [name]: value }))]) hidden(text);
    }
    const table = (rows, end = '\n') => ['Name                           Value', '----                           -----', ...rows, ''].join(end);
    const row = 'DB_PASSWORD                    ' + value;
    const path = 'PATH                           C:\\bin';
    for (const end of ['\n', '\r\n']) {
      const listed = table([row, path], end);
      for (const text of [listed, 'hello' + end + listed, 'hello' + end + end + '  ' + listed + end + 'done',
        listed + end + 'and on the other computer:' + end + listed, listed + listed]) {
        hidden(text);
        assert.ok(redact(text).includes(path), redact(text));
      }
      // The table ends at a blank line or at the first line that is no row.
      for (const stop of ['', '- a note']) {
        const after = 'hello' + end + table([path, stop, 'DB_PASSWORD   is set on the server'], end);
        assert.equal(redact(after), after);
      }
    }
    for (const text of ['compass=north_west_1', 'bypass=enabled12345', 'passed=Summer2024x', 'pass: 12', '12 pass: 0 fail',
      'tool --pass-through output.txt', 'tool --bypass cache12345', 'tests_pass: 12', 'all_pass: true', 'first_pass: completed',
      'the second_pass: finished cleanly', 'INIT_PWD=/home/demo/project', 'the compass: north_west_1', 'a surpass=Value12345',
      'Name the file and its Value in one line', 'hello\nName   Value\nno dashes here']) {
      assert.equal(redact(text), text, text);
    }
    // A password that is one plain word is still one.
    for (const text of ['DB_PASS=sunflowers', 'DB_PASS: sunflowers', 'the log said user_pw: sunflowers']) {
      assert.ok(!redact(text).includes('sunflowers'), text);
    }
  });

  ok.check('review of the whole file: folders, brackets, header options, bare numbers, pass options and pass results', () => {
    const redact = redactor({ env: {} });
    const stays = text => {
      assert.equal(redact(text), text, text);
      if (/^[[{]/.test(text)) assert.equal(redact(redact(text)), text, text);
    };
    const masked = (text, secret, expected) => {
      const out = redact(text);
      assert.ok(!out.includes(secret), text + ' -> ' + out);
      if (expected !== undefined) assert.equal(out, expected, text);
      assert.equal(redact(out), out, out);
    };
    // 1. A pwd or cwd field with a folder path.
    for (const path of ['/home/demo', '~/work/site', 'C:\\Users\\demo', 'C:/Users/demo', '/srv/app 2']) {
      for (const name of ['pwd', 'cwd', 'PWD', 'OLDPWD']) {
        for (const text of [`${name}: ${path}`, `  ${name}: ${path}`, `${name}: "${path}"`, `${name}=${path}`,
          `ran it\n${name}: ${path}\ndone`, JSON.stringify({ [name]: path }), `the tool said ${JSON.stringify({ [name]: path })} and stopped`,
          'sent ' + JSON.stringify(JSON.stringify({ [name]: path }))]) stays(text);
      }
    }
    masked('pwd: Summer2024x', 'Summer2024x');
    masked('my pwd: Summer2024x and more', 'Summer2024x');
    // 2. A closing bracket or a comma stays behind the mask.
    for (const end of [')', ']', '}', ',', '),', ');']) {
      const value = 'Abcdef123456';
      masked(`run(API_KEY=${value}${end}`, value, `run(API_KEY=[redacted]${end}`);
      masked(`run(x API_KEY=${value}${end} more`, value, `run(x API_KEY=[redacted]${end} more`);
      masked(`run(API_KEY="${value}"${end}`, value, `run(API_KEY="[redacted]"${end}`);
    }
    for (const text of ['f(token=token)', 'f(api_key=self.api_key)', 'f(max_tokens=4096)', 'f(API_KEY=${API_KEY})']) stays(text);
    // 3. A header without quotes behind -H or --header.
    const key = 'abc123456789';
    for (const option of ['-H ', '--header ', '--header=']) {
      for (const head of ['Authorization: ', 'authorization:', 'Proxy-Authorization: ', 'Authorization: Bearer ', 'X-Api-Key: ', 'Cookie: sid=']) {
        const text = `curl ${option}${head}${key} https://example.com/a`;
        const out = redact(text);
        assert.ok(!out.includes(key) && out.endsWith(' https://example.com/a'), text + ' -> ' + out);
        assert.equal(redact(out), out, out);
      }
    }
    for (const text of ['curl -H Accept: application/json https://example.com', 'curl -H Authorization: $TOKEN https://example.com',
      'curl -H Authorization: <token> https://example.com', 'pass -H Authorization: required for every request']) stays(text);
    // 4. A bare number under a clear credential name.
    for (const name of ['api_key', 'apiKey', 'password', 'client_secret', 'access_token', 'token']) {
      const number = '123456789012';
      masked(`{"${name}": ${number}}`, number, `{"${name}": "[redacted]"}`);
      masked(`[{"a":1,"${name}":${number},"b":2}]`, number, `[{"a":1,"${name}":"[redacted]","b":2}]`);
      masked(`it sent {"${name}": ${number}} back`, number, `it sent {"${name}": [redacted]} back`);
      masked('sent ' + JSON.stringify(`{"${name}": ${number}}`), number);
    }
    for (const text of ['{"api_key": 1234567}', '{"port": 123456789}', '{"max_tokens": 100000000}', '{"token_count": 123456789}',
      '{"token_expires_at": 1790000000}', '{"created": 1790000000}', '{"password_changed_at": 1790000000}',
      '{"first_pass": 123456789}', '{"api_key": 123456789.5}', 'it sent {"port": 123456789} back']) stays(text);
    // 5. An option whose last word is a password word.
    for (const option of ['--db-pass', '--admin-pw', '--db-pwd', '--db-password', '--db-passwd', '--smtp-pass']) {
      for (const value of ['hunter2hunter2', 'sunflowers']) {
        for (const text of [`tool ${option} ${value}`, `tool ${option}=${value}`, `tool ${option} "${value}" --verbose`]) {
          if (/pwd|password|passwd/.test(option) && value === 'sunflowers') continue;
          masked(text, value);
        }
      }
    }
    for (const text of ['tool --two-pass hunter2hunter2', 'tool --first-pass hunter2hunter2', 'tool --multi-pass hunter2hunter2',
      'tool --bypass hunter2hunter2', 'tool --single-pass output.txt', 'tool --db-pass --verbose', 'tool --db-pass $DB_PASS',
      'tool --compass north_west_1']) stays(text);
    // 6. "pass" as a result.
    for (const word of ['completed', 'ok', 'passed', 'failed', 'true', '12']) {
      for (const text of [JSON.stringify({ pass: word }), `pass: ${word}`, `  pass: "${word}"`, `the run {"pass": "${word}"} ended`]) stays(text);
    }
    for (const text of ['pass: sunflower99', '{"pass": "sunflower99"}', 'pass=sunflower99']) masked(text, 'sunflower99');
  });

  ok.check('a number of any length or shape is taken whole, and the JSON stays valid', () => {
    const redact = redactor({ env: {} });
    for (const digits of ['1'.repeat(64), '1'.repeat(65), '7'.repeat(5000)]) {
      const out = redact(`{"api_key":${digits},"port":${digits}}`);
      assert.equal(out, `{"api_key":"[redacted]","port":${digits}}`);
      JSON.parse(out);
      assert.equal(redact(`it sent {"api_key": ${digits}} back`), 'it sent {"api_key": [redacted]} back');
    }
    // A decimal or an exponent is no bare number of digits. It stays, whole.
    const long = '1'.repeat(70);
    for (const number of [`${long}.5`, `${long}e10`, `${long}E+10`, `-${long}`, `123456789.${long}`, `1.${long}e-7`]) {
      const text = `{"api_key":${number},"next":"ok"}`;
      JSON.parse(text);
      assert.equal(redact(text), text);
    }
  });

  ok.check('the whole file review rules stay linear on long input', () => {
    const redact = redactor({ env: {} });
    for (const [label, text] of [
      ['header options', 'curl ' + '-H a: '.repeat(60_000)],
      ['one long header option', '-H Authorization:' + ' '.repeat(500_000) + 'x'],
      ['quoted keys', 'x ' + '"token": '.repeat(60_000)],
      ['spaces behind a key', 'x "token":' + ' '.repeat(500_000) + '1'],
      ['a run of quotes and backslashes', 'x ' + '"\\\\'.repeat(200_000)],
      ['folder fields', 'pwd: /home/demo\\n'.repeat(30_000)],
      ['brackets behind a value', 'f(API_KEY=abc' + ']'.repeat(4000) + ') '.repeat(100_000)],
      ['pass options', 'tool ' + '--db-pass --two-pass '.repeat(30_000)]
    ]) {
      const begun = process.cpuUsage();
      redact(text);
      const { user, system } = process.cpuUsage(begun);
      assert.ok((user + system) / 1000 < 8000, `${label} took ${(user + system) / 1000} ms`);
    }
  });

  ok.check('the new names and tables stay linear on long input', () => {
    const redact = redactor({ env: {} });
    const took = text => {
      const begun = process.cpuUsage();
      redact(text);
      const { user, system } = process.cpuUsage(begun);
      return (user + system) / 1000;
    };
    const table = 'Name    Value\n----    -----\n';
    for (const [label, text] of [
      ['one long line of names', 'a_pass_pw_pass='.repeat(20_000) + ' x_pw: '.repeat(20_000)],
      ['one long line of spaces', 'Name' + ' '.repeat(500_000) + 'Valu'],
      ['one long option line', 'tool ' + '--secret-key --db_pass '.repeat(20_000)],
      ['a long text of headings', 'hello\n' + table.repeat(10_000)],
      ['a long text of rows', 'hello\n' + table + 'MODE    normal\n'.repeat(40_000)],
      ['a long text of blank lines', '\n'.repeat(500_000) + 'Name x']
    ]) {
      const ms = took(text);
      assert.ok(ms < 8000, `${label} took ${ms} ms`);
    }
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

  ok.check('text that only names a token is redacted too, and so are key shapes in the same places', () => {
    for (const [text, expected] of [
      ['token = "csrf-token-2024"', 'token = "[redacted]"'],
      ['token: sessionTokenV2Value', 'token: [redacted]'],
      ['  api_key: "YOUR_API_KEY_1"', '  api_key: "[redacted]"'],
      ['API_KEY=your-api-key-2', 'API_KEY=[redacted]'],
      ['TOKEN_HEADER = "X-Session-Token-V2"', 'TOKEN_HEADER = "[redacted]"'],
      ['token="SET_TOKEN_123"', 'token="[redacted]"'],
      ['tool --token YOUR_TOKEN_1', 'tool --token [redacted]'],
      ['https://example.com/v1?token=YOUR_TOKEN_1&page=2', 'https://example.com/v1?token=[redacted]&page=2'],
      ['{"tokenName":"oauth2_access_token_v2"}', '{"tokenName":"[redacted]"}'],
      ['Authorization: Bearer YOUR_TOKEN_HERE', 'Authorization: [redacted]'],
      ['Authorization: Bearer token', 'Authorization: [redacted]'],
      ['Authorization: X-Api-Key', 'Authorization: [redacted]'],
      ['curl -H "Authorization: Bearer your-access-token-here" https://example.com', 'curl -H "Authorization: [redacted]" https://example.com'],
      ['Send Bearer your-access-token-here.', 'Send [redacted]'],
      ['auth: requireAuthToken', 'auth: [redacted]'],
    ]) gone(text, expected);
    for (const [text, expected] of [
      [`token = "${key}"`, 'token = "[redacted]"'],
      [`token = "token-${token}"`, 'token = "[redacted]"'],
      ['token = "token-' + '1234-5678-9012"', 'token = "[redacted]"'],
      ['api_key = "key-' + 'a1b2'.repeat(8) + '"', 'api_key = "[redacted]"'],
      ['token = "token' + 'XkQpZrWmTbVnLsRt"', 'token = "[redacted]"'],
      ['token = "token-' + 'xkqpzrwmtbvn-12"', 'token = "[redacted]"'],
      [`Authorization: Bearer token-${token}`, 'Authorization: [redacted]'],
      [`Send Bearer token-${token} now`, 'Send [redacted] now'],
      ['Authorization: Basic YourToken', 'Authorization: [redacted]'],
      ['PASSWORD="my-secret-key-1"', 'PASSWORD="[redacted]"'],
      ['JWT_SECRET=' + 'my-super-secret-key-123', 'JWT_SECRET=[redacted]'],
      ['auth: ' + 'ZGVt'.repeat(4), 'auth: [redacted]'],
      ['{"identitytoken":"opaque-registry-token"}', '{"identitytoken":"[redacted]"}'],
    ]) gone(text, expected);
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
      // Line 8: a quote inside the unquoted word takes the rest of the line.
      'curl -d "client_secret=[redacted]');
    gone(`curl -s https://example.com/a -o a.txt, then curl -u demo:${'hunter' + '2'} https://example.com/b`,
      'curl -s https://example.com/a -o a.txt, then curl -u demo:[redacted] https://example.com/b');
    kept('mode=fast&retries=3 and curl -s https://example.com/a, then curl -u "$USER:$PASS" https://example.com/b');
  });

  ok.check('the password of a curl command is masked wherever -u stands in the command', () => {
    const secret = 'Quiet-Lake-77';
    const curl = (before, after = '') => gone(before + secret + after, before + MARK + after);
    // The command goes on in the next line, in a shell, in cmd and in PowerShell.
    for (const next of [' \\\n  ', ' \\\r\n  ', '\\\n ', ' \\  \n  ', ' ^\n  ', ' ^\r\n  ', ' `\n  ', ' `\r\n  ']) {
      const before = `curl -X POST https://example.com/v1${next}-H 'Accept: text/plain'${next}-u `;
      if (next.startsWith(' ')) curl(`${before}demo:`, `${next}-s`);
      else gone(`${before}demo:${secret}${next}-s`, `${before}[redacted]`);
      curl(`curl https://example.com -u${next}demo:`, ' -s');
    }
    // What ends a command does not end it inside quotes, and no text in between is too long.
    for (const part of ["-H 'Content-Type: text/plain; charset=utf-8'", '-H "Accept: a; q=1"', "-d 'a|b && c & d'", '-d "a \\"b; c\\" | d"',
      "-d '{\n  \"a\": \"b; c\"\n}'", "-d 'it'\\''s; here'", '-d "' + 'lake '.repeat(600) + '"', '-d ' + 'x'.repeat(5000)]) {
      curl(`curl ${part} -u demo:`, ' https://example.com');
      curl(`curl https://example.com ${part} \\\n  -u "demo:`, '" -s');
    }
    curl('curl https://example.com/?a=1&b=2 \\\n  -u demo:');
    // Each way to write the option.
    for (const name of ['-u ', '--user ', '--user=', '-u', '-U ', '-U', '--proxy-user ', '--proxy-user=', '-su ', '-sSLu']) {
      for (const [open, close] of [['demo:', ''], ['"demo:', '"'], ["'demo:", "'"], ['demo:"', '"'], [':', '']]) {
        const before = `curl https://example.com \\\n  ${name}`;
        // Line 7: a user name with a quote behind it is not plain, so all of the value goes.
        if (open === 'demo:"') {
          gone(`${before}${open}${secret}${close} -s`, `${before}[redacted]`);
          gone(`curl -H 'A: b; c' ${name}${open}${secret}${close}`, `curl -H 'A: b; c' ${name}[redacted]`);
          continue;
        }
        // Line 9: a quoted value with a space behind it stays as it was, without one the line goes.
        curl(before + open, close + ' -s');
        curl(`curl -H 'A: b; c' ${name}${open}`, close);
      }
    }
    curl('curl.exe -H "A: b; c" -u demo:', ' https://example.com');
    curl("curl -H 'A: b; c' -u '$USER:", "'");
    gone("curl -H 'A: b; c' -u 'demo:my Quiet; Lake|77' https://example.com", "curl -H 'A: b; c' -u 'demo:[redacted]' https://example.com");
    gone(`curl -H 'A: b; c' -u demo:"${'Ab3x'.repeat(2000)}" -s`, 'curl -H \'A: b; c\' -u [redacted]');
    // Inside another string, also as JSON in a text.
    gone(`bash -c "curl -H 'A: b; c' -u demo:${secret}" && echo "done"`, 'bash -c "curl -H \'A: b; c\' -u [redacted]');
    gone(`run {"command":"curl -H \\"A: b; c\\" https://example.com \\\\\\n  -u demo:${secret}","note":"plain"} ok`,
      'run {"command":"curl -H \\"A: b; c\\" https://example.com \\\\\\n  -u [redacted]');
    gone(JSON.stringify({ command: `curl https://example.com \\\n  -u demo:${secret}` }), JSON.stringify({ command: 'curl https://example.com \\\n  -u demo:[redacted]' }));
    // A quote that never closes hides nothing, and a password behind one is masked up to the end of the line.
    curl('curl -H "Accept: text/plain -u demo:');
    curl("curl -d 'plain text \\\n  -u demo:", '\nnext line');
    gone(`curl -H 'A: b; c' -u "demo:${secret} https://example.com\nnext line`, 'curl -H \'A: b; c\' -u [redacted]');
    // A second curl inside the quotes of the first one is a command of its own.
    curl("curl don't; it's 'curl -H \"A: b; c\" \\\n -u demo:");
    for (const text of ['curl https://example.com\ndocker run -u 1000:1000 image', "curl -H 'A: b; c' https://example.com; docker run -u 1000:1000 image",
      "curl -d 'a|b' https://example.com | docker run -u 1000:1000 image", 'curl https://example.com \\\n  -s && docker run -u 1000:1000 image',
      '"curl https://example.com"\n"docker run -u 1000:1000 image"', 'Run `curl https://example.com`\nThen docker run -u 1000:1000 image',
      'curl https://example.com \\\n  -u "$USER:$PASS"', 'curl https://example.com `\n  -u "$env:NAME:$env:PASS"', 'curl https://example.com ^\n  -u %NAME%:%PASS%',
      "curl -H 'A: b; c' -u '<name>:<password>' https://example.com", "curl -H 'A: b; c' -u ${NAME:-demo}:${PASS} -s", "curl -H 'A: b; c' -u demo -s",
      'curl https://example.com \\\n  --url https://example.com --user-agent demo:1']) kept(text);
  });

  ok.check('a secret of any length in a quoted field inside other text is masked up to its closing quote', () => {
    for (const size of [4088, 4100, 40_000]) {
      const long = 'Ab3x'.repeat(size / 4);
      for (const quote of ['"', "'", '`']) {
        gone(`note {${quote === '"' ? '"client_secret"' : 'client_secret'}: ${quote}${long}${quote}, "a": "b"} ok`,
          `note {${quote === '"' ? '"client_secret"' : 'client_secret'}: ${quote}[redacted]${quote}, "a": "b"} ok`);
      }
      gone(`note {\\"client_secret\\":\\"${long}\\",\\"a\\":\\"b\\"} ok`, 'note {\\"client_secret\\":[redacted]');
      // A long text around a secret does not hide it.
      gone(`x {"note": "${'lake '.repeat(size / 5)} client_secret: 'Ab3Synth3ticKey'"} y`, `x {"note": "${'lake '.repeat(size / 5)} client_secret: [redacted]`);
    }
    gone(`x {"password": "${'Ab3x'.repeat(1100)}\\"${'Ab3x'.repeat(100)}"} y`, 'x {"password": [redacted]');
  });

  ok.check('a curl password is one shell word, over quotes and line ends', () => {
    const curl = (before, value) => gone(`${before}${value} https://example.com`, `${before.slice(0, before.search(/(?:\$')?["']?demo:/))}[redacted]`);
    for (const option of ['-u', '--user', '-U', '--proxy-user']) {
      curl(`curl ${option} "demo:"`, 'Lake77Blue');
      curl(`curl ${option} demo:`, 'Quiet\\\nLake77Blue');
    }
    for (const next of ['\\\r\n', '^\n', '^\r\n', '`\n', '`\r\n']) curl('curl -u demo:', `Quiet${next}Lake77Blue`);
    curl('curl -u demo:', "$'Quiet'Lake77Blue");
    curl('curl -u demo:', '"Quiet"Lake77Blue');
    curl('curl -u demo:', '"Quiet Lake77Blue"');
    curl("curl -u $'demo:", "Qu\\'Lake77Blue'");
    curl('curl -u demo:', 'Qui"et"Lake77Blue');
    curl('curl -u "demo:', 'Quiet"Lake77Blue');
    curl("curl -u 'demo:", "Qu\\'Lake77Blue");
    curl('curl -u demo:', 'Quiet\\ Lake77Blue');
    // The same command inside a string, one to three times.
    for (let depth = 1, command = 'curl -u "demo:"Lake77Blue https://example.com'; depth <= 3; depth++) {
      command = JSON.stringify(command).slice(1, -1);
      const text = `run {"command":"${command}"} ok`;
      assert.ok(!run(text).out.includes('Lake77'), text);
    }
    // Line 7: none of these is plain, also where only a variable stands behind the user name.
    for (const [text, shown] of [['bash -c "curl -u demo:$PASS" && echo "done"', 'bash -c "curl -u [redacted]'],
      ['curl -u "demo:"$PASS -s', 'curl -u [redacted]'], ['curl -u demo:"${PASS}" -s', 'curl -u [redacted]'],
      ['curl -u demo:$(cat /tmp/pw) -s', 'curl -u [redacted]'], ['run `curl -u demo:$PASS`\nand then wait', 'run `curl -u [redacted]']]) gone(text, shown);
    kept('["curl","-u","demo","https://example.com"]');
    gone('bash -c "curl -u demo:river73" && echo "done"', 'bash -c "curl -u [redacted]');
    gone('["sh","curl -u demo:river73","next"]x', '["sh","curl -u [redacted]');
  });

  ok.check('an option or assignment password is one shell word', () => {
    for (const before of ['tool --password ', 'tool --password=', 'DB_PASSWORD=', 'sshpass -p ', 'export API_PASSWORD=']) {
      for (const value of ['"Quiet9x"Lake77Blue', 'Quiet9x\\\nLake77Blue', 'Quiet9x^\r\nLake77Blue', "Quiet9x'Lake77Blue'", "$'Quiet9x'Lake77Blue",
        'Quiet9x\\ Lake77Blue', '"Quiet9x"-Lake77Blue', '"Quiet9x"!Lake77Blue', '"Quiet9x"/Lake77Blue', `"${'aB3'.repeat(1500)}Lake77Blue"`, `${'aB3'.repeat(1500)}Lake77Blue`]) {
        const out = run(`run ${before}${value} now`).out;
        // One long piece is plain and leaves " now". Every other value here takes the rest of the line.
        const shown = !value.includes('aB3') ? `run ${before}[redacted]`
          : `run ${before}${value.startsWith('"') ? '"[redacted]"' : '[redacted]'} now`;
        assert.ok(!/Quiet9x|Lake77/.test(out) && out === shown, before + value.slice(0, 40) + ' -> ' + out.slice(0, 80));
        assert.equal(run(out).out, out);
      }
    }
    for (const before of ['https://example.com/?token=', 'x https://example.com/?a=1&client_secret=', 'Server=db;Password=', 'body token=']) {
      const out = run(`${before}${'aB3'.repeat(1500)}Lake77Blue`).out;
      assert.ok(!out.includes('Lake77'), before);
    }
    for (const text of ['tool --password "$PASS" now', 'DB_PASSWORD="${A}" run', 'sshpass -p "$PASS" ssh a@b',
      'API_KEY=$(cat /tmp/key) run',
      `?q=${'aB3'.repeat(1500)}`]) kept(text);
    // Line 9: with no space around "=", or behind an option, a closing quote must have a space behind it.
    gone('connect(password="",host=name)', 'connect(password=[redacted]');
    gone('token="abc".strip()', 'token=[redacted]');
    // Line 7: the value is a backslash, and the line goes on.
    gone('tool --password \\\n  --verbose', 'tool --password [redacted]');
    // Line 9: a quote straight behind the closing quote.
    gone('tool --password "$PASS""$OTHER" now', 'tool --password [redacted]');
  });

  ok.check('a quoted field ends only at a quote of its own depth', () => {
    for (let depth = 1, inner = JSON.stringify({ password: 'Quiet9x"Lake77Blue', a: 'b' }); depth <= 3; depth++) {
      const encoded = JSON.stringify(inner).slice(1, -1);
      const out = run(`x ${encoded} y`).out;
      assert.ok(!/Quiet9x|Lake77/.test(out) && out === `x ${encoded.slice(0, encoded.indexOf(':') + 1)}[redacted]`, out);
      assert.equal(run(out).out, out);
      inner = encoded;
    }
    gone('x {\\"password\\":\\"Quiet9x\\\\\\"Lake77Blue\\"} y', 'x {\\"password\\":[redacted]');
    // A value that ends in a backslash, and a string around it that ends first.
    gone('x {\\"password\\":\\"Quiet9x\\\\\\\\\\",\\"a\\":\\"b\\"} y', 'x {\\"password\\":[redacted]');
    gone('x {\\\\\\"password\\\\\\":\\\\\\"Quiet9x\\"} y', 'x {\\\\\\"password\\\\\\":[redacted]');
    gone(`x {\\\\\\"client_secret\\\\\\":\\\\\\"${'Ab3x'.repeat(1100)}\\\\\\\\\\\\\\"Lake77\\\\\\"} y`,
      'x {\\\\\\"client_secret\\\\\\":[redacted]');
  });

  ok.check('a secret split at random places over quotes, escapes, line ends and depths 0 to 3 is never readable', () => {
    let seed = 7;
    const random = size => (seed = (seed * 48271) % 2147483647) % size;
    const letters = 'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghjkmnpqrstuvwxyz23456789';
    for (let n = 0; n < 4000; n++) {
      const parts = Array.from({ length: 2 + random(3) }, () => Array.from({ length: 4 + random(4) }, () => letters[random(letters.length)]).join(''));
      const depth = random(4);
      let text;
      if (random(4)) {
        const piece = part => [part, `"${part}"`, `'${part}'`, `$'${part}'`, `$'\\'${part}'`, `"\\"${part}"`, `\\\n${part}`, `^\n${part}`,
          `\`\n${part}`, `\\ ${part}`, `\\"${part}`][random(11)];
        const word = parts.map(piece).join('');
        const before = ['curl -u demo:', 'curl --proxy-user "demo:"', "curl -u 'demo':", 'tool --password ', 'DB_PASSWORD=', 'sshpass -p '][random(6)];
        text = before + word + ' https://example.com';
      } else {
        const value = parts.map(part => ['', '"', '\\', ' ', "'"][random(5)] + part).join('') + ['', '"', '\\'][random(3)];
        text = JSON.stringify({ [['password', 'passwd'][random(2)]]: value, note: 'ok' });
      }
      for (let i = 0; i < depth; i++) text = JSON.stringify({ command: text });
      text = `run ${text} ok`;
      const out = run(text).out;
      const shown = parts.filter(part => out.includes(part));
      assert.deepEqual(shown, [], `${n}: ${JSON.stringify(text)} -> ${JSON.stringify(out)}`);
      assert.equal(run(out).out, out, JSON.stringify(text));
    }
  });

  ok.check('no piece of a reviewed password is readable after the first pass, in text and encoded three times', () => {
    const examples = [
    // The first handover.
    'curl -u "demo:"Lake77Blue','curl --proxy-user "demo:"Lake77Blue','curl -u demo:Quiet\\\nLake77Blue','curl -u demo:Quiet^\nLake77Blue','curl -u demo:Quiet`\nLake77Blue',
    "curl -u demo:$'Quiet'Lake77Blue","curl -u $'demo:Qu\\'Lake77Blue'",'curl -u demo:Qui"et"Lake77Blue',
    'tool --password "Quiet9x"Lake77Blue','tool --password Quiet9x\\\nLake77Blue',"tool --password Quiet9x'Lake77Blue'","tool --password $'Quiet9x'Lake77Blue",
    'DB_PASSWORD="Quiet9x"Lake77Blue','sshpass -p "Quiet9x"Lake77Blue',
    '{\\"password\\":\\"Quiet9x\\\\\\"Lake77Blue\\"}','{\\\\\\"password\\\\\\":\\\\\\"Quiet9x\\\\\\\\\\\\\\"Lake77Blue\\\\\\"}',
    'tool --password "'+'aB3'.repeat(1500)+'Lake77Blue"','https://example.com/?token='+'aB3'.repeat(1500)+'Lake77Blue','DB_PASSWORD='+'aB3'.repeat(1500)+'Lake77Blue',
    // The first review.
    'curl -u "demo:",Lake77Blue','tool --password "Quiet9x"+Lake77Blue','DB_PASSWORD="Quiet9x".Lake77Blue',"sshpass -p 'Quiet9x'=Lake77Blue ssh demo@example.com",'DB_PASSWORD="Quiet9x"Blue.Lake77Blue',
    'curl -u "demo:"\' Lake77Blue\'','curl -u "demo:"\'.Lake77Blue\'',"tool --password Quiet9x' Lake77Blue'","DB_PASSWORD=Quiet9x',Lake77Blue'",
    'curl.exe -u "demo:Quiet`\nLake77Blue"','curl -u "demo:""Quiet9x Lake77Blue"',"tool --password 'Lake'77Blue","DB_PASSWORD='Lake'77Blue","sshpass -p 'Lake'77Blue ssh demo@example.com",
    // The second review.
    "tr -d '\"' <in >out && sshpass -p \"Quiet9x\"Lake77Blue scp out a@b:",'grep \'"\' f && curl -u "demo:Quiet9x"Lake77Blue https://example.com','a 27" screen; tool --password "Quiet9x"Lake77Blue now',
    'log: {"command":"sshpass -p \\"Lake77Blue\\" ssh a@b"} done','log: {"command":"tool --password \\"Lake77Blue\\""} done','log: {"command":"DB_PASSWORD=\\"Lake77Blue\\" ./run"} done',
    'curl --user "demo:"Lake77Blue','client_secret="Quiet9x"Lake77Blue','token="Quiet9x"Lake77Blue',"api_key=Quiet9x'Lake77Blue'",
    'Write-Host "a`tb"; curl.exe -u demo:Quiet`\nLake77Blue https://example.com','sshpass -p "Quiet9x"+Lake77Blue ssh a@b','DB_PASSWORD="Quiet9x".Lake77Blue ./run','tool --password Quiet9x\\tLake77Blue','sshpass -p "ab"Lake77Blue host',
    "sshpass -p'Quiet9x'Lake77Blue ssh a@b","sshpass -p'Quiet9x' ssh a@b",'sshpass -pQuiet9x ssh a@b',
    ];
    assert.equal(examples.length, 51);
    const wrong = [];
    for (const example of examples) {
      for (let depth = 0, text = example; depth <= 3; depth++, text = JSON.stringify({ command: text })) {
        const out = run(`run ${text} ok`).out;
        if (/Quiet9x|Quiet|Lake|77Blue|aB3aB3/.test(out)) wrong.push([depth, example.slice(0, 80), out.slice(0, 120)]);
      }
    }
    assert.deepEqual(wrong, []);
  });

  ok.check('a value that is not plainly one piece hides the rest of its line', () => {
    const address = ' https://example.test';
    gone(`curl -u "demo:",Lake77Blue${address}`, 'curl -u [redacted]');
    gone(`curl -u "demo:Quiet9x",'Lake77Blue'${address}`, 'curl -u [redacted]');
    gone('sshpass -p "Quiet9x\nLake77Blue" ssh host', 'sshpass -p [redacted]');
    for (const joint of ['.', '+', '=']) gone(`DB_PASSWORD="Quiet9x"${joint}Lake77Blue`, 'DB_PASSWORD=[redacted]');
    gone('client_secret: " Quiet9x\nLake77Blue"suffix', 'client_secret: [redacted]');
    gone('--password [redacted]Lake77Blue', '--password [redacted]');
    // A literal user name exempts a placeholder only behind -u, --user and --proxy-user.
    gone('tool --password Quiet9x:$PASS now', 'tool --password [redacted]');
    gone('sshpass -p Quiet9x:$PASS ssh host', 'sshpass -p [redacted]');
    // A backtick or ^ before a backslash: an encoded line end.
    gone('run DB_PASSWORD=Quiet9x`\\nLake77Blue ok', 'run DB_PASSWORD=[redacted]');
    gone('run DB_PASSWORD=Quiet9x^\\nLake77Blue ok', 'run DB_PASSWORD=[redacted]');
    // A quote and a space inside.
    gone('DB_PASSWORD=Quiet9x" Lake77Blue"', 'DB_PASSWORD=[redacted]');
    gone('--password Quiet9x" Lake77Blue"', '--password [redacted]');
    // The user name stays.
    gone(`curl -u demo:Quiet9x${address}/a`, `curl -u demo:[redacted]${address}/a`);
    gone('curl --proxy-user "demo:ab" -s', 'curl --proxy-user "demo:[redacted]" -s');
    gone('sshpass -p ab ssh host', 'sshpass -p [redacted] ssh host');
    // The one known second pass change: the rest of the line took the quote around a mysql command, and the
    // second pass then reads the mysql password. It only hides more, and the third pass changes nothing.
    const first = run('\'mysql -p\\"pass\\":\\"\'}').out;
    assert.equal(first, '\'mysql -p\\"pass\\":[redacted]');
    assert.equal(run(first).out, '\'mysql -p[redacted]');
    assert.equal(run(run(first).out).out, run(first).out);
    for (const text of ['token: string;', `curl -u $USER:$PASSWORD${address}`, `curl -u demo:$PASS${address}`,
      `curl --user=demo:[redacted]${address}`, 'curl --proxy-user "demo:${PASS}" -s', '--password [redacted] --verbose',
      `curl -u :[redacted]${address}`]) kept(text);
    gone(`curl -u :Quiet9x${address}`, `curl -u :[redacted]${address}`);
    assert.equal(run('connect(user="demo", password="Quiet9x", timeout=5)').out, 'connect(user="demo", password="[redacted]", timeout=5)');
    assert.equal(run('password = "abc".strip()').out, 'password = "[redacted]".strip()');
  });

  ok.check('a name with a colon is a mark in plain text and in a record', () => {
    // Inside encoded text that is not a record, the older rules know no mark for these two names.
    for (const name of ['client_secret', 'api_key']) {
      gone(`run ${name}: "Quiet9x"Lake77Blue ok`, `run ${name}: [redacted]`);
      gone(JSON.stringify({ command: `${name}: "Quiet9x"Lake77Blue` }), JSON.stringify({ command: `${name}: [redacted]` }));
    }
  });

  ok.check('a further line that does not fit in 8,192 characters is not taken', () => {
    const long = 'a'.repeat(9000);
    gone(`sshpass -p "Q\n${long}\nb" ssh host`, `sshpass -p [redacted]\n${long}\nb" ssh host`);
    // The first line is never cut.
    gone(`sshpass -p "Q"${long} ssh host\nnext`, 'sshpass -p [redacted]\nnext');
  });

  ok.check('a value whose closing quote is hidden with the rest of the line is hidden from its own start', () => {
    gone('mysql -pQuiet9x ; sshpass -p "ab"Lake77Blue', 'mysql -p[redacted] ; sshpass -p [redacted]');
    gone('sshpass -p "a --password Quiet9x" ssh host', 'sshpass -p [redacted]');
    gone('password = "see --password Quiet9x"', 'password = [redacted]');
    gone("tool --password 'see password=Quiet9x\"' now", 'tool --password [redacted]');
  });

  ok.check('a whole character and every kind of space can join a value', () => {
    gone('password = "abc"\u{10400}Lake77Blue', 'password = [redacted]');
    for (const space of [' ', '\t', '\u00a0', '\u2003']) gone(`DB_PASSWORD=Quiet9x\\${space}Lake77Blue`, 'DB_PASSWORD=[redacted]');
  });

  ok.check('$env:NAME stands for a value only behind a curl user option', () => {
    for (const option of ['-u', '--user', '--proxy-user', '-U']) {
      kept(`curl ${option} $env:NAME https://example.test`);
      kept(`curl ${option} $env:USER:$env:PASS https://example.test`);
      kept(`curl ${option} "demo:$env:PASS" https://example.test`);
    }
    // As the rules before this one hid them, byte for byte.
    assert.equal(run('tool --password $env:NAME').out, 'tool --password [redacted]');
    assert.equal(run('DB_PASSWORD=$env:DB_PASS').out, 'DB_PASSWORD=[redacted]');
    gone('tool --password $env:Quiet9x"Lake77Blue" now', 'tool --password [redacted]');
    gone('sshpass -p $env:NAME ssh a@b', 'sshpass -p [redacted]');
    gone('tool --password $env:NAME now', 'tool --password [redacted]');
  });

  ok.check('further joined values, and a probe for a quote that an older rule hides', () => {
    for (const name of ['client_secret: ', 'DB_PASSWORD=']) gone(`${name}"abc"\u{10400}Lake77Blue`, `${name}[redacted]`);
    gone('password = Quiet9x\\\u00a0Lake77Blue', 'password = [redacted]');
    gone('password = "x token=\'y" z\' now');
    // An open quote over a line end, plain and in records. Inside other encoded text these names have no mark.
    for (let depth = 0, text = 'client_secret: " Quiet9x\nLake77Blue"suffix'; depth <= 3; depth++, text = JSON.stringify({ command: text })) {
      const out = run(depth ? text : `run ${text} ok`).out;
      assert.ok(!/Quiet9x|Lake77/.test(out), `${depth}: ${out}`);
    }
  });

  ok.check('sshpass also takes a password written directly behind -p', () => {
    gone("sshpass -p'Quiet9x'Lake77Blue ssh a@b", 'sshpass -p[redacted]');
    gone("sshpass -p'Quiet9x' ssh a@b", "sshpass -p'[redacted]' ssh a@b");
    gone('sshpass -pQuiet9x ssh a@b', 'sshpass -p[redacted] ssh a@b');
    // -P names the prompt, and these are not passwords.
    for (const text of ['sshpass -p$PASS ssh a@b', 'sshpass -e ssh a@b', 'sshpass -f pw.txt ssh a@b', 'sshpass -Pprompt ssh a@b']) kept(text);
  });

  ok.check('seeded texts of marks, quotes and line ends do not change in a second pass', () => {
    const pieces = ['curl ', ' -u ', 'demo:', ':', 'Quiet77x', '"', "'", "$'", '\\', '\\"', '\\\\\\"', '\n', '\\\n', '^\n', '`\n', ' `', ';', '|',
      '&', ' ', ' ', ')', '(', ',', '$P', '${A}', '$env:', 'password', '--password ', '--token=', 'DB_PASSWORD=', 'API_TOKEN=', 'sshpass -p ',
      '?token=', '{', '}', '":"', '{\\"password\\":\\"', '\\"}', '[redacted]', 'Ab3Synth3ticKey', 'https://u:p7@h/', 'mysql -p', '=', '<x>'];
    // A second pass may change a text only by hiding more of it, and a third pass changes nothing.
    const onlyHidesMore = (before, after) => {
      const parts = after.split(MARK);
      if (parts.length < 2 || !before.startsWith(parts[0]) || !before.endsWith(parts.at(-1))) return false;
      let at = parts[0].length;
      for (const part of parts.slice(1, -1)) {
        const found = before.indexOf(part, at);
        if (found < 0) return false;
        at = found + part.length;
      }
      return at <= before.length - parts.at(-1).length;
    };
    const changed = [];
    const more = [];
    for (let seed = 1; seed <= 7; seed++) {
      let x = seed;
      const random = n => (x = Number((BigInt(x) * 1103515245n + 12345n) % 2147483648n)) % n;
      for (let i = 0; i < 1500; i++) {
        let text = '';
        for (let n = 3 + random(14); n--;) text += pieces[random(pieces.length)];
        const out = run(text).out;
        const again = run(out).out;
        if (again === out) continue;
        (onlyHidesMore(out, again) && run(again).out === again ? more : changed).push(JSON.stringify(text));
      }
    }
    for (const text of more) console.log(`  a second pass hides more: ${text}`);
    console.log(`  seeded texts that a second pass hides more of: ${more.length}`);
    assert.deepEqual(changed, []);
  });

  ok.check('curl commands and quoted fields of many megabytes take linear time', () => {
    for (const part of ["curl '", 'curl "', "curl '\"", 'curl \\"', "curl 'a' ", 'curl \\\n', 'curl ^\n', 'curl -u ', 'curl -u "', "curl -u 'a", 'curl `\n -u',
      'curl \\\\\\"\\\'"', '\\', '\\"', 'a:"', "a:'", 'a:`b:"', '\\"a\\":\\"', 'a:"\\"', "client_secret:'",
      'curl -u a:"b"', "curl -u a:$'", '--password "a"', 'a\\\n', '(password=', ' password="', '--password a"b', '\\\\\\"password\\\\\\":\\\\\\"', '?token=', ' curl -u a:\\\n']) {
      const text = part.repeat(Math.ceil(4_000_000 / part.length));
      for (const input of [text, 'curl ' + text, `curl '${text}`, 'client_secret: "' + text]) {
        const begun = process.cpuUsage();
        run(input);
        assert.ok(cpuMs(begun) < 8000, `${JSON.stringify(input.slice(0, 24))} took ${cpuMs(begun)} ms`);
      }
    }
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

  ok.check('a second password in the same braces is masked, also in quotes', () => {
    gone('{password: maple42x,pwd:"river73abc"}', '{password: [redacted]');
    gone('{password: maple42x,pwd:"ab1"}', '{password: [redacted]');
    // A closing quote does not open a new value.
    gone('Use password: "maple42x pwd:" then "go"', 'Use password: [redacted]');
  });

  ok.check('a folder stays only in an environment listing and in the field cwd or pwd', () => {
    gone('Use pwd: /river73 then go', 'Use pwd: [redacted] then go');
    gone('Use pwd: /some/path then go', 'Use pwd: [redacted] then go');
    gone('Use PWD=/river73 then go', 'Use PWD=[redacted] then go');
    gone('{"note":"Use pwd: /river73 then go"}', '{"note":"Use pwd: [redacted] then go"}');
    for (const text of ['HOME=/home/demo\nPWD=/river73\nOLDPWD=/river74\nSHELL=/bin/sh', 'export PWD="/river73"',
      '{"cwd":"/river73"}', '{"pwd":"/river73"}']) kept(text);
  });

  ok.check('a mark in the text exempts only a value that is exactly the mark', () => {
    gone('Use password: [redacted]river73 then go', 'Use password: [redacted] then go');
    gone('curl -u demo:[redacted]river73 https://example.com', 'curl -u [redacted]');
    gone('Cookie: Maple[redacted]', 'Cookie: [redacted]');
    gone('Authorization: [redacted]maple river boat', 'Authorization: [redacted]');
    for (const text of ['Use password: [redacted] then go', 'Use password: [redacted], then go', 'password: [redacted],',
      'curl -u demo:[redacted] https://example.com', 'https://example.com/?password=[redacted]']) kept(text);
  });

  ok.check('two known values that overlap are masked as one place', () => {
    const counts = {};
    const mask = redactor({ env: { MAPLE_PASSWORD: 'maple42x', RIVER_PASSWORD: '42xriver73' }, counts });
    assert.equal(mask('plain maple42xriver73'), 'plain [redacted]');
    assert.deepEqual(counts, { environment: 1 });
  });

  ok.check('a value that one rule finds does not hide the next secret from another rule', () => {
    gone('curl -H "Cookie: a=1; sid=Fir88Lark" -u demo:river73 https://example.com',
      'curl -H "Cookie: [redacted]" -u demo:[redacted] https://example.com');
    gone('tool --password "API_KEY=abc123/def456 maple42x" run', 'tool --password "[redacted]" run');
    const pem = `-----BEGIN ${word} KEY-----\n${mixed(20)}\n-----END ${word} KEY-----`;
    gone(pem + 'sk-' + key + ' then go', '[redacted] then go');
  });

  // Both versions with one change: each mark leads to the text it replaced. Such a mark has the length
  // and the kind of characters of the real one, so every rule reads it the same way.
  const marked = new Map();
  const tag = /\[[qxz]{8}\]/g;
  const hide = text => {
    const mark = `[${marked.size.toString(3).padStart(8, '0').replace(/\d/g, digit => 'qxz'[digit])}]`;
    marked.set(mark, text);
    return mark;
  };
  const isMark = text => text === MARK || marked.has(text);
  const dropMarks = text => text.replaceAll(MARK, '').replace(tag, '');
  const withPlaces = (file, edits) => {
    let source = require('node:fs').readFileSync(require('node:path').join(__dirname, file), 'utf8');
    for (const [from, to] of edits) {
      assert.ok(source.includes(from), `${file} has no ${from}`);
      source = source.replaceAll(from, () => to);
    }
    const made = {};
    const localRequire = require('node:module').createRequire(require('node:path').join(__dirname, file));
    new Function('module', 'require', 'hide', 'isMark', 'dropMarks', source)(made, localRequire, hide, isMark, dropMarks);
    return { source, redactor: made.exports.redactor };
  };

  // The JSON strings of a text, each with its quotes, and the text around them.
  const jsonParts = text => text.split(/("(?:[^"\\]|\\.)*")/);
  // Where each character of a JSON string stands in that string as written, and where the last one ends.
  const jsonStarts = token => {
    const starts = [];
    let at = 1;
    for (const part of token.slice(1, -1).match(/\\u.{4}|\\.|[^\\]/g) ?? []) {
      starts.push(at);
      at += part.length;
    }
    return [...starts, at];
  };
  const isJson = text => {
    try { JSON.parse(text); } catch { return false; }
    return /^\s*[[{"]/.test(text);
  };

  // The positions of `text` that were replaced in `out`. JSON is followed string by string, also JSON
  // inside a string, so everything around a string that changed has to be there as it was written.
  const placesOf = (text, out, depth = 0) => {
    const places = new Set();
    if (text === out) return places;
    if (!marked.has(out) && depth < 4 && isJson(text)) {
      const now = jsonParts(out);
      let at = 0;
      const parts = jsonParts(text);
      assert.equal(now.length, parts.length, text);
      for (const [n, part] of parts.entries()) {
        if (n % 2 === 0) assert.equal(now[n], part, 'the text around the strings changed: ' + text);
        else if (now[n] !== part) {
          const inner = placesOf(JSON.parse(part), JSON.parse(now[n]), depth + 1);
          assert.ok(inner.size, 'a string without a password was written again: ' + text);
          const starts = jsonStarts(part);
          for (const i of inner) for (let j = starts[i]; j < starts[i + 1]; j++) places.add(at + j);
        }
        at += part.length;
      }
      return places;
    }
    let at = 0;
    const walk = (piece, inside) => {
      for (const part of piece.split(/(\[[qxz]{8}\])/)) {
        if (marked.has(part)) {
          walk(marked.get(part), true);
          continue;
        }
        assert.ok(text.startsWith(part, at), 'the replaced text does not fit: ' + text);
        for (let i = 0; inside && i < part.length; i++) places.add(at + i);
        at += part.length;
      }
    };
    walk(out, false);
    assert.equal(at, text.length, text);
    return places;
  };
  const replaced = (version, text, known) => {
    marked.clear();
    const out = version.redactor({ env: known })(text);
    return { out: out.replace(tag, MARK), places: placesOf(text, out) };
  };

  ok.check('every character that commit c36baf38 masks is masked now', () => {
    const oldPlaces = withPlaces('fixtures/redact-c36baf3.js', [
      ['value !== MARK', '!isMark(value)'],
      ["value.replaceAll(MARK, '')", 'dropMarks(value)'],
      ['password === MARK', 'isMark(password)'],
      ['(quoted ?? bare).startsWith(MARK)', 'isMark((quoted ?? bare).slice(0, 10))'],
      ['text.slice(last, match.index) + MARK', 'text.slice(last, match.index) + hide(text.slice(match.index, end))'],
      ['prefix + MARK + value.slice(trimmed.length)', 'prefix + hide(trimmed) + value.slice(trimmed.length)'],
      ['text.slice(copied, contentStart), MARK', 'text.slice(copied, contentStart), hide(password)'],
      ['? prefix + MARK : match', '? prefix + hide(content) : match'],
      ['? prefix + MARK + quote : match', '? prefix + hide(content) + quote : match'],
      ['return prefix + MARK;', 'return prefix + hide(content);'],
      ['prefix + quote + MARK + quote : match', 'prefix + quote + hide(double ?? single ?? template) + quote : match'],
      ["MARK + (quote || '')", "hide(inner ?? bare) + (quote || '')"],
      ['dashOption.lastIndex) + MARK', 'dashOption.lastIndex) + hide(value)'],
      ['return prefix + quote + MARK + quote;', 'return prefix + quote + hide(password) + quote;'],
      ['quotedUser + MARK', 'quotedUser + hide(quoted)'],
      ['bareUser + MARK', 'bareUser + hide(bare)'],
      ["scheme + MARK + '@'", "scheme + hide(match.slice(scheme.length, match.length - after.length - 1)) + '@'"],
      ['context.known, () =>', 'context.known, match =>'],
      ['return MARK;', 'return hide(match);'],
      ['? MARK : redactValue(original', '? hide(original) : redactValue(original'],
    ]);
    const newPlaces = withPlaces('../lib/hub/redact.js', [
      ['pieces.push(value.slice(last, start), MARK)', 'pieces.push(value.slice(last, start), hide(value.slice(start, end)))'],
      ['redacted = MARK;', 'redacted = hide(original);'],
    ]);
    // The comparison itself: it follows every mark of the old version, and the positions are exact. The
    // four other uses of the word are the constant, the known values, a whole record and the exports.
    assert.equal(oldPlaces.source.match(/\bMARK\b/g).length, 4);
    const span = (from, size) => Array.from({ length: size }, (_, i) => from + i);
    for (const version of [oldPlaces, newPlaces]) {
      assert.deepEqual([...replaced(version, 'DB_PASSWORD=maple42x maple42x', {}).places], span(12, 8));
      assert.deepEqual([...replaced(version, JSON.stringify({ password: 'ma"ple42x' }), {}).places], span(13, 10));
      // The escapes as written: \u0070 is one character of the password and six in the text.
      assert.deepEqual([...replaced(version, '{"n":1.0,"pass\\u0077ord":"ma\\u0070le42x"}', {}).places], span(26, 13));
      // Both values of a key that stands twice.
      assert.deepEqual([...replaced(version, '{"password":"maple42x","password":"river73abc"}', {}).places], [...span(13, 8), ...span(35, 10)]);
    }
    const rows = [...seen];
    for (const text of [...options.map(entry => entry[0]), ...messages.map(entry => entry[1]), ...classic, ...ordinary]) {
      if (text.length <= 300) rows.push([text, env]);
    }
    const made = [];
    const values = ['maple42x', 'Maple42river73', 'maple/river73!Lark', '/river73'];
    for (const name of ['password', 'DB_PASSWORD', 'api_key', 'pwd', '--password']) {
      for (const separator of [': ', '=']) {
        for (const quote of ['', '"', "'"]) {
          for (const neighbour of ['', ' then go', ',pwd:"river73abc"', '; sid=Fir88Lark&token=Fir88Lark42x']) {
            for (const value of values) {
              for (const [open, close] of [['', ''], ['{', '}']]) {
                made.push(open + name + separator + quote + value + quote + neighbour + close);
              }
            }
          }
        }
      }
    }
    // Five names, two separators, three quotes, four neighbours, four values, with and without braces.
    assert.equal(new Set(made).size, 960);
    for (const text of made) rows.push([text, {}], [text, { MAPLE_PASSWORD: 'maple42x', RIVER_PASSWORD: '42xriver73' }]);
    const wrong = [];
    let compared = 0;
    // A second masked key in one object gets a number. The marks here differ, so they get none.
    const unnumbered = out => out.replace(/(\[redacted\][^"]*) \d+"/g, '$1"');
    // The text as it was written: keys that stand twice, numbers that a parser rounds, spaces and escapes.
    const written = ['{"password":"maple42x","password":"river73abc"}', '{"note":"Use password: maple42x","note":"plain"}',
      '{"https://demo:maple42x@example.com":1,"https://demo:maple42x@example.com":2}',
      '{"id":12345678901234567890,"rate":1.0,"far":1e400,"password":"maple42x"}',
      '{"pass\\u0077ord":"maple42x"}', '{"api\\u005fkey":"Fir88\\u004cark42x","n":1}', '{"password":"ma\\u0070le\\/42x","path":"a\\/b"}',
      '{ "note" :\n  "\\u0055se password: map\\u006ce42x\\u002c then \\"go\\"" }',
      JSON.stringify({ arguments: '{"pass\\u0077ord":"maple42x", "password":"ma\\u0070le", "n":1.0}' })];
    for (const text of written) rows.push([text, {}], [text, { MAPLE_PASSWORD: 'maple42x' }]);
    const unique = new Map(rows.map(row => [JSON.stringify(row), row]));
    const checked = new Set([...unique.values()].map(([text]) => text));
    assert.deepEqual(rows.filter(([text]) => !checked.has(text)).map(([text]) => text), [], 'compared as written');
    for (const [text, known] of unique.values()) {
      const old = replaced(oldPlaces, text, known);
      const now = replaced(newPlaces, text, known);
      assert.equal(unnumbered(old.out), unnumbered(oldRedactor({ env: known })(text)));
      assert.equal(unnumbered(now.out), unnumbered(redactor({ env: known })(text)));
      if (!old.places.size) continue;
      compared++;
      // A value that is exactly the mark stays, with the punctuation after it.
      for (const mark of text.matchAll(/\[redacted\][,.;)\]}]*/g)) {
        for (let i = 0; i < mark[0].length; i++) old.places.delete(mark.index + i);
      }
      const shown = [...old.places].filter(i => !now.places.has(i));
      if (shown.length) wrong.push(`${text} -> ${now.out} (before: ${old.out}, shown again: ${shown})`);
    }
    assert.ok(compared > 300, 'only ' + compared + ' texts were compared');
    assert.deepEqual(wrong, []);
  });
};
