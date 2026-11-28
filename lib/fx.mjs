import { roundHalfUp } from './money.mjs';

/**
 * 签约汇率的键严格绑定“原币 / 政策币 / 服务发生日”。
 * 同一发生日没有签约汇率时返回 null，调用方必须保留待核价责任，
 * 不允许用前一日汇率代替。
 */
export function rateKey(foreignCurrency, policyCurrency, asOf) {
  return `${foreignCurrency}|${policyCurrency}|${asOf}`;
}

export function isDateString(value) {
  return typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value);
}

/**
 * ratioNumerator / ratioDenominator 表示“一个原币最小单位换多少政策币最小单位”。
 * 换算结果按政策币最小单位四舍五入。
 */
export function convertMinor(foreignMinor, rate) {
  if (!Number.isInteger(foreignMinor) || foreignMinor < 0) {
    throw new TypeError('foreignMinor 必须是非负整数');
  }
  if (!rate || !Number.isInteger(rate.ratioNumerator) || !Number.isInteger(rate.ratioDenominator)) {
    throw new TypeError('汇率记录缺少 ratioNumerator/ratioDenominator');
  }
  if (rate.ratioNumerator <= 0 || rate.ratioDenominator <= 0) {
    throw new RangeError('汇率分子分母必须为正整数');
  }
  return roundHalfUp(
    (foreignMinor * rate.ratioNumerator) / rate.ratioDenominator,
  );
}
