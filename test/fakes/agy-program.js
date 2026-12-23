'use strict';
// The one helper for tests whose Gemini code match must go on. The fake agy is a script, which a Gemini code
// turn refuses, so these tests treat it as the program itself. Loaded before spar with --require, or
// required by a test process of its own. test/gemini-network.js checks the refusal.
require('../../lib/run').pinnedScript = () => false;
