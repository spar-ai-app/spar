'use strict';

const childProcess = require('node:child_process');
const { EventEmitter } = require('node:events');
const fs = require('node:fs');
const path = require('node:path');
const original = childProcess.spawn;
childProcess.spawn = (file, args, options) => {
  if (file !== '/usr/bin/osascript') return original(file, args, options);
  fs.appendFileSync(path.join(process.env.FAKE_STATE, 'notice.log'), JSON.stringify(args) + '\n');
  const child = new EventEmitter();
  child.unref = () => {};
  return child;
};
