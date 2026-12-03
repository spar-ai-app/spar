'use strict';

const { parseArgs } = require('node:util');
const { openHub, addAccount, addProject, accountByLabel, projectByName, grant } = require('./store');
const { importCanonical } = require('./import');
const { searchMessages } = require('./search');
const { createCheckpoint, resumeContext } = require('./continuity');

const commands = {
  'hub init': { args: [] },
  'hub status': { args: [] },
  'account add': { args: ['provider', 'label'] },
  'project add': { args: ['name'] },
  grant: { args: ['account-label', 'project-name|global'] },
  'history capture': {
    args: ['claude-code'], required: ['as'], optional: ['config-dir'], lists: ['map', 'exclude']
  },
  'history import': { args: ['file.jsonl'], required: ['as'] },
  'history search': { args: ['query'], required: ['as'], optional: ['project', 'provider', 'account', 'since', 'until', 'limit'] },
  'checkpoint save': {
    args: [], required: ['as', 'project', 'objective'], optional: ['conversation'],
    lists: ['completed', 'decisions', 'facts', 'open-issues', 'next-actions', 'files', 'source-refs']
  },
  resume: { args: [], required: ['as', 'project'], optional: ['conversation', 'budget-chars'] }
};

function runHub(argv) {
  const commandLength = ['grant', 'resume'].includes(argv[0]) ? 1 : 2;
  const command = argv.slice(0, commandLength).join(' ');
  const spec = commands[command];
  if (!Object.hasOwn(commands, command)) throw new Error('Unknown hub command. See docs/HUB.md.');
  const { args, required = [], optional = [], lists = [] } = spec;
  const options = Object.fromEntries([...required, ...optional, ...lists].map(key =>
    [key, { type: 'string', multiple: lists.includes(key) }]));
  const { values, positionals } = parseArgs({ args: argv.slice(commandLength), options, allowPositionals: true });
  if (positionals.length !== args.length || positionals.some(value => !value.trim()) ||
      required.some(key => !values[key]?.trim())) {
    throw new Error(`Usage: spar ${command} ${[...args.map(key => `<${key}>`),
      ...required.map(key => `--${key} <value>`)].join(' ')}`.trim());
  }
  const db = openHub();
  const print = value => console.log(JSON.stringify(value));
  try {
    const [first, second] = positionals;
    const account = values.as && accountByLabel(db, values.as);
    switch (command) {
      case 'hub init':
      case 'hub status':
        print({
          schema_version: db.prepare('SELECT max(version) AS version FROM migrations').get().version,
          database: db.prepare("SELECT file FROM pragma_database_list WHERE name = 'main'").get().file
        });
        break;
      case 'account add':
        print({ id: addAccount(db, first, second) });
        break;
      case 'project add':
        if (first === 'global') throw new Error('Choose a project name other than global.');
        print({ id: addProject(db, first) });
        break;
      case 'grant': {
        const recipient = accountByLabel(db, first);
        const projectId = second === 'global' ? null : projectByName(db, second).id;
        grant(db, recipient.id, projectId);
        print({ granted: true });
        break;
      }
      case 'history capture': {
        if (first !== 'claude-code') throw new Error('History capture supports claude-code.');
        const { captureClaudeCode } = require('./capture');
        print(captureClaudeCode(db, account, values));
        break;
      }
      case 'history import': {
        const result = importCanonical(db, first, account.id);
        print(result);
        return result.status === 'failed' ? 1 : 0;
      }
      case 'history search':
        print(searchMessages(db, account.id, first, {
          ...values, limit: values.limit === undefined ? undefined : Number(values.limit)
        }));
        break;
      case 'checkpoint save': {
        const input = { ...values };
        for (const key of lists) input[key.replaceAll('-', '_')] = values[key];
        print({ id: createCheckpoint(db, account.id, input) });
        break;
      }
      case 'resume':
        print(resumeContext(db, account.id, {
          project: values.project, conversation: values.conversation,
          budgetChars: values['budget-chars'] === undefined ? undefined : Number(values['budget-chars'])
        }));
        break;
    }
    return 0;
  } finally {
    db.close();
  }
}

module.exports = { runHub };
