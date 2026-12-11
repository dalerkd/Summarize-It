/**
 * tests/all.mjs — run every test file in a single process.
 *
 * `node --test` spawns one child per file, which needs piped stdio; that is
 * unavailable in some sandboxed environments (spawn EPERM). Importing the files
 * registers the same node:test suites without spawning anything.
 *
 * Usage: node tests/all.mjs
 */

import './unit.test.mjs';
import './settings.test.mjs';
