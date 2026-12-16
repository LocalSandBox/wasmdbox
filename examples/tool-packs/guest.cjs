'use strict';

const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');

const nodeVer = execFileSync('/opt/wasmdbox/bin/node', ['-v'], { encoding: 'utf8' }).trim();
const gitVer = execFileSync('/opt/wasmdbox/bin/git', ['--version'], { encoding: 'utf8' }).trim();
assert.match(nodeVer, /^v24\./);
assert.match(gitVer, /^git version /);
console.log('Overlay-merged packs:', nodeVer, '|', gitVer);
