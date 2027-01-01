'use strict';

const { aliasNames, words } = require('./aliases');
const { timestamp, chatsId } = require('./store');

const messageSource = `
  JOIN conversation_segments s ON s.id = m.segment_id
  JOIN provider_accounts a ON a.id = s.provider_account_id
  JOIN conversations c ON c.id = s.conversation_id
  ${require('./quarantine').sourceRevision}
`;

const historyGrant = project => `EXISTS (
  SELECT 1 FROM access_grants g WHERE g.provider_account_id = ? AND g.project_id IS ${project}
)`;

const sharedMessageFor = alias => `NOT EXISTS (SELECT 1 FROM local_only_messages l WHERE l.message_id = ${alias}.id)`;
const sharedMessage = sharedMessageFor('m');

// spar plan's planner turns are recorded with kind 'plan'. Recall leaves them out.
const notPlanTurn = `NOT EXISTS (SELECT 1 FROM matches pm WHERE pm.id = c.id
  AND CASE WHEN json_valid(pm.raw_json) THEN json_extract(pm.raw_json, '$.kind') END = 'plan')`;

// The receiving hub assigns its own account IDs. The OAuth ID travels in
// the stable sync label. Only display a fixed name and a validated suffix.
const remoteApp = `(a.provider = 'remote' AND length(a.label) = 60
  AND substr(a.label, 1, 12) = 'spar_client_' AND substr(a.label, 13) NOT GLOB '*[^0-9a-f]*'
  AND s.native_title IN ('Gemini', 'ChatGPT', 'Claude', 'Remote'))`;
const chatProvider = `CASE WHEN ${remoteApp} THEN lower(s.native_title) ELSE a.provider END`;
const chatLabel = `CASE WHEN ${remoteApp} THEN s.native_title || ' (remote …' || substr(a.label, -8) || ')' ELSE a.label END`;
const chatIdentity = `${chatProvider} AS provider, ${chatLabel} AS account_label`;

const baseProvenance = (nativeTitle = 's.native_title') => `
  ${chatIdentity}, a.id AS account_id, s.id AS segment_id,
  s.native_id AS native_conversation_id, ${nativeTitle} AS native_title, s.imported_from,
  m.native_id AS native_message_id, m.created_at AS message_timestamp
`;
const provenance = nativeTitle => `${baseProvenance(nativeTitle)},
  CASE WHEN (SELECT source FROM history_trust WHERE message_id = m.id) = 'spar-run' THEN 'spar-run'
    ELSE ${require('./quarantine').source} END AS source,
  coalesce((SELECT trust FROM history_trust WHERE message_id = m.id), 'quarantined') AS trust
`;

// Text copied from attached and match files is for the owner's own search. Remote connections read
// the same conversations without it.
const withoutArtifactsFor = alias => `AND (s.imported_from IS NOT 'spar-match' OR coalesce(${alias}.native_id, '') NOT LIKE 'artifact:%')`;
const withoutArtifacts = withoutArtifactsFor('m');
const sharedHistoryFor = alias => sharedMessageFor(alias) + ' ' + withoutArtifactsFor(alias);
const sharedHistory = sharedHistoryFor('m');

function filters(options, table) {
  const where = [];
  const params = [];
  for (const [column, key, op, convert] of [
    ['p.name', 'project', '='], [chatProvider, 'provider', '='],
    ['a.id', 'accountId', '='],
    [table + '.created_at', 'since', '>=', timestamp], [table + '.created_at', 'until', '<=', timestamp]
  ]) {
    if (options[key] === undefined) continue;
    where.push(`${column} ${op} ?`);
    params.push(convert ? convert(options[key]) : options[key]);
  }
  if (options.account !== undefined) {
    where.push(`? IN (a.label, ${chatLabel})`);
    params.push(options.account);
  }
  const limit = options.limit ?? 10;
  if (!Number.isSafeInteger(limit) || limit < 1) throw new Error('Limit must be a positive integer.');
  return { where: where.length ? ' AND ' + where.join(' AND ') : '', params, limit: Math.min(limit, maxLimit), offset: options.offset ?? 0 };
}

