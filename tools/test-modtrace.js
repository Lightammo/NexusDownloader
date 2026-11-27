'use strict';

/** Pure-function tests for the ModTrace router helpers. No network, no disk writes. */

const assert = require('assert');
const core = require('../router/lib/core.js');

let passed = 0;
function check(name, fn) {
  try {
    fn();
    passed += 1;
    console.log('ok   ' + name);
  } catch (err) {
    console.error('FAIL ' + name + ': ' + err.message);
    process.exitCode = 1;
  }
}

check('sameDrive compares Windows volume roots', () => {
  assert.strictEqual(core.sameDrive('C:\\Downloads\\a.zip', 'c:\\ModTrace_Dropzone\\01_a.zip'), true);
  assert.strictEqual(core.sameDrive('D:\\a.zip', 'C:\\b.zip'), false);
  assert.strictEqual(core.sameDrive('\\\\server\\share\\a.zip', 'C:\\b.zip'), false);
});

check('isArchive only accepts zip/7z/rar', () => {
  assert.strictEqual(core.isArchive('a.ZIP'), true);
  assert.strictEqual(core.isArchive('b.7z'), true);
  assert.strictEqual(core.isArchive('c.rar'), true);
  assert.strictEqual(core.isArchive('d.exe'), false);
});

check('mergeVisit bumps count within the short window', () => {
  const first = core.mergeVisit(null, { modId: '1', game: 'skyrim', name: 'A', visitAt: 1000 }, 1000, 600000);
  const merged = core.mergeVisit(first, { modId: '1', game: 'skyrim', visitAt: 5000 }, 5000, 600000);
  assert.strictEqual(merged.count, 2);
  assert.strictEqual(merged.lastSeenAt, 5000);
  assert.strictEqual(core.mergeVisit(merged, { modId: '1', visitAt: 700000 }, 700000, 600000), null);
});

check('dedupeIndex keeps one row per (mod_id, file_id), newest first', () => {
  const rows = [
    { mod_id: '1', file_id: '2', updated_at: 1, downloaded_at: 10 },
    { mod_id: '1', file_id: '2', updated_at: 9, downloaded_at: 20 },
    { mod_id: '3', file_id: '4', updated_at: 3, downloaded_at: 30 }
  ];
  const result = core.dedupeIndex(rows);
  assert.strictEqual(result.length, 2);
  assert.strictEqual(result[0].file_id, '4');
  assert.strictEqual(result[1].downloaded_at, 20);
});

check('dedupeIndex merges guessed id with official id for one archive', () => {
  const rows = [
    { mod_id: '98', file_id: '2', official_mod_id: '98', official_file_id: '408', status: 'present', path: 'C:\\downloads\\mod.7z', size: 10, updated_at: 1, downloaded_at: 100 },
    { mod_id: '98', file_id: '408', official_mod_id: '98', official_file_id: '408', status: 'present', path: 'C:\\downloads\\mod.7z', size: 10, updated_at: 2, downloaded_at: 100 }
  ];
  const result = core.dedupeIndex(rows);
  assert.strictEqual(result.length, 1);
  assert.strictEqual(result[0].file_id, '408');
});

check('compareManifest separates missing, version mismatch and present', () => {
  const index = [
    { mod_id: '1', file_id: 'a', status: 'present', version: '1.0', path: 'C:\\a.zip' },
    { mod_id: '1', file_id: 'b', status: 'present', version: '2.0', path: 'C:\\b.zip' },
    { mod_id: '1', file_id: 'c', status: 'missing', version: '3.0', path: '' }
  ];
  const manifest = [
    { modId: '1', fileId: 'a', version: '1.0' },
    { modId: '1', fileId: 'b', version: '2.1' },
    { modId: '1', fileId: 'c', version: '3.0' },
    { modId: '1', fileId: 'd', version: '4.0' }
  ];
  const result = core.compareManifest(manifest, index);
  assert.strictEqual(result.present.length, 1);
  assert.strictEqual(result.versionMismatch.length, 1);
  assert.strictEqual(result.missing.length, 2);
});

check('duplicateVerdict prefers index hit, then bridge, then IDM history', () => {
  const row = { mod_id: '1', file_id: 'a', path: 'C:\\a.zip', version: '1.0', downloaded_at: 100 };
  const indexHit = core.duplicateVerdict(row, { ownPathExists: true, exists: false }, null, 200);
  assert.strictEqual(indexHit.exists, true);
  assert.strictEqual(indexHit.source, 'index');

  const bridgeHit = core.duplicateVerdict(null, { exists: true, path: 'D:\\b.zip' }, null, 200);
  assert.strictEqual(bridgeHit.source, 'bridge');

  const idmHit = core.duplicateVerdict(null, { exists: false }, { record: { fileName: 'c.zip' } }, 200);
  assert.strictEqual(idmHit.source, 'idm');

  const none = core.duplicateVerdict(null, { exists: false }, null, 200);
  assert.strictEqual(none.exists, false);
});

check('resourceKey is game-scoped and gameMatch allows unknown games', () => {
  assert.notStrictEqual(
    core.resourceKey('stellarblade', '1', '2'),
    core.resourceKey('skyrimspecialedition', '1', '2')
  );
  assert.strictEqual(core.gameMatch('', 'skyrimspecialedition'), true);
  assert.strictEqual(core.gameMatch('skyrimspecialedition', 'SkyrimSpecialEdition'), true);
  assert.strictEqual(core.gameMatch('stellarblade', 'skyrimspecialedition'), false);
});

check('dedupeIndex never merges the same mod/file across games', () => {
  const rows = [
    { game_domain: 'stellarblade', mod_id: '1', file_id: '2', updated_at: 1, downloaded_at: 1 },
    { game_domain: 'skyrimspecialedition', mod_id: '1', file_id: '2', updated_at: 1, downloaded_at: 2 }
  ];
  assert.strictEqual(core.dedupeIndex(rows).length, 2);
});

check('compareManifest matches the game when the item provides one', () => {
  const index = [
    { game_domain: 'stellarblade', mod_id: '1', file_id: '2', status: 'present', version: '1.0' },
    { game_domain: 'skyrimspecialedition', mod_id: '1', file_id: '2', status: 'missing', version: '1.0' }
  ];
  const result = core.compareManifest([
    { gameDomain: 'stellarblade', modId: '1', fileId: '2', version: '1.0' }
  ], index);
  assert.strictEqual(result.present.length, 1);
  assert.strictEqual(result.missing.length, 0);
});

console.log(passed + ' checks passed');
