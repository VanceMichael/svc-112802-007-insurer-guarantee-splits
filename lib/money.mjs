/**
 * 所有金额都以货币最小单位的整数保存，绝不使用浮点金额记账。
 * 换算与比例计算中出现的中间值才允许是小数，结果按四舍五入回到整数。
 */

const MINOR_DIGITS = new Map([
  ['USD', 2], ['CNY', 2], ['EUR', 2], ['GBP', 2], ['HKD', 2], ['SGD', 2],
  ['AED', 2], ['AUD', 2], ['CAD', 2], ['CHF', 2], ['SEK', 2], ['NOK', 2],
  ['DKK', 2], ['NZD', 2], ['THB', 2], ['MYR', 2], ['JPY', 0], ['KRW', 0],
  ['IDR', 0], ['VND', 0], ['TWD', 0],
]);

export function minorDigits(currency) {
  const digits = MINOR_DIGITS.get(currency);
  return digits === undefined ? 2 : digits;
}

export function assertMinor(amount, field = 'minor') {
  if (!Number.isInteger(amount) || amount < 0) {
    throw new TypeError(`${field} 必须是非负整数（最小单位）`);
  }
}

/** 四舍五入（半数向上），支持负数。 */
export function roundHalfUp(value) {
  if (!Number.isFinite(value)) throw new TypeError('无法对非有限数四舍五入');
  return value >= 0 ? Math.floor(value + 0.5) : Math.ceil(value - 0.5);
}

/**
 * 万分数比例：shareBp=8000 表示 80%。逐行四舍五入。
 */
export function applyBp(amountMinor, shareBp) {
  assertMinor(amountMinor, 'amountMinor');
  if (!Number.isInteger(shareBp) || shareBp < 0 || shareBp > 10000) {
    throw new TypeError('shareBp 必须落在 0..10000');
  }
  return roundHalfUp((amountMinor * shareBp) / 10000);
}

/**
 * 按权重把一笔共同上限整数分配到多行，先取整再按最大余数补齐，
 * 各行之和与总额一分不差，平局时按下标顺序稳定分配。
 * 返回与 weights 等长的整数数组。
 */
export function allocateProportional(weights, totalMinor) {
  if (!Array.isArray(weights) || weights.length === 0) {
    throw new TypeError('weights 必须是非空数组');
  }
  if (!Number.isInteger(totalMinor) || totalMinor < 0) {
    throw new TypeError('totalMinor 必须是非负整数');
  }
  const weightSum = weights.reduce((sum, weight) => {
    if (!Number.isFinite(weight) || weight < 0) {
      throw new TypeError('权重必须是非负数');
    }
    return sum + weight;
  }, 0);

  if (weightSum === 0) {
    if (totalMinor !== 0) {
      throw new RangeError('权重全为 0 时无法分配正的总额');
    }
    return weights.map(() => 0);
  }

  const shares = weights.map((weight) => (weight * totalMinor) / weightSum);
  const floors = shares.map(Math.floor);
  let remainder = totalMinor - floors.reduce((a, b) => a + b, 0);

  const order = shares
    .map((share, index) => ({ index, frac: share - Math.floor(share) }))
    .sort((a, b) => b.frac - a.frac || a.index - b.index);

  for (const { index } of order) {
    if (remainder === 0) break;
    floors[index] += 1;
    remainder -= 1;
  }
  return floors;
}

/** 求一组整数之和的小工具，语义化用在账本汇总里。 */
export function sumMinor(values) {
  return values.reduce((acc, value) => acc + value, 0);
}