const quote = value => '"' + value.replaceAll('"', '""') + '"';
// One search returns at most this many rows, whatever limit the caller asks for.
const maxLimit = 100;
const maxWords = 16;
const maxVocabularyCandidates = 64;
const maxPrefixesPerWord = 8;
// Rank order: literal full phrase, then the longest run of neighbouring query words found as a
// phrase (corrected spellings count), then all literal words, then word coverage.
const phraseScore = 1e8;
const runScore = 1e6;
const exactScore = 5e5;
const coverageScore = 1000;
// Each word joins phrase pairs in at most this many spellings, itself included.
const maxPairForms = 4;
// A short word in at most this many documents may be a typo of a word ten times as common.
const rareDocs = 50;
const commonRatio = 10;
const alphabet = 'abcdefghijklmnopqrstuvwxyz';
const vocabularyEnd = '\u{10FFFF}';
// Each half of a split word has at least this many letters. Splits count as a name only when both
// halves have at least nameSplit letters, so "bluelake" is a name and "cannot" is not.
const minSplit = 3;
const nameSplit = 4;
// Visible-document counts used to order spellings stop here.
const visibleCap = rareDocs * commonRatio;
// The name check counts the typed form up to this many results. Counts stopped at visibleCap would tie
// for common words such as "filename" and "file name". A typed form at this cap is an ordinary word.
const nameCap = 100000;
// One query checks at most this many prefix completions against the reader's grants, across all words.
const maxPrefixProbes = 1024;
// Prefix completions come from this many vocabulary terms after the prefix, most common first. Each
// is checked against the reader's grants until maxPrefixesPerWord visible ones are found, so hidden
// words never crowd out a visible one.
const prefixWindow = 512;
// Common English words. They still count in phrases, neighbouring pairs and all-words matches, but
// never find a message on their own, and get no spelling changes or completions.
const stopWords = new Set(`a about after all also am an and any are as at be because been but by can could
  did do does for from had has have he her him his how i if in into is it its just me my no not of on
  or our she should so than that the their them then there these they this those to too up us was we were what
  when where which who whom why will with would you your`.split(/\s+/));

function* typos(word) {
  for (let i = 0; i <= word.length; i++) {
    const before = word.slice(0, i);
    const after = word.slice(i);
    if (after && word.length >= 4) yield before + after.slice(1);
    for (const letter of alphabet) {
      yield before + letter + after;
      if (word.length >= 4 && after && after[0] !== letter) yield before + letter + after.slice(1);
    }
  }
}

function oneEdit(left, right) {
  if (left.length > right.length) return oneEdit(right, left);
  if (right.length - left.length > 1) return false;
  let index = 0;
  while (index < left.length && left[index] === right[index]) index++;
  return right.length > left.length
    ? left.slice(index) === right.slice(index + 1)
    : left.slice(index + 1) === right.slice(index + 1);
}

// Joined and split forms the reader can see. The vocabulary covers the whole hub, so each form is
// checked with a probe limited to the reader's grants and this search's filters.
function shapes(terms, visible, fixed) {
  const result = [];
  for (const [index, term] of terms.entries()) {
    if (term.length > 32 || fixed.has(term)) continue;
    const letters = Array.from(term);
    for (let i = minSplit; i <= letters.length - minSplit; i++) {
      const value = letters.slice(0, i).join('') + ' ' + letters.slice(i).join('');
      if (visible(quote(value))) result.push({ value, terms: [term], kind: 'split' });
    }
    const next = terms[index + 1];
    if (next !== undefined && !fixed.has(next) && visible(quote(term + next))) {
      result.push({ value: term + next, terms: [term, next], kind: 'join' });
    }
  }
  return result;
}

function alternatives(db, table, terms, visible, fixed, found) {
  const lookup = db.prepare(`SELECT doc FROM ${table}_vocab WHERE term = ?`);
  // A bounded run of terms after the prefix, most common first.
  const prefixes = db.prepare(`SELECT term FROM (
    SELECT term, doc FROM ${table}_vocab WHERE term > ? AND term < ? ORDER BY term LIMIT ${prefixWindow}
  ) ORDER BY doc DESC, term`);
  // Documents the reader can see, up to visibleCap.
  const visibleDocs = term => visible(quote(term), visibleCap);
  const nearby = db.prepare(`
    SELECT term, doc FROM (
      SELECT term, doc FROM ${table}_vocab WHERE term >= ? AND term < ? ORDER BY term LIMIT 256
    ) WHERE length(term) BETWEEN ? AND ?
  `);
  const result = [];
  const seen = new Map();
  const add = (value, terms, preferred = false, kind = 'prefix') => {
    const key = JSON.stringify([value, terms]);
    const existing = seen.get(key);
    if (existing) {
      existing.preferred ||= preferred;
      return;
    }
    if (result.length === maxVocabularyCandidates) return;
    const candidate = { value, terms, preferred, kind };
    seen.set(key, candidate);
    result.push(candidate);
  };
  // One-edit spellings the reader can see, most common in the reader's results first.
  const corrections = term => {
    const candidates = new Map();
    const tried = new Set([term]);
    const check = candidate => {
      if (tried.has(candidate)) return;
      tried.add(candidate);
      const docs = visibleDocs(candidate);
      if (docs) candidates.set(candidate, docs);
    };
    const minLength = term.length === 3 ? 4 : term.length - 1;
    // Two windows: words sharing the first two letters, and words sharing the first three.
    for (const prefix of term.length >= 4 ? [term.slice(0, 2), term.slice(0, 3)] : [term.slice(0, 2)]) {
      for (const row of nearby.all(prefix, prefix + vocabularyEnd, minLength, term.length + 1)) {
        if (oneEdit(term, row.term)) check(row.term);
      }
    }
    // Exact probes cover edits to the leading letters and candidates beyond the range cap.
    if (/^[a-z]+$/.test(term)) {
      for (const candidate of new Set(typos(term))) {
        if (!tried.has(candidate) && lookup.get(candidate)) check(candidate);
      }
    }
    return [...candidates].sort(([a, aDoc], [b, bDoc]) => bDoc - aDoc || a.localeCompare(b));
  };
  // Extra spellings each word may take inside a phrase with its neighbour.
  const forms = new Map();
  let prefixProbes = maxPrefixProbes;

  // Give joined and split forms room before spelling and prefix candidates.
  for (const item of found) add(item.value, item.terms, false, item.kind);
  for (const term of new Set(terms)) {
    if (fixed.has(term)) {
      forms.set(term, []);
      continue;
    }
    const checked = term.length >= 3 && term.length <= 32;
    const own = checked ? visibleDocs(term) : 0;
    const splits = result.filter(item => item.kind === 'split' && item.terms[0] === term).map(item => item.value);
    let extra = splits;
    if (result.length < maxVocabularyCandidates) {
      const completions = [];
      for (const { term: candidate } of prefixes.all(term, term + vocabularyEnd)) {
        if (completions.length === maxPrefixesPerWord || prefixProbes === 0) break;
        prefixProbes--;
        if (visible(quote(candidate))) completions.push(candidate);
      }
      completions.forEach(candidate => add(candidate, [term]));
      // A missing three-letter word may gain a letter, as in Lak -> Lake.
      if (checked && !own) {
        const sorted = corrections(term).map(([candidate]) => candidate);
        sorted.forEach((candidate, index) => add(candidate, [term], index === 0, 'typo'));
        extra = [...sorted, ...completions, ...splits];
      }
    }
    // A short word the hub holds only a few times may still be a typo, as in Lak next to Blue.
    // Its common spellings only count where they form a phrase with a neighbouring query word.
    if (own && terms.length > 1 && term.length >= 3 && term.length <= 4 && own <= rareDocs) {
      const common = corrections(term).filter(([, doc]) => doc >= own * commonRatio).map(([candidate]) => candidate);
      extra = [...common, ...splits];
    }
    forms.set(term, [...new Set(extra)].slice(0, maxPairForms - 1));
  }
  return { expanded: result, forms };
}

