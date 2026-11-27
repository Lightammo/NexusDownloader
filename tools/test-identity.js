'use strict';

/** Unit checks for the pure parts of identity.js (no network, no DB). */

const assert = require('assert');
const os = require('os');
const path = require('path');

// Point the module at a throwaway data dir so requiring it cannot touch the real library.
process.env.MODTRACE_DATA_DIR = path.join(os.tmpdir(), 'modtrace-identity-test-' + process.pid);
const id = require('../router/services/identity.js');

const files = [
  { fileId: '170', name: 'Stellar Sex Screens', version: '1.0', bytes: 382486495 },
  { fileId: '197', name: 'Skills previews', version: '1.0', bytes: 887845453 },
  { fileId: '408', name: 'Skills previews with NSFW videos', version: '2.0', bytes: 2841569560 }
];

// exact byte size is the strongest signal
let match = id.matchFile(files, { filename: 'Skills previews with NSFW videos-98-2-0-1749559007.7z', size: 2841569560, version: '2.0' });
assert.strictEqual(match.fileId, '408');
assert.strictEqual(match.evidence, 'size');

// size alone, unrelated name
match = id.matchFile(files, { filename: 'random-archive.7z', size: 887845453 });
assert.strictEqual(match.fileId, '197');

// name + version without a size match (the numeric tail is stripped first)
match = id.matchFile(files, { filename: 'Skills previews-98-2-0.zip', size: 1, version: '1.0' });
assert.strictEqual(match.fileId, '197');
assert.strictEqual(match.evidence, 'name+version');

// two files that fit equally well must not be guessed
assert.strictEqual(id.matchFile([
  { fileId: '1', name: 'Same Name', version: '1.0', bytes: 5 },
  { fileId: '2', name: 'Same Name', version: '1.0', bytes: 5 }
], { filename: 'Same Name-9-1-1-0.zip', size: 5, version: '1.0' }), null);

// tail stripping
assert.strictEqual(id.stripSuffixNumbers('skills previews with nsfw videos 98 2 0 1749559007'), 'skills previews with nsfw videos');

// no evidence -> refuse to guess
assert.strictEqual(id.matchFile(files, { filename: 'unrelated.zip', size: 12345, version: '9.9' }), null);
assert.strictEqual(id.matchFile([], { filename: 'x.zip' }), null);

// hash candidate disambiguation
const candidates = [
  { fileName: 'A-1-1.zip', bytes: 10, modId: '1', fileId: '1' },
  { fileName: 'B-1-2.zip', bytes: 20, modId: '1', fileId: '2' }
];
assert.strictEqual(id.matchHash(candidates, { filename: 'B-1-2.zip', size: 20 }).fileId, '2');
assert.strictEqual(id.matchHash(candidates, { filename: 'C.zip', size: 20 }).fileId, '2');
assert.strictEqual(id.matchHash(candidates, { filename: 'C.zip', size: 99 }), null);
assert.strictEqual(id.matchHash([], {}), null);

// same hash, same size, two mods -> the mod id in the archive name decides
const twins = [
  { fileName: 'Weakness Icon', bytes: 100, modId: '1938', fileId: '17800' },
  { fileName: 'Weakness Icon', bytes: 100, modId: '8948', fileId: '33180' }
];
assert.strictEqual(id.matchHash(twins, { filename: 'Weakness Icon for Iceborne-1938-Final-1601517556.zip', size: 100 }).fileId, '17800');
assert.strictEqual(id.matchHash(twins, { filename: 'Weakness Icon-8948-1.zip', size: 100 }).fileId, '33180');
assert.strictEqual(id.matchHash(twins, { filename: 'Weakness Icon.zip', size: 100 }), null);

// url parsing
const page = id.parseNexusUrl('https://www.nexusmods.com/stellarblade/mods/98?tab=files&file_id=408');
assert.deepStrictEqual([page.gameDomain, page.modId, page.fileId], ['stellarblade', '98', '408']);
const cdn = id.parseNexusUrl('https://cf-files.nexus-cdn.com/7804/98/file.7z');
assert.deepStrictEqual([cdn.modId, cdn.gameId], ['98', '7804']);
assert.deepStrictEqual(id.parseNexusUrl('https://example.com/x'), { gameDomain: '', modId: '', gameId: '', fileId: '' });

// name normalisation keeps "with NSFW videos" comparable
assert.strictEqual(id.normalize('Skills previews with NSFW videos-98-2-0-1.7z'), 'skills previews with nsfw videos 98 2 0 1');

// ---- IDM backfill planning -------------------------------------------------
const idmRows = [
  { game_domain: '', mod_id: 'local:451f', file_id: '451f', filename: 'Bunny Medic CNS.zip', size: 20016460 },
  { game_domain: 'stellarblade', mod_id: 'local:cb2d', file_id: 'cb2d', filename: 'Skills previews with NSFW videos-98-2-0-1749559007.7z', size: 2841569560 },
  { game_domain: '', mod_id: 'local:0000', file_id: '0000', filename: 'Nothing Here.zip', size: 1 }
];
const idmRecords = [
  // real IDM/CDN shape: /<gameId>/<modId>/<archive name>?md5=...
  { url: 'https://files.nexus-cdn.com/7804/3156/Bunny%20Medic%20CNS-3156-1-1779462553.zip?md5=x' },
  { url: 'https://files.nexus-cdn.com/7804/98/Skills%20previews%20with%20NSFW%20videos-98-2-0-1749559007.7z?md5=y' }
];
const planned = id.planIdmBackfill(idmRows, idmRecords);
assert.strictEqual(planned.plan.length, 2);
const bunny = planned.plan.find((item) => item.modId === '3156');
assert.deepStrictEqual([bunny.fileId, bunny.reason], ['', 'title']);
const skills = planned.plan.find((item) => item.modId === '98');
assert.deepStrictEqual([skills.fileId, skills.reason], ['', 'name']);

// the same title pointing at two different mods must not be resolved
const ambiguous = id.planIdmBackfill(
  [{ game_domain: '', mod_id: 'local:x', file_id: 'x', filename: 'Same Title.zip' }],
  [
    { url: 'https://files.nexus-cdn.com/1/10/Same%20Title-10-1.zip' },
    { url: 'https://files.nexus-cdn.com/1/11/Same%20Title-11-1.zip' }
  ]
);
assert.strictEqual(ambiguous.plan.length, 0);

// cdn helpers
assert.strictEqual(id.cdnName('https://files.nexus-cdn.com/7804/98/Skills%20previews.7z?md5=x'), 'Skills previews.7z');

// ---- size verification -----------------------------------------------------
assert.strictEqual(id.sizeVerdict(2841569560, 2841569560), 'match');
assert.strictEqual(id.sizeVerdict(2841569560, 2841569000), 'mismatch');
assert.strictEqual(id.sizeVerdict(0, 100), 'unknown');
assert.strictEqual(id.sizeVerdict(100, 0), 'unknown');
assert.strictEqual(id.sizeVerdict(null, null), 'unknown');

console.log('identity tests OK');

