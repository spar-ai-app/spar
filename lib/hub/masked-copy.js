'use strict';

// A copy that another computer masked must not replace the fuller text here.
// A text that was changed on purpose still arrives and is kept.
const { MARK, redactCredentials, redactNext } = require('./redact');

const plainWord = /^\p{L}{1,15}$/u;

function hiddenValue(text) {
  const size = [...text].length;
  return size >= 8 && !plainWord.test(text);
}

function hides(local, incoming) {
  if (typeof local !== 'string' || typeof incoming !== 'string' || !local.includes(MARK)) return false;
  const parts = local.split(MARK);
  if (parts.length < 2) return false;
  if (!incoming.startsWith(parts[0])) return false;
  let ends = [parts[0].length];
  for (let index = 1; index < parts.length; index++) {
    const part = parts[index];
    const last = index === parts.length - 1;
    const target = incoming.length - part.length;
    const next = [];
    let wsCursor = 0;
    let blank = 0;
    let i = 0;
    let from = 0;
    while (from <= incoming.length) {
      const p = incoming.indexOf(part, from);
      if (p === -1 || p > incoming.length) break;
      if (!(p > 0 && incoming.codePointAt(p - 1) > 0xffff) && (!last || p === target)) {
        while (wsCursor < p) {
          if (/\s/.test(incoming[wsCursor])) blank = wsCursor + 1;
          wsCursor++;
        }
        while (i < ends.length && ends[i] < blank) i++;
        if (i < ends.length && p - ends[i] >= 8 && (p - ends[i] > 30 || hiddenValue(incoming.slice(ends[i], p)))) {
          next.push(p + part.length);
        }
      }
      from = p + 1;
    }
    if (last && !incoming.endsWith(part)) return false;
    ends = next;
    if (ends.length === 0) return false;
  }
  return true;
}

function* forms(text, known) {
  const today = value => redactCredentials(value, process.env, known);
  const next = value => redactNext(value, process.env, known);
  const first = today(text);
  yield first;
  const second = next(text);
  yield second;
  // Cross-apply only when the first pass changed the text.
  if (first !== text) yield next(first);
  if (second !== text) yield today(second);
}

function keeps(local, incoming, known) {
  if (typeof local !== 'string' || typeof incoming !== 'string') return false;
  if (local === incoming) return true;
  if (incoming.includes(MARK)) {
    const resolved = typeof known === 'function' ? known() : known;
    for (const form of forms(local, resolved)) {
      if (form === incoming) return true;
    }
  }
  return hides(local, incoming);
}

function mergeList(local, incoming, known) {
  let localList;
  let incomingList;
  try {
    localList = JSON.parse(local);
    incomingList = JSON.parse(incoming);
  } catch {
    return incoming;
  }
  if (!Array.isArray(localList) || !Array.isArray(incomingList) ||
      !localList.every(item => typeof item === 'string') || !incomingList.every(item => typeof item === 'string')) {
    return incoming;
  }
  if (JSON.stringify(localList) === JSON.stringify(incomingList)) return local;
  const marked = incomingList.some(item => item.includes(MARK));
  if (!marked && !localList.some(item => item.includes(MARK))) return incoming;
  const resolvedKnown = () => typeof known === 'function' ? known() : known;
  const incomingCounts = new Map();
  for (const item of incomingList) incomingCounts.set(item, (incomingCounts.get(item) || 0) + 1);
  const places = new Map();
  const addPlace = (key, index) => {
    if (!places.has(key)) places.set(key, []);
    const list = places.get(key);
    if (list.at(-1) !== index) list.push(index);
  };
  localList.forEach((item, index) => {
    addPlace(item, index);
    if ((incomingCounts.get(item) || 0) > 0) {
      incomingCounts.set(item, incomingCounts.get(item) - 1);
    } else if (marked) {
      for (const form of forms(item, resolvedKnown())) addPlace(form, index);
    }
  });
  const used = new Set();
  const result = new Array(incomingList.length);
  const paired = new Array(incomingList.length).fill(false);
  incomingList.forEach((item, j) => {
    const list = places.get(item) || [];
    let chosen = -1;
    if (list.includes(j) && !used.has(j)) chosen = j;
    else {
      for (const index of list) {
        if (!used.has(index)) { chosen = index; break; }
      }
    }
    if (chosen === -1) {
      result[j] = item;
    } else {
      used.add(chosen);
      paired[j] = true;
      result[j] = localList[chosen];
    }
  });
  if (localList.length === incomingList.length) {
    for (let i = 0; i < localList.length; i++) {
      if (!paired[i] && !used.has(i) && hides(localList[i], incomingList[i])) {
        result[i] = localList[i];
        used.add(i);
      }
    }
  }
  if (result.length === localList.length && result.every((item, i) => item === localList[i])) return local;
  return JSON.stringify(result);
}

function keptTexts(entity, existing, incoming, wire, known) {
  const texts = { conversations: ['title'], conversation_segments: ['native_title'], projects: ['instructions'], memory_entries: ['content'], checkpoints: ['objective'] };
  const lists = { checkpoints: ['completed', 'decisions', 'facts', 'open_issues', 'next_actions'] };
  const result = {};
  const resolveKnown = () => typeof known === 'function' ? known() : known;
  const isStringField = field => typeof existing[field] === 'string' && typeof incoming[field] === 'string' &&
    existing[field] !== incoming[field] && (existing[field].includes(MARK) || incoming[field].includes(MARK));
  for (const field of texts[entity] || []) {
    if (wire && wire[field] === incoming[field]) continue;
    if (isStringField(field) && keeps(existing[field], incoming[field], resolveKnown)) {
      result[field] = existing[field];
    }
  }
  for (const field of lists[entity] || []) {
    if (wire && wire[field] === incoming[field]) continue;
    if (typeof existing[field] === 'string' && typeof incoming[field] === 'string' && existing[field] !== incoming[field]) {
      const merged = mergeList(existing[field], incoming[field], resolveKnown);
      if (merged !== incoming[field]) result[field] = merged;
    }
  }
  return result;
}

module.exports = { keptTexts, keeps, hides };