const chatSource = `CASE WHEN coalesce(s.imported_from, '') NOT IN ('spar-match', 'claude-code', 'codex', 'gemini-cli')
  AND lower(a.provider) IN ('claude', 'chatgpt', 'gemini', 'claude-chat', 'gemini-app')
  AND (lower(a.provider) <> 'gemini' OR lower(coalesce(s.imported_from, '')) NOT LIKE '%.db')
  THEN 1 ELSE 0 END`;

// FTS5 syntax. A colon counts only after the one real column name, and a caret only at the start of
// a word, so "Re: Blue Lake", "10:30", links and "x^2" stay plain words.
const explicitSyntax = text => /["*(){}]|(?:^|[\s(])\^|\b(?:AND|OR|NOT|NEAR)\b/.test(text) ||
  /(?:^|[^\p{L}\p{N}_])content\s*:/iu.test(text);

// Errors from parsing an FTS5 query, as opposed to a missing table or a busy database.
const syntaxError = err => err?.code === 'ERR_SQLITE_ERROR' &&
  /fts5|no such column|unknown special query|unterminated string/i.test(String(err.message));

// Two neighbouring capitalized words, neither a stop word, as in "Blue Lake". "Where is Paris",
// "Did I" and "Should I" are not names.
const capitalPair = text => {
  for (const [, left, right] of text.matchAll(/(?<![\p{L}\p{M}\p{N}])(\p{Lu}[\p{L}\p{M}\p{N}]*)\s+(?=(\p{Lu}[\p{L}\p{M}\p{N}]*))/gu)) {
    if (!stopWords.has(left.toLowerCase()) && !stopWords.has(right.toLowerCase())) return true;
  }
  return false;
};

// The message rows a reader may read are worked out once, into a temp table, and every count and page
// query starts from it. Asking the rule again for each match took half a minute on a large hub, where
// few matches are readable. A readable row is released, or is the reader's own app chat (own: that
// account), so only those are asked. rule holds the rest of the condition; run gets the table's name.
// The rows are found through messages_readable, which holds every column of a message that the rules and
// the brief ask for. Reading the table instead reads each message whole, since created_at stands behind
// its content. A hub that no writer has given the index yet answers the same, only slower.
// Tests turn it off to compare: searches then repeat the rule in every query, as before, and the brief
// asks every message.
// Above readableLimit rows that copy takes longer than a search may,
// so the rule is asked per match.
const settings = { readableFirst: true, readableLimit: 100000 };
function readableRows(db, { own = null, shared = false, rule, params = [] }, run) {
  const table = 'temp.search_readable';
  // A read-only connection may write its temp tables only while query_only is off.
  const write = sql => {
    const locked = db.prepare('PRAGMA query_only').get().query_only;
    if (locked) db.exec('PRAGMA query_only = OFF');
    try { return sql(); } finally { if (locked) db.exec('PRAGMA query_only = ON'); }
  };
  const has = (kind, name, schema) =>
    Boolean(db.prepare(`SELECT 1 FROM ${schema}.sqlite_schema WHERE type = '${kind}' AND name = ?`).get(name));
  const by = name => has('index', name, 'main') ? `INDEXED BY ${name}` : '';
  // The recall server's view of messages holds released rows only, so it gets no others here either. Its
  // view of conversations asks each chat for a row this reader may see, by reading messages. Under shared
  // rules every row here is such a row, so the chats themselves are joined.
  const pinned = has('view', 'messages', 'temp');
  const ownRows = own !== null && !pinned;
  const source = pinned && shared && settings.readableFirst ? messageSource.replace('JOIN conversations c', 'JOIN main.conversations c') : messageSource;
  // m is reached once, by id, and only for columns that messages_readable holds.
  const candidates = !settings.readableFirst ? 'messages m' : `(
      SELECT h.message_id AS id FROM main.history_trust h WHERE h.trust = 'released'
      ${ownRows ? `UNION SELECT o.id FROM main.conversation_segments p CROSS JOIN main.messages o ${by('history_activity')}
        ON o.segment_id = p.id WHERE p.provider_account_id = ? AND p.imported_from = 'spar-app'` : ''}
    ) readable CROSS JOIN main.messages m ${by('messages_readable')} ON m.id = readable.id`;
  write(() => db.exec(`CREATE TABLE ${table}
    (rowid INTEGER PRIMARY KEY, created_at TEXT, id TEXT, chat INTEGER, segment_id TEXT, role TEXT)`));
  try {
    write(() => db.prepare(`INSERT INTO ${table}
      SELECT m.rowid, m.created_at, m.id, ${chatSource}, m.segment_id, m.role FROM ${candidates}
      ${source.replace(/^  JOIN/gm, '  CROSS JOIN')}
      LEFT JOIN projects p ON p.id = c.project_id
      WHERE ${rule}`).run(...(ownRows && settings.readableFirst ? [own] : []), ...params));
    return run(table);
  } finally { write(() => db.exec(`DROP TABLE ${table}`)); }
}

// Search results carry more: whether results follow this page. Nothing counts them all, because the
// count over the joins takes seconds on a large hub.
const withMore = (rows, more) => Object.defineProperty(rows, 'more', { value: more });

function logSearch(table, count, queryLength, started) {
  if (process.env.SPAR_SEARCH_DEBUG === '1') {
    console.error(`spar search ${table} ${count ? 'count' : 'results'}: ${(performance.now() - started).toFixed(1)} ms (query_length=${queryLength})`);
  }
}

// rows: the table from readableRows, when the reader's rows were worked out first.
function match(db, table, columns, selection, query, params, options, rows = null, plain = false, walk = null) {
  const started = performance.now();
  if (typeof query !== 'string' || !query.trim()) throw new Error('Enter a search query.');
  const trimmed = query.trim();
  const explicit = !plain && explicitSyntax(trimmed);
  const terms = words(trimmed);
  if (!terms.length && !explicit) return options.count ? 0 : withMore([], false);
  const unique = [...new Set(terms)];
  const phrase = quote(trimmed);
  const exact = explicit ? trimmed : unique.map(quote).join(' AND ');
  const aliases = explicit ? [] : aliasNames(db, terms.join(' ')).map(quote);
  const canExpand = !explicit && terms.length <= maxWords;
  const ftsTable = table + '_fts';
  // Stop words never find a result on their own.
  const fixed = new Set(unique.filter(term => stopWords.has(term)));
  const content = unique.filter(term => !fixed.has(term));
  // Where results are found: the whole selection, or only the rows already known to be readable.
  const found_in = rows ? `CROSS JOIN ${rows} r ON r.rowid = ${ftsTable}.rowid WHERE ${ftsTable} MATCH ?` : selection;
  const foundParams = rows ? [] : params;
  const chat = rows ? 'r.chat' : chatSource;
  // Results this reader can see for an FTS expression, up to cap, using the same grants and filters as
  // the search. Vocabulary candidates and the expansion guard go through here.
  const probes = {};
  const visible = (expression, cap = 1, chatsOnly = false) => {
    probes[chatsOnly] ??= db.prepare(`SELECT count(*) AS n FROM (
      SELECT 1 FROM ${ftsTable} ${found_in} ${chatsOnly ? `AND (${chat}) = 1` : ''} LIMIT ?
    )`);
    return probes[chatsOnly].get(expression, ...foundParams, cap).n;
  };
  try {
    const found = canExpand ? shapes(terms, visible, fixed) : [];
    // A split form with two halves of at least four letters, as in "bluelake", counts as a name only
    // when the reader's results hold it at least as often as the typed word. "filename" in a coding hub
    // is an ordinary word, not a split "file name". The typed word is counted up to nameCap and the
    // split form only as far as that count, so two common forms never tie at a cap. Joined forms never
    // make a name: "front end" next to a more common "frontend" is an ordinary word.
    const nameShape = item => {
      if (item.kind !== 'split' || !item.value.split(' ').every(half => Array.from(half).length >= nameSplit)) return false;
      const typed = visible(quote(item.terms[0]), nameCap);
      return typed < nameCap && visible(quote(item.value), typed) >= typed;
    };
    // Names: a verified alias, two neighbouring capitalized words, or a name shape. Chats rank first
    // among results that hold the name.
    const name = !explicit && (aliases.length > 0 || capitalPair(trimmed) || found.some(nameShape));
    // Expand only when the literal search leaves the first page short. For names, chats come first,
    // so the check counts chats that hold the literal name.
    const expand = canExpand && visible(name ? phrase : exact, options.limit, name) < options.limit;
    const { expanded, forms } = expand
      ? alternatives(db, table, terms, visible, fixed, found)
      : { expanded: [], forms: new Map() };
    const variants = [...new Set(expanded.map(({ value }) => quote(value)))];
    const base = explicit ? [exact] : expand && content.length ? content.map(quote) : [`(${exact})`];
    const fts = [...new Set([...base, ...variants, ...aliases])].join(' OR ');
    if (options.count) {
      return db.prepare(`SELECT count(*) AS total FROM ${ftsTable} ${found_in}`).get(fts, ...foundParams).total;
    }

    const postingParams = [];
    let cte = '';
    let score = terms.length > 1 && (!explicit || /^"[^"]+"$/.test(trimmed)) ? phraseScore : exactScore;
    let join = '';
    let kind = score === phraseScore ? "'phrase'" : "'exact'";
    if (!explicit) {
      // Each posting contributes a bit per query word or per neighbouring pair. Aggregate by rowid
      // before loading excerpts.
      const posting = (query, literal, coverage, preferred = 0, tier = 0, pairs = 0, corrected = 0) => {
        postingParams.push(query);
        return `SELECT rowid, ${literal} AS literal, ${coverage} AS coverage,
          ${preferred} AS preferred, ${tier} AS tier, ${pairs} AS pairs, ${corrected} AS corrected
          FROM ${ftsTable} WHERE ${ftsTable} MATCH ?${rows ? ` AND +rowid IN (SELECT rowid FROM ${rows})` : ''}`;
      };
      const postings = [];
      if (expand) {
        unique.forEach((term, index) => {
          const flag = 2 ** index;
          // A stop word only scores results that something else found.
          postings.push(posting(fixed.has(term) ? `${quote(term)} AND (${fts})` : quote(term), flag, flag));
          const matches = expanded.filter(item => item.terms.includes(term));
          if (matches.length) postings.push(posting(matches.map(item => quote(item.value)).join(' OR '), 0, flag));
        });
        const preferred = expanded.filter(item => item.preferred).map(item => quote(item.value));
        if (preferred.length) postings.push(posting(preferred.join(' OR '), 0, 0, 1));
        // Neighbouring words as a phrase, literal or with a corrected, joined or split spelling.
        for (let i = 0; i + 1 < terms.length; i++) {
          const [left, right] = [terms[i], terms[i + 1]];
          // Two stop words side by side, such as "about the", say nothing about the topic.
          if (fixed.has(left) && fixed.has(right)) continue;
          const flag = 2 ** i;
          postings.push(posting(quote(left + ' ' + right), 0, 0, 0, 0, flag));
          const fuzzyPairs = new Set();
          for (const a of [left, ...forms.get(left)]) {
            for (const b of [right, ...forms.get(right)]) {
              if (a !== left || b !== right) fuzzyPairs.add(quote(a + ' ' + b));
            }
          }
          for (const item of expanded) {
            if (item.kind === 'join' && item.terms[0] === left && item.terms[1] === right) fuzzyPairs.add(quote(item.value));
          }
          if (fuzzyPairs.size) postings.push(posting([...fuzzyPairs].join(' OR '), 0, 0, 0, 0, flag, 1));
        }
      } else {
        postings.push(posting(exact, 0, 0, 0, exactScore));
      }
      if (terms.length > 1) postings.push(posting(phrase, 0, 0, 0, phraseScore));
      if (aliases.length) postings.push(posting(aliases.join(' OR '), 0, 0, 0, unique.length));
      cte = `WITH hits AS (${postings.join(' UNION ALL ')}), scores AS MATERIALIZED (
        SELECT rowid, sum(DISTINCT literal) AS literal, sum(DISTINCT coverage) AS coverage,
          max(preferred) AS preferred, max(tier) AS tier, sum(DISTINCT pairs) AS pairs,
          max(corrected) AS corrected FROM hits GROUP BY rowid
      )`;
      const all = 2 ** unique.length - 1;
      db.function('spar_search_score', (literal, coverage, preferred, tier, pairs, source) => {
        const count = mask => {
          let size = 0;
          for (; mask; mask &= mask - 1) size++;
          return size;
        };
        // Longest chain of neighbouring pairs, in words. "Blue Lake" next to each other beats
        // "blue" and "lake" far apart, and corrected "Blue Lake Granite" beats a plain "granite".
        let chain = 0;
        let longest = 0;
        // The longest run that holds at least two words that are not stop words, so "the blue" in
        // "the blue part" does not count as holding "The Blue Lake".
        let named = 0;
        for (let i = 0; i + 1 < terms.length; i++) {
          chain = pairs & 2 ** i ? chain + 1 : 0;
          longest = Math.max(longest, chain);
          if (chain) {
            const words = terms.slice(i - chain + 1, i + 2);
            if (words.filter(term => !fixed.has(term)).length >= 2) named = Math.max(named, chain + 1);
          }
        }
        const run = longest ? longest + 1 : 0;
        let score = tier;
        if (tier !== phraseScore && tier !== exactScore) {
          // Corrected, joined and split words and alias names count toward coverage. Literal words
          // break ties.
          score = run * runScore + (literal === all ? exactScore : 0) +
            Math.max(tier, count(coverage)) * coverageScore + count(literal) * 2 + preferred;
        }
        // Tiers: literal phrase, neighbouring words, all words, the rest. The source only breaks
        // ties inside a tier, except for names: a chat that holds the name comes before coding
        // sessions and match transcripts that do. For a name of several words, holding it means the
        // literal phrase, a verified alias, or a run of neighbouring words (corrected spellings
        // count) covering all words but one, with at least two that are not stop words. Scattered
        // words do not count. A one-word name, such as "bluelake", counts in any spelling.
        const band = score >= phraseScore ? 3 : score >= runScore ? 2 : score >= exactScore ? 1 : 0;
        const alias = tier > 0 && tier < exactScore;
        const holds = terms.length > 1
          ? band === 3 || alias || named >= Math.max(2, terms.length - 1)
          : band > 0 || Math.max(tier, count(coverage)) >= unique.length;
        const strong = name && holds ? 1 : 0;
        return strong * 8e11 + strong * source * 4e11 + band * 1e10 + source * 5e9 + score;
      });
      score = `spar_search_score(scores.literal, scores.coverage, scores.preferred, scores.tier, scores.pairs,
        ${name ? chat : '0'})`;
      kind = `CASE WHEN scores.tier = ${phraseScore} THEN 'phrase'
        WHEN scores.tier = ${exactScore} OR scores.literal = ${all} THEN 'exact'
        WHEN scores.coverage <> scores.literal OR scores.tier > 0 OR scores.corrected THEN 'fuzzy'
        ELSE 'partial' END`;
      join = `CROSS JOIN scores ON scores.rowid = ${ftsTable}.rowid`;
    }
    const source = rows ? 'r' : table === 'messages' ? 'm' : 'e';
    const dateColumn = source + '.created_at';
    const idColumn = source + '.id';
    const sort = 'search_score DESC, search_rank, search_date DESC, search_id';
    let hits;
    if (walk && !name) {
      const offset = Math.max(0, options.offset);
      hits = inSnapshot(db, () => {
        // Common words match a great part of a large history. The word index ranks them alone; the reader's rule is asked from the best one down.
        const ranked = db.prepare(`${cte} SELECT CAST(${ftsTable}.rowid AS TEXT) AS rid, -(${score}) AS tier, rank AS score, ${kind} AS search_match FROM ${ftsTable} ${join} WHERE ${ftsTable} MATCH ? ORDER BY tier, score`);
        const allowed = db.prepare(walk.check);
        const page = walkRanked(ranked, [...postingParams, fts], rid => { const row = allowed.get(rid, ...walk.params); return row && { ...row, rid }; }, offset + options.limit + 1).slice(offset);
        const read = db.prepare(`WITH page AS MATERIALIZED (SELECT key AS place, CAST(json_extract(value, '$[0]') AS INTEGER) AS search_rowid, json_extract(value, '$[1]') AS search_match FROM json_each(?))
      SELECT ${columns}, page.search_match, snippet(${ftsTable}, 0, '', '', '', 24) AS excerpt
      FROM page CROSS JOIN ${ftsTable} ON ${ftsTable}.rowid = page.search_rowid ${selection} ORDER BY page.place`);
        return read.all(JSON.stringify(page.map(row => [row.rid, row.search_match])), fts, ...params);
      });
    } else {
      hits = db.prepare(`
        ${cte || 'WITH'}${cte ? ',' : ''} page AS MATERIALIZED (
          SELECT ${ftsTable}.rowid AS search_rowid, ${score} AS search_score, ${kind} AS search_match,
            rank AS search_rank,
            ${dateColumn} AS search_date, ${idColumn} AS search_id
          FROM ${ftsTable} ${join} ${found_in}
          ORDER BY ${sort} LIMIT ? OFFSET ?
        )
        SELECT ${columns}, page.search_match, snippet(${ftsTable}, 0, '', '', '', 24) AS excerpt
        FROM page CROSS JOIN ${ftsTable} ON ${ftsTable}.rowid = page.search_rowid
        ${selection}
        ORDER BY ${sort}
      `).all(...postingParams, fts, ...foundParams, options.limit + 1, options.offset, fts, ...params);
    }
    const result = hits.slice(0, options.limit).map(({ search_match: match, ...row }) => ({ ...row, match }));
    return withMore(result, hits.length > options.limit);
  } catch (err) {
    // Only FTS5 syntax errors are the query's fault. Text that only looked like syntax, such as
    // "a^b", runs again as plain words.
    if (explicit && syntaxError(err)) {
      if (terms.length) return match(db, table, columns, selection, query, params, options, rows, true, walk);
      throw new Error('Invalid FTS5 search query.', { cause: err });
    }
    throw err;
  } finally {
    logSearch(table, options.count, trimmed.length, started);
  }
}

function historyScope(db, accountId, project) {
  // CLI recall also uses the restricted tool set, but its account can have a Chats grant.
  const remote = db.prepare('SELECT provider FROM provider_accounts WHERE id = ?')
    .get(accountId)?.provider === 'remote';
  return {
    remote,
    sql: historyGrant(project) + (remote ? ` AND ${project} IS NOT ?` : ''),
    params: remote ? [accountId, chatsId] : [accountId]
  };
}

// The hint beside an empty list for a connection with no history grant. It names and counts nothing.
const noProjectHint = 'this connection may not read any project; the owner can allow it';
// A remote connection never reads Chats, so a grant on it alone does not count.
function readsNoProject(db, accountId) {
  const remote = db.prepare('SELECT provider FROM provider_accounts WHERE id = ?').get(accountId)?.provider === 'remote';
  return !db.prepare(`SELECT 1 FROM access_grants WHERE provider_account_id = ?${remote ? ' AND project_id IS NOT ?' : ''} LIMIT 1`)
    .get(accountId, ...(remote ? [chatsId] : []));
}

// The message rows one history search may return. searchMessages builds with it and visibleNow asks it
// again after a search that ran apart. Binds params in the order of sql.
function messageRules(db, accountId, options) {
  const q = require('./quarantine');
  const grant = historyScope(db, accountId, 'c.project_id');
  const own = Boolean(options.releasedOnly && options.ownChats);
  const readable = `${q.readerMessage(options.excludeLocalOnly, own)} AND ${q.visibleText}`;
  return { params: [...grant.params, ...(own ? [accountId] : [])], sql: `${grant.sql}
    ${options.releasedOnly ? 'AND ' + readable : ''}
    ${options.artifacts === false && !options.excludeLocalOnly ? withoutArtifacts : ''}
    ${!options.releasedOnly && options.excludeLocalOnly ? 'AND ' + sharedHistory : ''}
    ${options.excludePlans ? 'AND ' + notPlanTurn : ''}` };
}
const memoryRules = `(? = 0 OR e.status = 'verified') AND (e.scope <> 'agent' OR e.owner_account_id = ?) AND ${historyGrant('e.project_id')}`;

// The bridge checks a page at a time. Local searches use the same predicates one hit at a time.
function visibility(db, accountId, name, { remote, excludePlans, ownChats }) {
  if (name === 'spar_search_history') {
    const rules = messageRules(db, accountId, { releasedOnly: true, ownChats, artifacts: !remote, excludeLocalOnly: remote, excludePlans });
    return { joins: messageSource, where: rules.sql, params: rules.params };
  }
  // A memory entry stays readable without its history. Its chat and source message do not.
  const grant = historyScope(db, accountId, 'c.project_id');
  return { joins: memoryLinks(grant, remote), where: memoryRules,
    params: [...grant.params, ...grant.params, Number(remote), accountId, accountId] };
}

// Whether every hit is still visible to this reader, asked by key after a search that ran apart.
function visibleNow(db, accountId, name, items, options) {
  const { joins, where, params } = visibility(db, accountId, name, options);
  if (name === 'spar_search_history') {
    const check = db.prepare(`SELECT 1 FROM messages m ${joins} WHERE m.id = ? AND ${where}`);
    return items.every(item => check.get(item.message_id, ...params));
  }
  const check = db.prepare(`SELECT m.id AS source_message_id, c.id AS conversation_id FROM memory_entries e
    ${joins} WHERE e.id = $id AND ${where}`);
  return items.every(item => {
    const now = check.get({ $id: item.memory_id }, ...params);
    return now && [['source_message_id', item.source_message_id], ['conversation_id', item.conversation_id]]
      .every(([key, shown]) => shown == null || now[key] === shown);
  });
}

function heldCount(count) {
  return count ? { held_attachments: count } : {};
}

function fewTrustRows(db) {
  // Counts every trust row: no index knows the released ones, and there are never more of them than rows.
  return db.prepare(`SELECT count(*) AS n FROM (SELECT 1 FROM main.history_trust LIMIT ?)`).get(settings.readableLimit + 1).n <= settings.readableLimit;
}

 // One snapshot for several reads, also inside a transaction that is already open.
function inSnapshot(db, read) {
  db.exec('SAVEPOINT search_page');
  try { return read(); } finally { db.exec('RELEASE search_page'); }
}

// Walks matches from the best one down and asks for each whether this reader may have it, until enough
// are found. The last tie is read to its end, so the order among equal ones is that of a full search.
function walkRanked(candidates, params, eligible, need) {
  const bytes = (a, b) => Buffer.compare(Buffer.from(String(a)), Buffer.from(String(b)));
  const byRank = (a, b) => a.tier - b.tier || a.score - b.score || bytes(b.created_at, a.created_at) || bytes(a.id, b.id);
  const found = [];
  for (const { rid, tier = 0, score, ...more } of candidates.iterate(...params)) {
    const last = found.at(-1);
    if (found.length >= need && last && (tier !== last.tier || score !== last.score)) break;
    const row = eligible(rid);
    if (row) found.push({ ...row, ...more, tier, score });
    if (found.length > 2 * need + 1000) {
      found.sort(byRank);
      found.length = need;
    }
  }
  return found.sort(byRank).slice(0, need);
}

function searchMessages(db, askingAccountId, query, options = {}) {
  const { where, params, limit, offset } = filters(options, 'm');
  const q = require('./quarantine');
  const attachments = options.includeAttachments === false ? null : db.prepare(`SELECT attachments.id, name, kind, status, note,
    CASE WHEN ${q.heldAttachment()} THEN 'quarantined' ELSE 'released' END AS trust FROM attachments
    JOIN messages m ON m.id = attachments.message_id
    LEFT JOIN attachment_trust t ON t.attachment_id = attachments.id WHERE attachments.message_id = ?
    ${options.releasedOnly ? 'AND NOT ' + q.heldAttachment() : ''} ORDER BY attachments.rowid`);
  const own = Boolean(options.releasedOnly && options.ownChats);
  const rules = messageRules(db, askingAccountId, options);
  const walk = options.releasedOnly && settings.readableFirst ? { check: `SELECT m.id, m.created_at FROM messages m ${messageSource} LEFT JOIN projects p ON p.id = c.project_id WHERE m.rowid = CAST(? AS INTEGER) AND ${rules.sql} ${where}`, params: [...rules.params, ...params] } : null;
  const find = (readable, walk = null) => match(db, 'messages', `
    m.id AS message_id, m.created_at, ${options.releasedOnly ? q.readerModel : 'm.model'} AS model, c.id AS conversation_id, ${own ? q.displayTitle : 'c.title'} AS conversation,
      p.name AS project, ${provenance(own ? q.nativeTitle : undefined)}
    `, `JOIN messages m ON m.rowid = messages_fts.rowid
    ${messageSource}
    LEFT JOIN projects p ON p.id = c.project_id
    WHERE messages_fts MATCH ? AND ${rules.sql} ${where}
  `, query, [...rules.params, ...params], { ...options, limit, offset }, readable, false, walk);
  const rows = options.releasedOnly && settings.readableFirst && fewTrustRows(db)
    ? readableRows(db, { own: own ? askingAccountId : null, shared: Boolean(options.excludeLocalOnly), rule: `${rules.sql} ${where}`, params: [...rules.params, ...params] }, find)
    : find(null, walk);
  if (options.count) return rows;
  const hidden = options.releasedOnly && db.prepare(`SELECT count(*) AS count FROM attachments JOIN main.messages m ON m.id = attachments.message_id
    LEFT JOIN attachment_trust t ON t.attachment_id = attachments.id
    WHERE attachments.message_id = ? AND ${q.heldAttachment()}`);
  const result = rows.map(row => ({
    ...row,
    ...(hidden && heldCount(hidden.get(row.message_id).count)),
    ...(row.imported_from === 'spar-match' ? { match_id: row.conversation_id } : {}),
    ...(attachments ? { attachments: attachments.all(row.message_id) } : {})
  }));
  return withMore(result, rows.more);
}

// Approved memory remains readable independently of its history evidence.
function memoryLinks(grant, remote = false) {
  const q = require('./quarantine');
  const title = grant ? `AND ${grant.sql} AND ${q.readerTitle(remote, false)}` : '';
  const evidence = grant ? `AND ${q.searchable} AND EXISTS (
    SELECT 1 FROM conversation_segments s JOIN conversations c ON c.id = s.conversation_id
    WHERE s.id = m.segment_id AND ${grant.sql} ${remote ? 'AND ' + sharedHistory : ''})` : '';
  return `LEFT JOIN conversations c ON c.id = e.conversation_id ${title}
    LEFT JOIN messages m ON m.id = e.source_message_id ${evidence}`;
}

function searchMemory(db, askingAccountId, query, options = {}) {
  const { where, params, limit, offset } = filters(options, 'e');
  const grant = historyScope(db, askingAccountId, 'c.project_id');
  return match(db, 'memory_entries', `
    e.id AS memory_id, e.scope, e.kind, e.status, e.source, m.id AS source_message_id, e.created_at,
      c.id AS conversation_id, c.title AS conversation, p.name AS project, ${baseProvenance()}
    `, `JOIN memory_entries e ON e.rowid = memory_entries_fts.rowid AND memory_entries_fts MATCH ?
    LEFT JOIN projects p ON p.id = e.project_id
    ${memoryLinks(options.releasedOnly && grant, options.excludeLocalOnly)}
    LEFT JOIN conversation_segments s ON s.id = m.segment_id
    LEFT JOIN provider_accounts a ON a.id = coalesce(s.provider_account_id, e.owner_account_id)
    WHERE ${memoryRules} ${where}
  `, query,
  [...(options.releasedOnly ? [...grant.params, ...grant.params] : []), Number(options.verifiedOnly ?? false), askingAccountId, askingAccountId, ...params], { ...options, limit, offset });
}

module.exports = { readsNoProject, noProjectHint, settings, readableRows, walkRanked, visibleNow, visibility, messageRules, memoryLinks, chatIdentity, chatProvider, logSearch, searchMessages, searchMemory, maxLimit, capitalPair, messageSource, provenance, withoutArtifacts, sharedMessage, sharedHistory, sharedHistoryFor, notPlanTurn, historyGrant, historyScope };
