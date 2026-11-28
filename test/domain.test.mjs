import assert from 'node:assert/strict';
import { mkdtemp, rm, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { DirectPayApp } from '../lib/commands.mjs';
import { lineKeyOf, findLine, activeOccupancy, replay } from '../lib/state.mjs';
import { AppError } from '../lib/errors.mjs';

async function newApp() {
  const dataDir = await mkdtemp(join(tmpdir(), 'directpay-'));
  const app = new DirectPayApp(dataDir);
  await app.start();
  return { app, dataDir };
}

const GUARANTEE = {
  guaranteeId: 'GU-6',
  member: 'SYN-P50',
  policyCurrency: 'USD',
  capMinor: 160000,
  shareBp: 8000,
  scope: { H1: ['visit', 'lab'], H2: ['visit', 'lab', 'room'] },
  validTo: '2026-12-15',
};

async function seedGuarantee(app) {
  await app.registerGuarantee(GUARANTEE);
  await app.registerRate({ id: 'FX-7', foreign: 'CNY', policy: 'USD', asOf: '2026-12-04', ratioNumerator: 138, ratioDenominator: 1000 });
  await app.registerRate({ id: 'FX-8', foreign: 'CNY', policy: 'USD', asOf: '2026-12-05', ratioNumerator: 142, ratioDenominator: 1000 });
}

async function expectError(promise, code) {
  await assert.rejects(promise, (error) => {
    assert.ok(error instanceof AppError);
    assert.equal(error.code, code);
    return true;
  });
}

test('保留额、账单与核付：只覆盖符合适用条件的行项目', async () => {
  const { app, dataDir } = await newApp();
  try {
    await seedGuarantee(app);

    // 不在 scope 的类别直接拒绝
    await expectError(
      app.holdReservation({ caseId: 'GU-6', hospital: 'H1', kind: 'room', serviceDay: '2026-12-04', estimateForeignMinor: 10000, currency: 'CNY', clientRef: 'r1' }),
      'RESERVATION_INELIGIBLE',
    );

    const reservation = await app.holdReservation({
      caseId: 'GU-6', hospital: 'H1', kind: 'lab', serviceDay: '2026-12-04',
      estimateForeignMinor: 310000, currency: 'CNY', clientRef: 'r1',
    });
    assert.equal(reservation.estimatePolicyMinor, 42780);
    const afterHold = app.ledger('GU-6').occupancy;
    assert.equal(afterHold.heldReservationsMinor, 42780);
    assert.equal(afterHold.availableMinor, 160000 - 42780);

    const billed = await app.submitLine({
      caseId: 'GU-6', billFrom: 'H1', chargeNo: '180', kind: 'lab', currency: 'CNY',
      minor: 310000, serviceDay: '2026-12-04', occurredAt: '2026-12-04T14:18:00+08:00',
      reservationRid: reservation.rid,
    });
    assert.equal(billed.chargePolicyMinor, 42780);
    assert.equal(billed.estimatedCoveredPolicyMinor, 34224); // 42780 * 80%
    assert.equal(billed.eligibility.eligible, true);

    // 保留额已被消费，不再双重占用
    const afterBill = app.ledger('GU-6').occupancy;
    assert.equal(afterBill.heldReservationsMinor, 0);
    assert.equal(afterBill.lineOccupancyMinor, 34224);
    assert.equal(afterBill.totalOccupiedMinor, 34224);

    // 不符合适用条件的行项目可以受理，但保险覆盖为 0，全部患者自付
    const outOfScope = await app.submitLine({
      caseId: 'GU-6', billFrom: 'H1', chargeNo: '181', kind: 'room', currency: 'CNY',
      minor: 100000, serviceDay: '2026-12-04',
    });
    assert.equal(outOfScope.eligibility.eligible, false);
    assert.equal(outOfScope.estimatedCoveredPolicyMinor, 0);

    const adjudicated = await app.adjudicate({ billFrom: 'H1', chargeNo: '180', adjudicatedPolicyMinor: 34224, adjudicatedBy: 'INS-1' });
    assert.equal(adjudicated.partialDirectPay, false);
    const line = findLine(app.state, 'H1', '180');
    assert.equal(line.adjudicatedPolicyMinor, 34224);
    assert.equal(activeOccupancy(line), 34224); // 已核付未到款仍占用担保
  } finally {
    await rm(dataDir, { recursive: true, force: true });
  }
});

test('并行账单不能用出两份同一余额：共同上限在核付时夹紧为部分直付', async () => {
  const { app, dataDir } = await newApp();
  try {
    await app.registerGuarantee({
      guaranteeId: 'GU-7', member: 'SYN-P51', policyCurrency: 'USD', capMinor: 50000,
      shareBp: 10000, scope: { H1: ['visit'], H2: ['visit'] }, validTo: '2026-12-31',
    });
    await app.registerRate({ foreign: 'CNY', policy: 'USD', asOf: '2026-12-04', ratioNumerator: 100, ratioDenominator: 1000 });

    // 两张各 40000 政策币的账单并行提交，票面合计已超 50000 上限
    await app.submitLine({ caseId: 'GU-7', billFrom: 'H1', chargeNo: '1', kind: 'visit', currency: 'CNY', minor: 400000, serviceDay: '2026-12-04' });
    await app.submitLine({ caseId: 'GU-7', billFrom: 'H2', chargeNo: '1', kind: 'visit', currency: 'CNY', minor: 400000, serviceDay: '2026-12-04' });
    const summary = app.ledger('GU-7').occupancy;
    assert.equal(summary.overCapMinor, 30000);

    const first = await app.adjudicate({ billFrom: 'H1', chargeNo: '1', adjudicatedPolicyMinor: 40000, adjudicatedBy: 'INS-1' });
    assert.equal(first.adjudicatedPolicyMinor, 40000);
    // 第二张只剩 10000 可用：确认部分直付，其余 30000 患者自付
    const second = await app.adjudicate({ billFrom: 'H2', chargeNo: '1', adjudicatedPolicyMinor: 40000, adjudicatedBy: 'INS-1' });
    assert.equal(second.adjudicatedPolicyMinor, 10000);
    assert.equal(second.clampedByCap, true);
    assert.equal(second.partialDirectPay, true);
    assert.equal(second.selfPayPolicyMinor, 30000);

    const finalSummary = app.ledger('GU-7').occupancy;
    assert.equal(finalSummary.totalOccupiedMinor, 50000);
    assert.equal(finalSummary.availableMinor, 0);
    // 两张都已核付：硬占用为 50000，第二张核付被共同上限夹紧
    assert.equal(finalSummary.adjudicatedUnpaidMinor, 50000);
    assert.equal(finalSummary.billedAwaitingAdjudicationMinor, 0);

    // 未核付行的软估算只做预警、不提前锁死：另起一张担保验证软估算可见但不占硬额度
    const { app: app2, dataDir: dir2 } = await newApp();
    try {
      await app2.registerGuarantee({
        guaranteeId: 'GU-8', member: 'P8', policyCurrency: 'USD', capMinor: 50000,
        shareBp: 10000, scope: { H1: ['visit'] }, validTo: '2026-12-31',
      });
      await app2.registerRate({ foreign: 'CNY', policy: 'USD', asOf: '2026-12-04', ratioNumerator: 100, ratioDenominator: 1000 });
      await app2.submitLine({ caseId: 'GU-8', billFrom: 'H1', chargeNo: '1', kind: 'visit', currency: 'CNY', minor: 900000, serviceDay: '2026-12-04' });
      const soft = app2.ledger('GU-8').occupancy;
      assert.equal(soft.billedAwaitingAdjudicationMinor, 90000);
      assert.equal(soft.totalOccupiedMinor, 90000);
      assert.equal(soft.overCapMinor, 40000);
    } finally {
      await rm(dir2, { recursive: true, force: true });
    }
  } finally {
    await rm(dataDir, { recursive: true, force: true });
  }
});

test('转院后原院不能新增保留额，但转出前合规费用仍占用担保', async () => {
  const { app, dataDir } = await newApp();
  try {
    await seedGuarantee(app);
    // 原院先保留一笔未来服务
    const held = await app.holdReservation({
      caseId: 'GU-6', hospital: 'H1', kind: 'lab', serviceDay: '2026-12-06',
      estimateForeignMinor: 100000, currency: 'CNY', clientRef: 'future',
    });

    const handoff = await app.registerHandoff({
      caseId: 'GU-6', fromHospital: 'H1', toHospital: 'H2',
      approvedAt: '2026-12-05T09:30:00+08:00',
      depositCurrency: 'CNY', depositMinor: 48000,
    });
    assert.deepEqual(handoff.releasedReservations, [held.rid]); // 确定用不到的保留额释放给接收院
    // 释放后共同上限全额可用，接收院可以申请新的保留额
    assert.equal(app.ledger('GU-6').occupancy.heldReservationsMinor, 0);
    assert.equal(app.ledger('GU-6').occupancy.availableMinor, 160000);
    const receiverHeld = await app.holdReservation({
      caseId: 'GU-6', hospital: 'H2', kind: 'room', serviceDay: '2026-12-07',
      estimateForeignMinor: 100000, currency: 'CNY', clientRef: 'receiver-room',
    });
    assert.equal(receiverHeld.status, 'held');

    await expectError(
      app.holdReservation({ caseId: 'GU-6', hospital: 'H1', kind: 'lab', serviceDay: '2026-12-06', estimateForeignMinor: 1000, currency: 'CNY', clientRef: 'x' }),
      'TRANSFEROR_LOCKED',
    );
    await expectError(
      app.submitLine({ caseId: 'GU-6', billFrom: 'H1', chargeNo: '900', kind: 'lab', currency: 'CNY', minor: 1000, serviceDay: '2026-12-06' }),
      'TRANSFEROR_LOCKED',
    );

    // 转出之前（服务发生日 <= 批准日）实际发生的费用仍可入账并占用
    const before = await app.submitLine({
      caseId: 'GU-6', billFrom: 'H1', chargeNo: '180', kind: 'lab', currency: 'CNY',
      minor: 310000, serviceDay: '2026-12-04',
    });
    assert.equal(before.estimatedCoveredPolicyMinor, 34224);
    assert.equal(app.ledger('GU-6').occupancy.lineOccupancyMinor, 34224);

    // 接收院可以正常开单
    const receiver = await app.submitLine({
      caseId: 'GU-6', billFrom: 'H2', chargeNo: '180', kind: 'room', currency: 'CNY',
      minor: 680000, serviceDay: '2026-12-05',
    });
    assert.equal(receiver.estimatedCoveredPolicyMinor, 77248); // 96560 * 80%
  } finally {
    await rm(dataDir, { recursive: true, force: true });
  }
});

test('更正票据：未结先修正承诺，有款已到记待退回，真实退回前不释放', async () => {
  const { app, dataDir } = await newApp();
  try {
    await seedGuarantee(app);
    await app.submitLine({ caseId: 'GU-6', billFrom: 'H1', chargeNo: '180', kind: 'lab', currency: 'CNY', minor: 310000, serviceDay: '2026-12-04' });
    await app.adjudicate({ billFrom: 'H1', chargeNo: '180', adjudicatedPolicyMinor: 34224, adjudicatedBy: 'INS-1' });

    // 网关先处理中，再到账，复用同一付款引用
    let receipt = await app.recordReceipt({ ref: 'transfer-T6', cycle: 'close-12-07', confirmed: false, billFrom: 'H1', chargeNo: '180', policyMinor: 32000 });
    assert.equal(receipt.status, 'processing');
    const lineDuring = findLine(app.state, 'H1', '180');
    assert.equal(lineDuring.paidPolicyMinor, 0); // 处理中不记到款
    receipt = await app.recordReceipt({ ref: 'transfer-T6', cycle: 'close-12-07', confirmed: true, billFrom: 'H1', chargeNo: '180', policyMinor: 32000 });
    assert.equal(receipt.status, 'paid_confirmed');
    const linePaid = findLine(app.state, 'H1', '180');
    assert.equal(linePaid.paidPolicyMinor, 32000);
    assert.equal(activeOccupancy(linePaid), 2224); // 34224 - 32000

    // 医院更正：310000 -> 270000（同发生日汇率）
    const correction = await app.submitLine({ caseId: 'GU-6', billFrom: 'H1', chargeNo: '186', kind: 'lab', currency: 'CNY', minor: 270000, replaces: '180', serviceDay: '2026-12-04' });
    assert.equal(correction.chargePolicyMinor, 37260);
    assert.equal(correction.estimatedCoveredPolicyMinor, 29808);
    assert.equal(correction.supersession.carriedPaidPolicyMinor, 32000);
    assert.equal(correction.supersession.provisionalRefundDuePolicyMinor, 2192); // 32000 - 29808

    const old = findLine(app.state, 'H1', '180');
    const next = findLine(app.state, 'H1', '186');
    assert.equal(old.status, 'superseded');
    assert.equal(next.paidPolicyMinor, 32000);
    assert.equal(next.refundDuePolicyMinor, 2192);
    // 占用 = max(0, 29808 - 32000) + 2192 = 2192：钱没真实退回，接收院不可用
    assert.equal(activeOccupancy(next), 2192);

    // 真实退回回执（复用付款引用体系中的退款记录）后才释放
    await app.recordReceipt({ ref: 'transfer-T6-r', cycle: 'close-12-09', confirmed: true, billFrom: 'H1', chargeNo: '186', policyMinor: 2192, kind: '退款' });
    const afterRefund = findLine(app.state, 'H1', '186');
    assert.equal(afterRefund.paidPolicyMinor, 32000 - 2192);
    assert.equal(afterRefund.refundDuePolicyMinor, 0);
    assert.equal(activeOccupancy(afterRefund), 0);

    // 超退被拒绝，防止给患者重复退款
    await expectError(
      app.recordReceipt({ ref: 'transfer-T6-r2', confirmed: true, billFrom: 'H1', chargeNo: '186', policyMinor: 1, kind: '退款' }),
      'REFUND_EXCEEDS_DUE',
    );
  } finally {
    await rm(dataDir, { recursive: true, force: true });
  }
});

test('撤销：未结撤销立即释放，有款撤销转为待退回', async () => {
  const { app, dataDir } = await newApp();
  try {
    await seedGuarantee(app);
    await app.submitLine({ caseId: 'GU-6', billFrom: 'H1', chargeNo: '180', kind: 'lab', currency: 'CNY', minor: 310000, serviceDay: '2026-12-04' });
    const voided = await app.voidLine({ billFrom: 'H1', chargeNo: '180' });
    assert.equal(voided.refundDuePolicyMinor, 0);
    assert.equal(app.ledger('GU-6').occupancy.lineOccupancyMinor, 0);

    await app.submitLine({ caseId: 'GU-6', billFrom: 'H1', chargeNo: '181', kind: 'lab', currency: 'CNY', minor: 310000, serviceDay: '2026-12-04' });
    await app.adjudicate({ billFrom: 'H1', chargeNo: '181', adjudicatedPolicyMinor: 34224, adjudicatedBy: 'INS-1' });
    await app.recordReceipt({ ref: 'pay-181', confirmed: true, billFrom: 'H1', chargeNo: '181', policyMinor: 34224 });
    const voidedPaid = await app.voidLine({ billFrom: 'H1', chargeNo: '181' });
    assert.equal(voidedPaid.refundDuePolicyMinor, 34224);
    const summary = app.ledger('GU-6').occupancy;
    // 承诺已撤销所以行承诺归零，但待真实退回的 34224 仍冻结担保
    assert.equal(summary.refundsAwaitingReturnMinor, 34224);
    assert.equal(summary.totalOccupiedMinor, 34224);
    assert.equal(summary.availableMinor, 160000 - 34224);
  } finally {
    await rm(dataDir, { recursive: true, force: true });
  }
});

test('两院恰好同号票据靠复合键区分，退款不会抵错票', async () => {
  const { app, dataDir } = await newApp();
  try {
    await seedGuarantee(app);
    await app.submitLine({ caseId: 'GU-6', billFrom: 'H1', chargeNo: '180', kind: 'lab', currency: 'CNY', minor: 310000, serviceDay: '2026-12-04' });
    await app.submitLine({ caseId: 'GU-6', billFrom: 'H2', chargeNo: '180', kind: 'room', currency: 'CNY', minor: 680000, serviceDay: '2026-12-05' });
    assert.notEqual(findLine(app.state, 'H1', '180').lineKey, findLine(app.state, 'H2', '180').lineKey);
    assert.equal(lineKeyOf('H1', '180'), 'H1#180');

    // 同院同号重复开票被拒
    await expectError(
      app.submitLine({ caseId: 'GU-6', billFrom: 'H1', chargeNo: '180', kind: 'lab', currency: 'CNY', minor: 100, serviceDay: '2026-12-04' }),
      'CHARGE_NO_DUPLICATE',
    );
    // 回执指向不存在的复合键被拒
    await expectError(
      app.recordReceipt({ ref: 'x', confirmed: true, billFrom: 'H9', chargeNo: '180', policyMinor: 1 }),
      'NOT_FOUND',
    );
  } finally {
    await rm(dataDir, { recursive: true, force: true });
  }
});

test('同一发生日没有签约汇率时保留待核价责任，不用前一日汇率', async () => {
  const { app, dataDir } = await newApp();
  try {
    await seedGuarantee(app); // 只有 12-04、12-05 的汇率
    const pending = await app.submitLine({ caseId: 'GU-6', billFrom: 'H2', chargeNo: '200', kind: 'room', currency: 'CNY', minor: 500000, serviceDay: '2026-12-06' });
    assert.equal(pending.pricingStatus, 'pending');
    assert.equal(pending.estimatedCoveredPolicyMinor, null);
    const summary = app.ledger('GU-6').occupancy;
    assert.equal(summary.lineOccupancyMinor, 0);
    assert.equal(summary.pendingPricingLiability.lines.length, 1);

    await expectError(
      app.adjudicate({ billFrom: 'H2', chargeNo: '200', adjudicatedPolicyMinor: 100, adjudicatedBy: 'INS-1' }),
      'AWAITING_PRICING',
    );

    // 后补当日汇率后可补核价
    await app.registerRate({ foreign: 'CNY', policy: 'USD', asOf: '2026-12-06', ratioNumerator: 140, ratioDenominator: 1000 });
    const repriced = await app.repricePending({ caseId: 'GU-6', serviceDay: '2026-12-06' });
    assert.equal(repriced.lines[0].eligiblePolicyMinor, 56000); // 500000*140/1000=70000, *80%=56000
    const line = findLine(app.state, 'H2', '200');
    assert.equal(line.pricingStatus, 'priced');
  } finally {
    await rm(dataDir, { recursive: true, force: true });
  }
});

test('押金不能既抵自付又算作保险支付', async () => {
  const { app, dataDir } = await newApp();
  try {
    await seedGuarantee(app);
    await app.registerHandoff({ caseId: 'GU-6', fromHospital: 'H1', toHospital: 'H2', approvedAt: '2026-12-05T09:30:00+08:00', depositCurrency: 'CNY', depositMinor: 48000 });
    const deposit = await app.receiveDeposit({ caseId: 'GU-6', hospital: 'H1', currency: 'CNY', amountMinor: 48000 });
    await app.submitLine({ caseId: 'GU-6', billFrom: 'H1', chargeNo: '180', kind: 'lab', currency: 'CNY', minor: 310000, serviceDay: '2026-12-04' });
    await app.adjudicate({ billFrom: 'H1', chargeNo: '180', adjudicatedPolicyMinor: 34224, adjudicatedBy: 'INS-1' });
    const line = findLine(app.state, 'H1', '180');
    const selfPay = line.chargePolicyMinor - line.adjudicatedPolicyMinor; // 42780-34224=8556 USD

    // 押金按发生日汇率换算：48000 * 138/1000 = 6624 USD，只能冲自付
    const applied = await app.applyDeposit({ depositId: deposit.depositId, billFrom: 'H1', chargeNo: '180', foreignMinor: 48000 });
    assert.equal(applied.policyMinor, 6624);
    assert.ok(applied.policyMinor <= selfPay);

    // 再冲一次超过自付额 -> 双重占用被拒绝
    const secondDeposit = await app.receiveDeposit({ caseId: 'GU-6', hospital: 'H1', currency: 'CNY', amountMinor: 100000 });
    await expectError(
      app.applyDeposit({ depositId: secondDeposit.depositId, billFrom: 'H1', chargeNo: '180', foreignMinor: 100000 }),
      'DEPOSIT_DOUBLE_DIP',
    );

    const statement = app.patientStatement('GU-6');
    assert.equal(statement.totals.depositAppliedPolicyMinor, 6624);
    assert.equal(statement.totals.insuranceCommittedOpenPolicyMinor, 34224);
  } finally {
    await rm(dataDir, { recursive: true, force: true });
  }
});

test('更正票缺签约汇率：血脉到款先全额冻结，补汇率后重算待退', async () => {
  const { app, dataDir } = await newApp();
  try {
    await seedGuarantee(app);
    await app.submitLine({ caseId: 'GU-6', billFrom: 'H2', chargeNo: '500', kind: 'room', currency: 'CNY', minor: 680000, serviceDay: '2026-12-05' });
    await app.adjudicate({ billFrom: 'H2', chargeNo: '500', adjudicatedPolicyMinor: 77248, adjudicatedBy: 'INS-1' });
    await app.recordReceipt({ ref: 'pay-500', confirmed: true, billFrom: 'H2', chargeNo: '500', policyMinor: 77248 });

    // 更正票发生日 12-08 尚无汇率
    const pendingCorrection = await app.submitLine({
      caseId: 'GU-6', billFrom: 'H2', chargeNo: '501', kind: 'room', currency: 'CNY',
      minor: 600000, replaces: '500', serviceDay: '2026-12-08',
    });
    assert.equal(pendingCorrection.pricingStatus, 'pending');
    const successor = findLine(app.state, 'H2', '501');
    assert.equal(successor.paidPolicyMinor, 77248);
    // 待核价期间可覆盖额未知，血脉到款全额冻结为待退回
    assert.equal(successor.refundDuePolicyMinor, 77248);
    assert.equal(activeOccupancy(successor), 77248);

    // 后补当日汇率：600000 * 140/1000 = 84000，*80% = 67200；待退 = 77248 - 67200 = 10048
    await app.registerRate({ foreign: 'CNY', policy: 'USD', asOf: '2026-12-08', ratioNumerator: 140, ratioDenominator: 1000 });
    const repriced = await app.repricePending({ caseId: 'GU-6', serviceDay: '2026-12-08' });
    assert.equal(repriced.lines[0].eligiblePolicyMinor, 67200);
    const after = findLine(app.state, 'H2', '501');
    assert.equal(after.refundDuePolicyMinor, 10048);
    assert.equal(activeOccupancy(after), 10048);
  } finally {
    await rm(dataDir, { recursive: true, force: true });
  }
});

test('恢复：事件回放重建同一状态，同号票据仍可识别', async () => {
  const { app, dataDir } = await newApp();
  try {
    await seedGuarantee(app);
    await app.registerHandoff({ caseId: 'GU-6', fromHospital: 'H1', toHospital: 'H2', approvedAt: '2026-12-05T09:30:00+08:00' });
    await app.submitLine({ caseId: 'GU-6', billFrom: 'H1', chargeNo: '180', kind: 'lab', currency: 'CNY', minor: 310000, serviceDay: '2026-12-04' });
    await app.submitLine({ caseId: 'GU-6', billFrom: 'H2', chargeNo: '180', kind: 'room', currency: 'CNY', minor: 680000, serviceDay: '2026-12-05' });
    await app.adjudicate({ billFrom: 'H1', chargeNo: '180', adjudicatedPolicyMinor: 34224, adjudicatedBy: 'INS-1' });
    await app.recordReceipt({ ref: 'transfer-T6', confirmed: true, billFrom: 'H1', chargeNo: '180', policyMinor: 32000 });

    const rawEvents = await readFile(join(dataDir, 'events.log'), 'utf8');
    const events = rawEvents.split('\n').filter(Boolean).map((line) => JSON.parse(line));
    const restored = replay(events);
    assert.equal(findLine(restored, 'H1', '180').paidPolicyMinor, 32000);
    assert.equal(findLine(restored, 'H2', '180').lineKey, 'H2#180');
    assert.equal(restored.handoffs.get('GU-6').toHospital, 'H2');

    const reborn = new DirectPayApp(dataDir);
    await reborn.start();
    assert.equal(reborn.ledger('GU-6').occupancy.realizedPaidMinor, 32000);
    // 回放后序列号继续递增，新事件编号不冲突
    const more = await reborn.submitLine({ caseId: 'GU-6', billFrom: 'H2', chargeNo: '201', kind: 'lab', currency: 'CNY', minor: 1000, serviceDay: '2026-12-05' });
    assert.ok(more.lineKey);
  } finally {
    await rm(dataDir, { recursive: true, force: true });
  }
});

test('网关处理中 -> 拒付 -> 重新到账的引用生命周期，承诺不被错误释放', async () => {
  const { app, dataDir } = await newApp();
  try {
    await seedGuarantee(app);
    await app.submitLine({ caseId: 'GU-6', billFrom: 'H1', chargeNo: '180', kind: 'lab', currency: 'CNY', minor: 310000, serviceDay: '2026-12-04' });
    await app.adjudicate({ billFrom: 'H1', chargeNo: '180', adjudicatedPolicyMinor: 34224, adjudicatedBy: 'INS-1' });

    await app.recordReceipt({ ref: 'pay-x', confirmed: false, billFrom: 'H1', chargeNo: '180', policyMinor: 34224 });
    assert.equal(findLine(app.state, 'H1', '180').paidPolicyMinor, 0);
    // 拒付：承诺仍占用担保
    const rejected = await app.recordReceipt({ ref: 'pay-x', rejected: true, confirmed: false, billFrom: 'H1', chargeNo: '180', policyMinor: 34224, reason: 'account_closed' });
    assert.equal(rejected.status, 'rejected');
    const lineRejected = findLine(app.state, 'H1', '180');
    assert.equal(lineRejected.paidPolicyMinor, 0);
    assert.equal(activeOccupancy(lineRejected), 34224);
    assert.equal(app.ledger('GU-6').occupancy.rejectedReceiptMinor, 34224);

    // 终态回执不能再被处理中改写
    await expectError(
      app.recordReceipt({ ref: 'pay-x', confirmed: false, billFrom: 'H1', chargeNo: '180', policyMinor: 34224 }),
      'RECEIPT_TERMINAL',
    );
    // 重试拒付回执是幂等的
    const duplicate = await app.recordReceipt({ ref: 'pay-x', rejected: true, confirmed: false, billFrom: 'H1', chargeNo: '180', policyMinor: 34224 });
    assert.equal(duplicate.ignored, true);

    // 保险方换新引用重新发起付款并到账
    await app.recordReceipt({ ref: 'pay-x-retry', confirmed: true, billFrom: 'H1', chargeNo: '180', policyMinor: 34224 });
    assert.equal(findLine(app.state, 'H1', '180').paidPolicyMinor, 34224);
  } finally {
    await rm(dataDir, { recursive: true, force: true });
  }
});

test('并发提交的命令被串行化，共同上限不会用出两份', async () => {
  const { app, dataDir } = await newApp();
  try {
    await app.registerGuarantee({
      guaranteeId: 'GU-C', member: 'P', policyCurrency: 'USD', capMinor: 100000,
      shareBp: 10000, scope: { H1: ['visit'], H2: ['visit'] }, validTo: '2026-12-31',
    });
    await app.registerRate({ foreign: 'CNY', policy: 'USD', asOf: '2026-12-04', ratioNumerator: 100, ratioDenominator: 1000 });
    // 同时发起两个保留额请求，各要 80000：只有一个能成功
    const attempts = await Promise.allSettled([
      app.holdReservation({ caseId: 'GU-C', hospital: 'H1', kind: 'visit', serviceDay: '2026-12-04', estimateForeignMinor: 800000, currency: 'CNY', clientRef: 'a' }),
      app.holdReservation({ caseId: 'GU-C', hospital: 'H2', kind: 'visit', serviceDay: '2026-12-04', estimateForeignMinor: 800000, currency: 'CNY', clientRef: 'b' }),
    ]);
    const fulfilled = attempts.filter((item) => item.status === 'fulfilled');
    const rejected = attempts.filter((item) => item.status === 'rejected');
    assert.equal(fulfilled.length, 1);
    assert.equal(rejected.length, 1);
    assert.equal(rejected[0].reason.code, 'CAP_INSUFFICIENT');
    assert.equal(app.ledger('GU-C').occupancy.heldReservationsMinor, 80000);
  } finally {
    await rm(dataDir, { recursive: true, force: true });
  }
});

test('医院视角只能看本院行项目', async () => {
  const { app, dataDir } = await newApp();
  try {
    await seedGuarantee(app);
    await app.submitLine({ caseId: 'GU-6', billFrom: 'H1', chargeNo: '180', kind: 'lab', currency: 'CNY', minor: 310000, serviceDay: '2026-12-04' });
    await app.submitLine({ caseId: 'GU-6', billFrom: 'H2', chargeNo: '180', kind: 'room', currency: 'CNY', minor: 680000, serviceDay: '2026-12-05' });
    const h2 = app.hospitalGuaranteeView('GU-6', 'H2');
    assert.deepEqual(h2.lines.map((line) => line.billFrom), ['H2']);
    assert.equal(h2.lines[0].chargeNo, '180');
    assert.equal(h2.guarantee.hospitalScope.includes('room'), true);
  } finally {
    await rm(dataDir, { recursive: true, force: true });
  }
});
