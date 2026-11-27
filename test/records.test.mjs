import assert from 'node:assert/strict';
import { readdir } from 'node:fs/promises';
import { test } from 'node:test';
import { readRecords } from '../lib/records.mjs';

test('每类来源记录保留唯一资料编号', async () => {
  const files = await readdir(new URL('../fixtures/', import.meta.url));
  assert.ok(files.length > 0);
  for (const file of files) {
    const records = await readRecords(file.slice(0, -5));
    assert.ok(records.length > 0, file);
    const ids = records.map(({ id }) => id);
    assert.ok(ids.every((id) => typeof id === 'string' && id.length > 0), file);
    assert.equal(new Set(ids).size, ids.length, file);
  }
});

test('跨来源资料保留供核对的业务引用', async () => {
  const [left, right] = await Promise.all([readRecords("charge"), readRecords("guarantee")]);
  const first = left.find(({ id }) => id === "C1-R");
  const second = right.find(({ id }) => id === "GU-6");
  assert.ok(first);
  assert.ok(second);
  assert.equal(first["caseId"], second["id"]);
});
