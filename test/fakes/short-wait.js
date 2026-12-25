'use strict';

// Loaded into spar by test/silent-wait.js and test/local-player.js: the 30 minute wait for input, shortened.
try { require('../../lib/waiting').limits.input = 4000; } catch { /* before the fix */ }
