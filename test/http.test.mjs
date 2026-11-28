import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { buildApp, ROUTES } from '../lib/http.mjs';

async function startServer() {
  const dataDir = await mkdtemp(join(tmpdir(), 'directpay-http-'));
  const { app, server } = await buildApp(dataDir);
  await new Promise((resolve) => server.listen(0, resolve));
  const port = server.address().port;
  const base = `http://127.0.0.1:${port}`;
  return {
    app,
    base,
    dataDir,
    close: () => new Promise((resolve) => server.close(() => rm(dataDir, { recursive: true, force: true }).then(resolve))),
  };
}

const ACTOR = {
  insurer: { 'x-actor-role': 'insurer', 'x-actor-id': 'INS-1' },
  desk: { 'x-actor-role': 'desk', 'x-actor-id': 'DESK-1' },
  h1: { 'x-actor-role': 'hospital', 'x-actor-id': 'H1' },
  h2: { 'x-actor-role': 'hospital', 'x-actor-id': 'H2' },
  patient: { 'x-actor-role': 'patient', 'x-actor-id': 'SYN-P50' },
};

async function call(base, route, actor, body = {}, method = 'POST') {
  const res = await fetch(base + route, {
    method,
    headers: { 'content-type': 'application/json', ...actor },
    body: method === 'GET' ? undefined : JSON.stringify(body),
  });
  const json = await res.json();
  return { status: res.status, json };
}

test('健康检查与缺身份拒绝', async () => {
  const harness = await startServer();
  try {
    const health = await fetch(harness.base + '/health');
    assert.equal(health.status, 200);

    const res = await fetch(harness.base + ROUTES.guarantees, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{}',
    });
    assert.equal(res.status, 401);
  } finally {
    await harness.close();
  }
});

test('角色边界：医院不能登记担保，保险方不能替医院开单', async () => {
  const harness = await startServer();
  try {
    const deniedGuarantee = await call(harness.base, ROUTES.guarantees, ACTOR.h1, {});
    assert.equal(deniedGuarantee.status, 403);
    const deniedBill = await call(harness.base, ROUTES.bills, ACTOR.insurer, {});
    assert.equal(deniedBill.status, 403);
  } finally {
    await harness.close();
  }
});

test('端到端：担保 -> 汇率 -> 两院并行账单 -> 核付 -> 网关 -> 视角隔离', async () => {
  const harness = await startServer();
  try {
    const guarantee = {
      guaranteeId: 'GU-6', member: 'SYN-P50', policyCurrency: 'USD', capMinor: 160000,
      shareBp: 8000, scope: { H1: ['visit', 'lab'], H2: ['visit', 'lab', 'room'] }, validTo: '2026-12-15',
    };
    const reg = await call(harness.base, ROUTES.guarantees, ACTOR.insurer, guarantee);
    assert.equal(reg.status, 201);

    const rate1 = await call(harness.base, ROUTES.rates, ACTOR.insurer, {
      foreign: 'CNY', policy: 'USD', asOf: '2026-12-04', ratioNumerator: 138, ratioDenominator: 1000,
    });
    assert.equal(rate1.status, 201);
    await call(harness.base, ROUTES.rates, ACTOR.insurer, {
      foreign: 'CNY', policy: 'USD', asOf: '2026-12-05', ratioNumerator: 142, ratioDenominator: 1000,
    });

    // H1 开 180 号票
    const h1Bill = await call(harness.base, ROUTES.bills, ACTOR.h1, {
      caseId: 'GU-6', chargeNo: '180', kind: 'lab', currency: 'CNY', minor: 310000, serviceDay: '2026-12-04',
    });
    assert.equal(h1Bill.status, 201);
    assert.equal(h1Bill.json.estimatedCoveredPolicyMinor, 34224);

    // H2 也开 180 号票：复合键区分，互不冲突
    const h2Bill = await call(harness.base, ROUTES.bills, ACTOR.h2, {
      caseId: 'GU-6', chargeNo: '180', kind: 'room', currency: 'CNY', minor: 680000, serviceDay: '2026-12-05',
    });
    assert.equal(h2Bill.status, 201);
    assert.equal(h2Bill.json.estimatedCoveredPolicyMinor, 77248);

    // 医院视角只能看本院
    const h1View = await call(harness.base, `${ROUTES.hospitalGuarantee}?guaranteeId=GU-6`, ACTOR.h1, {}, 'GET');
    assert.equal(h1View.status, 200);
    assert.deepEqual(h1View.json.lines.map((line) => line.billFrom), ['H1']);
    const h2View = await call(harness.base, `${ROUTES.hospitalGuarantee}?guaranteeId=GU-6`, ACTOR.h2, {}, 'GET');
    assert.deepEqual(h2View.json.lines.map((line) => line.billFrom), ['H2']);

    // 核付与网关到账
    const adj = await call(harness.base, ROUTES.adjudications, ACTOR.insurer, {
      billFrom: 'H1', chargeNo: '180', adjudicatedPolicyMinor: 34224,
    });
    assert.equal(adj.status, 200);
    const processing = await call(harness.base, ROUTES.receipts, ACTOR.insurer, {
      ref: 'transfer-T6', confirmed: false, billFrom: 'H1', chargeNo: '180', policyMinor: 32000,
    });
    assert.equal(processing.json.status, 'processing');
    const paid = await call(harness.base, ROUTES.receipts, ACTOR.insurer, {
      ref: 'transfer-T6', confirmed: true, billFrom: 'H1', chargeNo: '180', policyMinor: 32000,
    });
    assert.equal(paid.json.status, 'paid_confirmed');

    // 重试同 ref 指向另一张票被拒
    const mismatch = await call(harness.base, ROUTES.receipts, ACTOR.insurer, {
      ref: 'transfer-T6', confirmed: true, billFrom: 'H2', chargeNo: '180', policyMinor: 1,
    });
    assert.equal(mismatch.status, 409);
    assert.equal(mismatch.json.error.code, 'RECEIPT_REF_MISMATCH');

    // 服务台/保险方可以看完整额度去向
    const ledger = await call(harness.base, `${ROUTES.ledger}?guaranteeId=GU-6`, ACTOR.desk, {}, 'GET');
    assert.equal(ledger.status, 200);
    assert.equal(ledger.json.occupancy.realizedPaidMinor, 32000);
    assert.equal(ledger.json.lines.length, 2);

    // 患者视角
    const statement = await call(harness.base, `${ROUTES.patient}?guaranteeId=GU-6`, ACTOR.patient, {}, 'GET');
    assert.equal(statement.status, 200);
    assert.equal(statement.json.totals.insuranceRealizedPolicyMinor, 32000);

    // 医院不能看完整账本，也不能看患者对账单
    const hospitalLedger = await call(harness.base, `${ROUTES.ledger}?guaranteeId=GU-6`, ACTOR.h1, {}, 'GET');
    assert.equal(hospitalLedger.status, 403);
    const hospitalPatient = await call(harness.base, `${ROUTES.patient}?guaranteeId=GU-6`, ACTOR.h1, {}, 'GET');
    assert.equal(hospitalPatient.status, 403);
  } finally {
    await harness.close();
  }
});

