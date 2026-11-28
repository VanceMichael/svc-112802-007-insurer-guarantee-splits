import assert from 'node:assert/strict';
import { test } from 'node:test';
import { applyBp, roundHalfUp, allocateProportional, sumMinor } from '../lib/money.mjs';
import { convertMinor, rateKey } from '../lib/fx.mjs';

test('四舍五入半数向上，含负数', () => {
  assert.equal(roundHalfUp(2.5), 3);
  assert.equal(roundHalfUp(2.499), 2);
  assert.equal(roundHalfUp(-2.5), -3);
  assert.equal(roundHalfUp(0.5), 1);
});

test('万分数比例逐行四舍五入', () => {
  assert.equal(applyBp(10000, 8000), 8000);
  assert.equal(applyBp(333, 7000), 233); // 233.1
  assert.equal(applyBp(337, 7000), 236); // 235.9
  assert.equal(applyBp(0, 8000), 0);
  assert.throws(() => applyBp(1.5, 8000), TypeError);
});

test('按比例分配共同上限：总和守恒、最大余数法、平局稳定', () => {
  const weights = [100, 100, 100];
  const shares = allocateProportional(weights, 100);
  assert.deepEqual(shares, [34, 33, 33]);
  assert.equal(sumMinor(shares), 100);

  const weights2 = [1, 1, 1];
  const shares2 = allocateProportional(weights2, 2);
  assert.deepEqual(shares2, [1, 1, 0]); // 平局按下标顺序

  assert.deepEqual(allocateProportional([50, 50], 0), [0, 0]);
  assert.throws(() => allocateProportional([0, 0], 10), RangeError);
});

test('签约汇率按最小单位换算并四舍五入', () => {
  const rate = { ratioNumerator: 138, ratioDenominator: 1000 };
  assert.equal(convertMinor(310000, rate), 42780);
  const rate2 = { ratioNumerator: 142, ratioDenominator: 1000 };
  assert.equal(convertMinor(680000, rate2), 96560);
  // 触发四舍五入：101 * 138 / 1000 = 13.938 -> 14
  assert.equal(convertMinor(101, rate), 14);
});

test('汇率键绑定币对与发生日', () => {
  assert.equal(rateKey('CNY', 'USD', '2026-12-04'), 'CNY|USD|2026-12-04');
  assert.notEqual(rateKey('CNY', 'USD', '2026-12-04'), rateKey('CNY', 'USD', '2026-12-05'));
});
