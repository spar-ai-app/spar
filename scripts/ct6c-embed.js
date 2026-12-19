'use strict';
// Rebuilds scripts/ct6c-setup.sh from its head, its tail and the two files it embeds unchanged:
// lib/ct6c/launcher.c and lib/ct6c/player.sb (regenerated from lib/ct6c/profile.js first).
// Run after changing any of them: node scripts/ct6c-embed.js. test/ct6c.js checks they match.
const fs = require('node:fs');
const path = require('node:path');
const dir = path.join(__dirname, '..');
const read = rel => fs.readFileSync(path.join(dir, rel), 'utf8');
const profile = require('../lib/ct6c/profile').playerProfile();
fs.writeFileSync(path.join(dir, 'lib', 'ct6c', 'player.sb'), profile);
const setup = read('scripts/ct6c-setup.sh');
const head = setup.slice(0, setup.indexOf("cat > \"$WORK_SB\" <<'SPAR_PLAYER_SB'\n"));
const tail = setup.slice(setup.indexOf('\nSPAR_LAUNCHER_C\n') + '\nSPAR_LAUNCHER_C\n'.length);
const block = (file, name, text) => 'cat > "$' + file + "\" <<'" + name + "'\n" + text + name + '\n';
fs.writeFileSync(path.join(dir, 'scripts', 'ct6c-setup.sh'),
  head + block('WORK_SB', 'SPAR_PLAYER_SB', profile) + block('WORK_C', 'SPAR_LAUNCHER_C', read('lib/ct6c/launcher.c')) + tail);