test('转院与押金的 HTTP 流程', async () => {
  const harness = await startServer();
  try {
    await call(harness.base, ROUTES.guarantees, ACTOR.insurer, {
      guaranteeId: 'GU-6', member: 'SYN-P50', policyCurrency: 'USD', capMinor: 160000,
      shareBp: 8000, scope: { H1: ['lab'], H2: ['lab', 'room'] }, validTo: '2026-12-15',
    });
    await call(harness.base, ROUTES.rates, ACTOR.insurer, {
      foreign: 'CNY', policy: 'USD', asOf: '2026-12-04', ratioNumerator: 138, ratioDenominator: 1000,
    });

    const handoff = await call(harness.base, ROUTES.handoffs, ACTOR.desk, {
      caseId: 'GU-6', fromHospital: 'H1', toHospital: 'H2', approvedAt: '2026-12-05T09:30:00+08:00',
      depositCurrency: 'CNY', depositMinor: 48000,
    });
    assert.equal(handoff.status, 201);

    const blocked = await call(harness.base, ROUTES.reservations, ACTOR.h1, {
      caseId: 'GU-6', kind: 'lab', serviceDay: '2026-12-06', estimateForeignMinor: 1000, currency: 'CNY', clientRef: 'x',
    });
    assert.equal(blocked.status, 422);
    assert.equal(blocked.json.error.code, 'TRANSFEROR_LOCKED');

    const deposit = await call(harness.base, ROUTES.deposits, ACTOR.desk, {
      caseId: 'GU-6', hospital: 'H1', currency: 'CNY', amountMinor: 48000,
    });
    assert.equal(deposit.status, 201);

    await call(harness.base, ROUTES.bills, ACTOR.h1, {
      caseId: 'GU-6', chargeNo: '180', kind: 'lab', currency: 'CNY', minor: 310000, serviceDay: '2026-12-04',
    });
    await call(harness.base, ROUTES.adjudications, ACTOR.insurer, {
      billFrom: 'H1', chargeNo: '180', adjudicatedPolicyMinor: 34224,
    });
    const applied = await call(harness.base, ROUTES.depositApply, ACTOR.desk, {
      depositId: deposit.json.depositId, billFrom: 'H1', chargeNo: '180', foreignMinor: 48000,
    });
    assert.equal(applied.status, 200);
    assert.equal(applied.json.policyMinor, 6624);
  } finally {
    await harness.close();
  }
});

test('非法 JSON 与未知路径返回规范错误', async () => {
  const harness = await startServer();
  try {
    const res = await fetch(harness.base + ROUTES.guarantees, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...ACTOR.insurer },
      body: 'not-json',
    });
    assert.equal(res.status, 400);
    const body = await res.json();
    assert.equal(body.error.code, 'INVALID_JSON');

    const missing = await call(harness.base, '/api/nope', ACTOR.desk, {});
    assert.equal(missing.status, 404);
  } finally {
    await harness.close();
  }
});
