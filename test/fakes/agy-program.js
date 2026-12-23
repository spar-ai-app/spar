'use strict';
// Loaded before spar with --require. The fake agy is a script, which a Gemini code turn refuses, so these
// tests treat it as the program itself. test/gemini-network.js checks the refusal.
require('../../lib/run').pinnedScript = () => false;
