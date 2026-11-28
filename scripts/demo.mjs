/**
 * 端到端演示：把 fixtures/ 下五份合成来源资料灌入直付办理后端，
 * 围绕同一张担保 GU-6 走完“原院保留/开单 -> 核付 -> 网关处理中/到账
 * -> 转院登记 -> 接收院同号开单 -> 更正票据/退款 -> 押金冲抵 -> 待核价 -> 患者对账”。
 *
 * 用法：node scripts/demo.mjs [数据目录]
 * 不传目录时使用临时空目录并在结束后清理。
 */
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DirectPayApp } from '../lib/commands.mjs';
import { readRecords } from '../lib/records.mjs';

const section = (title) => console.log(`\n=== ${title} ===`);
const show = (value) => console.log(JSON.stringify(value, null, 2));

async function main() {
  const dataDir = process.argv[2] ?? (await mkdtemp(join(tmpdir(), 'directpay-demo-')));
  const app = new DirectPayApp(dataDir);
  await app.start();

  const [guarantees, rates, charges, gateway, handoffs] = await Promise.all([
    readRecords('guarantee'),
    readRecords('rate'),
    readRecords('charge'),
    readRecords('gateway'),
    readRecords('handoff'),
  ]);

  section('1. 保险方登记担保与服务发生日签约汇率');
  for (const guarantee of guarantees) {
    await app.registerGuarantee({
      guaranteeId: guarantee.id,
      member: guarantee.member,
      policyCurrency: guarantee.policyCurrency,
      capMinor: guarantee.capMinor,
      shareBp: guarantee.shareBp,
      scope: guarantee.scope,
      validTo: guarantee.validTo,
    });
  }
  for (const rate of rates) {
    await app.registerRate({
      id: rate.id,
      foreign: rate.foreign,
      policy: rate.policy,
      asOf: rate.asOf,
      ratioNumerator: rate.ratioNumerator,
      ratioDenominator: rate.ratioDenominator,
    });
  }
  show(app.ledger('GU-6').guarantee);

  section('2. 转院前：原院 H1 为计划服务保留额度并提交 180 号账单');
  const reservation = await app.holdReservation({
    caseId: 'GU-6',
    hospital: 'H1',
    kind: 'lab',
    serviceDay: '2026-12-04',
    estimateForeignMinor: 310000,
    currency: 'CNY',
    clientRef: 'pre-transfer-lab',
  });
  show(reservation);
  const firstCharge = charges.find((charge) => charge.id === 'C1');
  show(
    await app.submitLine({
      caseId: firstCharge.caseId,
      billFrom: firstCharge.billFrom,
      chargeNo: firstCharge.chargeNo,
      kind: firstCharge.kind,
      currency: firstCharge.currency,
      minor: firstCharge.minor,
      serviceDay: firstCharge.serviceDay,
      occurredAt: firstCharge.occurredAt,
      reservationRid: reservation.rid,
    }),
  );

  section('3. 保险方核付 H1/180，网关先处理中再补到账（复用同一付款引用 transfer-T6）');
  show(await app.adjudicate({ billFrom: 'H1', chargeNo: '180', adjudicatedPolicyMinor: 34224, adjudicatedBy: 'INS-DESK' }));
  const processing = gateway.find((receipt) => receipt.id === 'GW-6');
  show(
    await app.recordReceipt({
      ref: processing.ref,
      cycle: processing.cycle,
      confirmed: false,
      billFrom: processing.billFrom,
      chargeNo: processing.chargeNo,
      policyMinor: processing.policyMinor,
    }),
  );
  show(
    await app.recordReceipt({
      ref: processing.ref,
      cycle: processing.cycle,
      confirmed: true,
      billFrom: processing.billFrom,
      chargeNo: processing.chargeNo,
      policyMinor: processing.policyMinor,
    }),
  );

  section('4. 服务台登记转院（含原院已收押金事实），原院新保留额被锁');
  const handoff = handoffs[0];
  show(
    await app.registerHandoff({
      caseId: handoff.caseId,
      fromHospital: handoff.fromHospital,
      toHospital: handoff.toHospital,
      approvedAt: handoff.approvedAt,
      depositCurrency: handoff.depositCurrency,
      depositMinor: handoff.depositMinor,
    }),
  );
  const deposit = await app.receiveDeposit({
    caseId: handoff.caseId,
    hospital: handoff.fromHospital,
    currency: handoff.depositCurrency,
    amountMinor: handoff.depositMinor,
    note: '原院转院前收取的患者押金',
  });
  show(deposit);
  try {
    await app.holdReservation({
      caseId: 'GU-6', hospital: 'H1', kind: 'lab', serviceDay: '2026-12-09',
      estimateForeignMinor: 1000, currency: 'CNY', clientRef: 'after-transfer',
    });
  } catch (error) {
    show({ 被拒绝: error.code, 原因: error.message });
  }

  section('5. 接收院 H2 提交恰好同号的 180 账单（复合键 H2#180，不会抵错票）');
  const receiverCharge = charges.find((charge) => charge.id === 'C2');
  show(
    await app.submitLine({
      caseId: receiverCharge.caseId,
      billFrom: receiverCharge.billFrom,
      chargeNo: receiverCharge.chargeNo,
      kind: receiverCharge.kind,
      currency: receiverCharge.currency,
      minor: receiverCharge.minor,
      serviceDay: receiverCharge.serviceDay,
      occurredAt: receiverCharge.occurredAt,
    }),
  );
  const receiverProcessing = gateway.find((receipt) => receipt.id === 'GW-9');
  show(
    await app.recordReceipt({
      ref: receiverProcessing.ref,
      cycle: receiverProcessing.cycle,
      confirmed: receiverProcessing.confirmed,
      billFrom: receiverProcessing.billFrom,
      chargeNo: receiverProcessing.chargeNo,
      policyMinor: receiverProcessing.policyMinor,
    }),
  );

  section('6. 原院更正 180 -> 186：已到款超过新承诺的部分记为待退回');
  const correction = charges.find((charge) => charge.id === 'C1-R');
  show(
    await app.submitLine({
      caseId: correction.caseId,
      billFrom: correction.billFrom,
      chargeNo: correction.chargeNo,
      kind: correction.kind,
      currency: correction.currency,
      minor: correction.minor,
      replaces: correction.replaces,
      serviceDay: correction.serviceDay,
    }),
  );
  const refundReceipt = gateway.find((receipt) => receipt.id === 'GW-11');
  // 来源资料里退款回执沿用原付款引用 transfer-T6，但本系统的不变量是
  // “一个付款引用绑定一张票、一个收付方向”：退款随血脉落到更正票 186、方向相反，
  // 因此使用独立退款引用，并把来源回执编号 GW-11 记录在 cycle 中可追溯。
  // 另外来源金额 3750 与按计价证据重算的待退义务不一致时，系统拒绝超退，只接受 2192。
  const refundDue = app.ledger('GU-6').lines.find((line) => line.lineKey === 'H1#186').refundDuePolicyMinor;
  show({
    来源回执: refundReceipt.id,
    来源申报退款政策币: refundReceipt.policyMinor,
    系统按计价证据确认的待退回: refundDue,
    处理: refundReceipt.policyMinor > refundDue ? '拒绝超退部分，仅入账真实义务额' : '全额入账',
  });
  show(
    await app.recordReceipt({
      ref: `${refundReceipt.ref}-refund-${refundReceipt.id}`,
      cycle: `${refundReceipt.cycle}/${refundReceipt.id}`,
      confirmed: refundReceipt.confirmed,
      billFrom: 'H1',
      chargeNo: correction.chargeNo, // 退款义务随票据血脉落到更正票 186
      policyMinor: Math.min(refundReceipt.policyMinor, refundDue),
      kind: refundReceipt.kind,
    }),
  );

  section('7. 押金只冲患者自付，不能算作保险支付');
  show(
    await app.applyDeposit({
      depositId: deposit.depositId,
      billFrom: 'H1',
      chargeNo: '186',
      foreignMinor: handoff.depositMinor,
    }),
  );

  section('8. 无签约汇率的发生日：保留待核价责任，不用前一日汇率');
  const pending = await app.submitLine({
    caseId: 'GU-6',
    billFrom: 'H2',
    chargeNo: '300',
    kind: 'room',
    currency: 'CNY',
    minor: 500000,
    serviceDay: '2026-12-10',
  });
  show(pending);
  show(app.ledger('GU-6').occupancy.pendingPricingLiability);

  section('9. 额度去向（服务台/保险方账本）');
  show(app.ledger('GU-6').occupancy);

  section('10. 接收院视角：只看本院行项目与可用直付额');
  const receiverView = app.hospitalGuaranteeView('GU-6', 'H2');
  show({
    availability: receiverView.availability,
    lineKeys: receiverView.lines.map((line) => line.lineKey),
    scope: receiverView.guarantee.hospitalScope,
  });

  section('11. 患者对账：押金/自付/保险代付分别如何冲抵');
  show(app.patientStatement('GU-6'));

  if (!process.argv[2]) await rm(dataDir, { recursive: true, force: true });
  console.log(`\n演示完成，数据目录：${dataDir}`);
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
