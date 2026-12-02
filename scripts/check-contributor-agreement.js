'use strict';

const { readFileSync } = require('node:fs');

function readJson(file) {
  return JSON.parse(readFileSync(file, 'utf8'));
}

function check(author, comments, accepted, maintainers, version) {
  const login = author.login.toLowerCase();
  if (author.type === 'Bot' || maintainers.some(name => name.toLowerCase() === login)) {
    return;
  }

  const record = Object.entries(accepted).find(([name]) => name.toLowerCase() === login)?.[1];
  if (Number.isSafeInteger(record?.version) && record.version >= version && /^\d{4}-\d{2}-\d{2}$/.test(record.date)) {
    return;
  }

  // The required version or any later version line counts.
  const accepts = body => {
    const match = /^I have read and accept the spar Contributor Agreement v([1-9]\d*)$/.exec(body);
    const commentVersion = Number(match?.[1]);
    return Number.isSafeInteger(commentVersion) && commentVersion >= version;
  };
  const line = `I have read and accept the spar Contributor Agreement v${version}`;
  if (comments.some(comment => comment.user?.login?.toLowerCase() === login && typeof comment.body === 'string' && accepts(comment.body))) {
    return;
  }
  throw new Error(`Contributor agreement acceptance is missing. The PR author must post a comment containing exactly: ${line}`);
}

try {
  const [authorFile, commentsFile, acceptedFile, maintainersFile, version = '1'] = process.argv.slice(2);
  if (!/^[1-9]\d*$/.test(version) || !Number.isSafeInteger(Number(version))) {
    throw new Error('The required agreement version must be a positive integer.');
  }
  check(readJson(authorFile), readJson(commentsFile), readJson(acceptedFile), readJson(maintainersFile), Number(version));
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
