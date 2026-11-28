import { applyBp, sumMinor } from './money.mjs';
import { convertMinor, rateKey } from './fx.mjs';

/**
 * 行项目的身份是“发票方 + 院方账单号”的复合键。
 * 两院恰好同号（如 H1/180 与 H2/180）也永远不会互相抵消。
 */
export function lineKeyOf(billFrom, chargeNo) {
  return `${billFrom}#${chargeNo}`;
}

export function effectiveShareBp(guarantee, kind) {
  return guarantee.shareByKind?.[kind] ?? guarantee.shareBp;
}

export function isLineEligible(guarantee, hospital, kind, serviceDay) {
  if (!guarantee) return { eligible: false, reason: 'GUARANTEE_UNKNOWN' };
  const kinds = guarantee.scope[hospital];
  if (!Array.isArray(kinds)) return { eligible: false, reason: 'HOSPITAL_OUT_OF_SCOPE' };
  if (!kinds.includes(kind)) return { eligible: false, reason: 'KIND_OUT_OF_SCOPE' };
  if (serviceDay > guarantee.validTo) return { eligible: false, reason: 'EXPIRED' };
  return { eligible: true, reason: null };
}

/**
 * 一条仍有效（active）行项目当前占用的担保额度（政策币最小单位）。
 *
 * C = 当前承诺：已核付用核付额，否则用提交时估算的可覆盖额（待核价为 0，另挂待核责任）。
 * P = 该票据血脉已实际到款（更正时随血脉带到新票）。
 * R = 已到款中确认应退回但尚未真实退回的部分（更正/撤销产生，仍冻结，不能给接收院当可用）。
 *
 * 占用 = max(0, C - P) + R
 */
export function activeOccupancy(line) {
  if (!line || line.status !== 'active') return 0;
  const commitment = line.adjudicated
    ? line.adjudicatedPolicyMinor
    : (line.eligiblePolicyMinor ?? 0);
  return Math.max(0, commitment - line.paidPolicyMinor) + line.refundDuePolicyMinor;
}

export function createInitialState() {
  return {
    guarantees: new Map(),
    rates: new Map(),
    reservations: new Map(),
    lines: new Map(),
    lineIndex: new Map(), // hospital -> chargeNo -> lineKey
    receipts: new Map(), // 保险方付款引用 ref -> 回执
    deposits: new Map(),
    depositApplications: [],
    handoffs: new Map(), // caseId(guaranteeId) -> handoff
    counters: { reservation: 0, deposit: 0, application: 0 },
  };
}

function indexLine(state, line) {
  let byHospital = state.lineIndex.get(line.billFrom);
  if (!byHospital) {
    byHospital = new Map();
    state.lineIndex.set(line.billFrom, byHospital);
  }
  byHospital.set(line.chargeNo, line.lineKey);
}

export function findLine(state, billFrom, chargeNo) {
  const key = state.lineIndex.get(billFrom)?.get(chargeNo);
  return key ? state.lines.get(key) ?? null : null;
}

/** 事件回放：纯顺序应用，重放结果必须与在线状态一致。 */
export function applyEvent(state, event) {
  const { type, data } = event;
  switch (type) {
    case 'guarantee.registered': {
      state.guarantees.set(data.guaranteeId, { ...data, registeredAt: event.at });
      break;
    }
    case 'rate.registered': {
      state.rates.set(rateKey(data.foreign, data.policy, data.asOf), { ...data });
      break;
    }
    case 'reservation.held': {
      state.reservations.set(data.rid, {
        ...data,
        status: 'held',
        releasedAt: null,
        releaseReason: null,
        lineKey: null,
      });
      break;
    }
    case 'reservation.released': {
      const reservation = state.reservations.get(data.rid);
      if (reservation) {
        reservation.status = 'released';
        reservation.releasedAt = event.at;
        reservation.releaseReason = data.reason;
      }
      break;
    }
    case 'reservation.priced': {
      const reservation = state.reservations.get(data.rid);
      if (reservation) {
        reservation.pricingStatus = 'priced';
        reservation.estimatePolicyMinor = data.estimatePolicyMinor;
        reservation.fxRateId = data.fxRateId;
      }
      break;
    }
    case 'reservation.consumed': {
      const reservation = state.reservations.get(data.rid);
      if (reservation) {
        reservation.status = 'consumed';
        reservation.lineKey = data.lineKey;
      }
      break;
    }
    case 'line.billed': {
      const line = {
        ...data,
        status: 'active',
        adjudicated: false,
        adjudicatedPolicyMinor: null,
        adjudicatedBy: null,
        adjudicatedAt: null,
        partialDirectPay: false,
        paidPolicyMinor: 0,
        refundDuePolicyMinor: 0,
        successorLineKey: null,
        supersededAt: null,
        voidedAt: null,
      };
      state.lines.set(line.lineKey, line);
      indexLine(state, line);
      if (line.reservationRid) {
        const reservation = state.reservations.get(line.reservationRid);
        if (reservation) {
          reservation.status = 'consumed';
          reservation.lineKey = line.lineKey;
        }
      }
      break;
    }
    case 'line.priced': {
      const line = state.lines.get(data.lineKey);
      if (line) {
        line.pricingStatus = 'priced';
        line.fxRateId = data.fxRateId;
        line.chargePolicyMinor = data.chargePolicyMinor;
        line.eligiblePolicyMinor = data.eligiblePolicyMinor;
        // 核价补齐后，按“已到款 - 可覆盖承诺”重新确认待退义务（更正票常见）。
        line.refundDuePolicyMinor = Math.max(
          0,
          line.paidPolicyMinor - (data.eligiblePolicyMinor ?? 0),
        );
      }
      break;
    }
    case 'line.superseded': {
      const old = state.lines.get(data.oldLineKey);
      const next = state.lines.get(data.successorLineKey);
      if (old) {
        old.status = 'superseded';
        old.successorLineKey = data.successorLineKey;
        old.supersededAt = event.at;
      }
      if (next) {
        next.paidPolicyMinor = data.carriedPaidPolicyMinor;
        next.refundDuePolicyMinor = data.provisionalRefundDuePolicyMinor;
      }
      // 押金冲抵关系随票据血脉转移，不重复、不丢失。
      for (const application of state.depositApplications) {
        if (application.lineKey === data.oldLineKey && application.status === 'applied') {
          application.lineKey = data.successorLineKey;
        }
      }
      break;
    }
    case 'line.voided': {
      const line = state.lines.get(data.lineKey);
      if (line) {
        line.status = 'voided';
        line.voidedAt = event.at;
        line.refundDuePolicyMinor = data.refundDuePolicyMinor;
      }
      break;
    }
    case 'line.adjudicated': {
      const line = state.lines.get(data.lineKey);
      if (line) {
        line.adjudicated = true;
        line.adjudicatedPolicyMinor = data.adjudicatedPolicyMinor;
        line.adjudicatedBy = data.adjudicatedBy;
        line.adjudicatedAt = event.at;
        line.partialDirectPay = data.partialDirectPay;
        line.adjustmentNote = data.note ?? null;
        // 重新核定后，待退义务按“已到款 - 新承诺”重算；已真实退回的部分早已从 paid 扣减。
        line.refundDuePolicyMinor = Math.max(
          0,
          line.paidPolicyMinor - data.adjudicatedPolicyMinor,
        );
      }
      break;
    }
    case 'gateway.receipt': {
      const existing = state.receipts.get(data.ref);
      const line = state.lines.get(data.lineKey);
      if (data.outcome === 'payment') {
        if (data.confirmed) {
          if (line) line.paidPolicyMinor += data.policyMinor;
        }
        // 处理中或拒付都不改动 paidPolicyMinor：拒付后核付承诺继续占用担保，
        // 由服务台/保险方决定重新发起付款或转患者自付。
      } else if (data.outcome === 'refund') {
        if (data.confirmed && line) {
          // 真实退回：同时消减待退义务与血脉到款，额度此刻才真正释放。
          line.refundDuePolicyMinor = Math.max(0, line.refundDuePolicyMinor - data.policyMinor);
          line.paidPolicyMinor = Math.max(0, line.paidPolicyMinor - data.policyMinor);
        }
      }
      state.receipts.set(data.ref, {
        ...data,
        recordedAt: existing ? existing.recordedAt : event.at,
        lastEventAt: event.at,
      });
      break;
    }
    case 'handoff.registered': {
      state.handoffs.set(data.caseId, { ...data, registeredAt: event.at });
      break;
    }
    case 'deposit.received': {
      state.deposits.set(data.depositId, {
        ...data,
        balanceMinor: data.amountMinor,
        status: 'open',
      });
      break;
    }
    case 'deposit.applied': {
      state.depositApplications.push({ ...data, status: 'applied', appliedAt: event.at });
      const deposit = state.deposits.get(data.depositId);
      if (deposit) deposit.balanceMinor -= data.foreignMinor;
      if (deposit && deposit.balanceMinor === 0) deposit.status = 'applied';
      break;
    }
    case 'deposit.application-reversed': {
      const application = state.depositApplications.find(
        (item) => item.appId === data.appId && item.status === 'applied',
      );
      if (application) {
        application.status = 'reversed';
        const deposit = state.deposits.get(application.depositId);
        if (deposit) {
          deposit.balanceMinor += application.foreignMinor;
          deposit.status = 'open';
        }
      }
      break;
    }
    case 'deposit.refunded': {
      const deposit = state.deposits.get(data.depositId);
      if (deposit) {
        deposit.balanceMinor -= data.foreignMinor;
        deposit.refundedMinor = (deposit.refundedMinor ?? 0) + data.foreignMinor;
        if (deposit.balanceMinor === 0) deposit.status = 'refunded';
      }
      break;
    }
    default:
      throw new Error(`未知事件类型：${type}`);
  }
  return state;
}

export function replay(events) {
  const state = createInitialState();
  for (const event of events) applyEvent(state, event);
  return state;
}

// ---------- 额度汇总 ----------

export function guaranteeLines(state, guaranteeId) {
  return [...state.lines.values()].filter((line) => line.caseId === guaranteeId);
}

export function heldReservations(state, guaranteeId) {
  return [...state.reservations.values()].filter(
    (reservation) => reservation.caseId === guaranteeId && reservation.status === 'held',
  );
}

export function occupancySummary(state, guaranteeId) {
  const lines = guaranteeLines(state, guaranteeId);
  const held = heldReservations(state, guaranteeId);

  const heldMinor = sumMinor(
    held.map((reservation) =>
      reservation.pricingStatus === 'priced' ? reservation.estimatePolicyMinor : 0,
    ),
  );
  const lineOccupancy = sumMinor(lines.map((line) => activeOccupancy(line)));
  // 非 active（已撤销/被更正）行不再产生承诺占用，但其待真实退款仍冻结担保。
  const dormantRefundMinor = sumMinor(
    guaranteeLines(state, guaranteeId)
      .filter((line) => line.status !== 'active')
      .map((line) => line.refundDuePolicyMinor),
  );
  const totalOccupied = heldMinor + lineOccupancy + dormantRefundMinor;

  const pendingPricingLines = lines.filter(
    (line) => line.status === 'active' && line.pricingStatus === 'pending',
  );
  const pendingPricingReservations = held.filter(
    (reservation) => reservation.pricingStatus === 'pending',
  );

  const adjudicatedOpen = sumMinor(
    lines
      .filter((line) => line.status === 'active' && line.adjudicated)
      .map((line) => Math.max(0, line.adjudicatedPolicyMinor - line.paidPolicyMinor)),
  );
  const billedAwaitingAdjudication = sumMinor(
    lines
      .filter((line) => line.status === 'active' && !line.adjudicated)
      .map((line) => line.eligiblePolicyMinor ?? 0),
  );
  // 撤销/更正后待真实退回的款项仍冻结担保：非 active 行的待退义务也要计入，
  // 因此这里取该担保下全部行项目，而不是只看 active。
  const refundsAwaitingReturn = sumMinor(
    guaranteeLines(state, guaranteeId).map((line) => line.refundDuePolicyMinor),
  );
  const realized = sumMinor(lines.map((line) => line.paidPolicyMinor));
  // 处理中回执不计入 paidPolicyMinor，因此承诺占用不变；这里只做风险披露，
  // 到账后由同一付款引用补记，拒付则承诺继续占用、等待后续处理。
  const openPaymentReceipts = [...state.receipts.values()].filter(
    (receipt) =>
      receipt.outcome === 'payment' &&
      !receipt.confirmed &&
      guaranteeLines(state, guaranteeId).some((line) => line.lineKey === receipt.lineKey),
  );
  const inFlight = sumMinor(
    openPaymentReceipts.filter((receipt) => !receipt.rejected).map((receipt) => receipt.policyMinor),
  );
  const rejectedReceiptMinor = sumMinor(
    openPaymentReceipts.filter((receipt) => receipt.rejected).map((receipt) => receipt.policyMinor),
  );

  const guarantee = state.guarantees.get(guaranteeId);
  const cap = guarantee?.capMinor ?? 0;
  return {
    guaranteeId,
    policyCurrency: guarantee?.policyCurrency ?? null,
    capMinor: cap,
    heldReservationsMinor: heldMinor,
    lineOccupancyMinor: lineOccupancy,
    totalOccupiedMinor: totalOccupied,
    availableMinor: Math.max(0, cap - totalOccupied),
    overCapMinor: Math.max(0, totalOccupied - cap),
    adjudicatedUnpaidMinor: adjudicatedOpen,
    billedAwaitingAdjudicationMinor: billedAwaitingAdjudication,
    refundsAwaitingReturnMinor: refundsAwaitingReturn,
    realizedPaidMinor: realized,
    inFlightReceiptMinor: inFlight,
    rejectedReceiptMinor,
    pendingPricingLiability: {
      lines: pendingPricingLines.map((line) => ({
        lineKey: line.lineKey,
        billFrom: line.billFrom,
        chargeNo: line.chargeNo,
        serviceDay: line.serviceDay,
        chargeMinor: line.chargeMinor,
        currency: line.currency,
      })),
      reservations: pendingPricingReservations.map((reservation) => ({
        rid: reservation.rid,
        hospital: reservation.hospital,
        serviceDay: reservation.serviceDay,
        estimateForeignMinor: reservation.estimateForeignMinor,
        currency: reservation.currency,
      })),
    },
  };
}

function lineDetail(state, line) {
  const appliedDeposit = sumMinor(
    state.depositApplications
      .filter((application) => application.lineKey === line.lineKey && application.status === 'applied')
      .map((application) => application.policyMinor),
  );
  const commitment = line.adjudicated
    ? line.adjudicatedPolicyMinor
    : (line.eligiblePolicyMinor ?? 0);
  return {
    lineKey: line.lineKey,
    billFrom: line.billFrom,
    chargeNo: line.chargeNo,
    kind: line.kind,
    caseId: line.caseId,
    status: line.status,
    replaces: line.replaces ?? null,
    successorLineKey: line.successorLineKey ?? null,
    serviceDay: line.serviceDay,
    occurredAt: line.occurredAt ?? null,
    charge: { currency: line.currency, minor: line.chargeMinor },
    pricingStatus: line.pricingStatus,
    fxRateId: line.fxRateId ?? null,
    chargePolicyMinor: line.chargePolicyMinor ?? null,
    eligible: line.eligibility,
    estimatedCoveredPolicyMinor: line.eligiblePolicyMinor,
    adjudicated: line.adjudicated,
    adjudicatedPolicyMinor: line.adjudicatedPolicyMinor,
    partialDirectPay: line.partialDirectPay,
    paidPolicyMinor: line.paidPolicyMinor,
    refundDuePolicyMinor: line.refundDuePolicyMinor,
    occupiedPolicyMinor: activeOccupancy(line),
    depositAppliedPolicyMinor: appliedDeposit,
    selfPayPolicyMinor:
      line.pricingStatus === 'priced' && line.eligibility?.eligible
        ? Math.max(0, (line.chargePolicyMinor ?? 0) - commitment)
        : null,
  };
}

/** 接收院/任一方医院视角：只含本院行项目与本院保留额。 */
export function hospitalView(state, guaranteeId, hospital) {
  const guarantee = state.guarantees.get(guaranteeId);
  if (!guarantee) return null;
  const summary = occupancySummary(state, guaranteeId);
  const handoff = state.handoffs.get(guaranteeId) ?? null;
  const ownLines = guaranteeLines(state, guaranteeId)
    .filter((line) => line.billFrom === hospital)
    .map((line) => lineDetail(state, line));
  const ownReservations = [...state.reservations.values()]
    .filter((reservation) => reservation.caseId === guaranteeId && reservation.hospital === hospital)
    .map((reservation) => ({ ...reservation }));
  const ownDeposits = [...state.deposits.values()].filter(
    (deposit) => deposit.caseId === guaranteeId && deposit.hospital === hospital,
  );

  return {
    guarantee: {
      guaranteeId: guarantee.guaranteeId,
      member: guarantee.member,
      policyCurrency: guarantee.policyCurrency,
      capMinor: guarantee.capMinor,
      validTo: guarantee.validTo,
      shareBp: guarantee.shareBp,
      shareByKind: guarantee.shareByKind ?? {},
      hospitalScope: guarantee.scope[hospital] ?? [],
    },
    handoff: handoff
      ? {
          fromHospital: handoff.fromHospital,
          toHospital: handoff.toHospital,
          approvedAt: handoff.approvedAt,
          isTransferor: handoff.fromHospital === hospital,
          isReceiver: handoff.toHospital === hospital,
          newReservationsBlocked: handoff.fromHospital === hospital,
        }
      : null,
    availability: {
      guaranteeRemainingMinor: summary.availableMinor,
      totalOccupiedMinor: summary.totalOccupiedMinor,
      pendingPricingLiabilityCount:
        summary.pendingPricingLiability.lines.length +
        summary.pendingPricingLiability.reservations.length,
    },
    reservations: ownReservations,
    lines: ownLines,
    deposits: ownDeposits.map((deposit) => ({ ...deposit })),
  };
}

/** 服务台/保险方视角：一张担保的完整额度去向。 */
export function ledgerView(state, guaranteeId) {
  const guarantee = state.guarantees.get(guaranteeId);
  if (!guarantee) return null;
  const summary = occupancySummary(state, guaranteeId);
  const lines = guaranteeLines(state, guaranteeId).map((line) => lineDetail(state, line));
  const reservations = [...state.reservations.values()]
    .filter((reservation) => reservation.caseId === guaranteeId)
    .map((reservation) => ({ ...reservation }));
  const lineKeys = new Set(lines.map((line) => line.lineKey));
  const receipts = [...state.receipts.values()]
    .filter((receipt) => lineKeys.has(receipt.lineKey))
    .map((receipt) => ({ ...receipt }));
  const deposits = [...state.deposits.values()]
    .filter((deposit) => deposit.caseId === guaranteeId)
    .map((deposit) => ({ ...deposit }));
  const handoff = state.handoffs.get(guaranteeId) ?? null;

  return {
    guarantee: { ...guarantee },
    handoff: handoff ? { ...handoff } : null,
    occupancy: summary,
    reservations,
    lines,
    gatewayReceipts: receipts,
    deposits,
    depositApplications: state.depositApplications
      .filter((application) => lineKeys.has(application.lineKey))
      .map((application) => ({ ...application })),
  };
}

/** 患者视角：押金、自付、保险代付如何冲抵，哪些还等退回或确认。 */
export function patientView(state, guaranteeId) {
  const guarantee = state.guarantees.get(guaranteeId);
  if (!guarantee) return null;
  const lines = guaranteeLines(state, guaranteeId).map((line) => lineDetail(state, line));
  const deposits = [...state.deposits.values()]
    .filter((deposit) => deposit.caseId === guaranteeId)
    .map((deposit) => {
      const applications = state.depositApplications
        .filter((application) => application.depositId === deposit.depositId)
        .map((application) => ({ ...application }));
      return { ...deposit, applications };
    });

  const totals = {
    insuranceRealizedPolicyMinor: sumMinor(lines.map((line) => line.paidPolicyMinor)),
    insuranceCommittedOpenPolicyMinor: sumMinor(
      lines
        .filter((line) => line.status === 'active')
        .map((line) => Math.max(0, (line.adjudicatedPolicyMinor ?? line.eligiblePolicyMinor ?? 0) - line.paidPolicyMinor)),
    ),
    refundAwaitingReturnPolicyMinor: sumMinor(lines.map((line) => line.refundDuePolicyMinor)),
    selfPayKnownPolicyMinor: sumMinor(lines.map((line) => line.selfPayPolicyMinor ?? 0)),
    depositAppliedPolicyMinor: sumMinor(lines.map((line) => line.depositAppliedPolicyMinor)),
  };

  return {
    member: guarantee.member,
    guaranteeId: guarantee.guaranteeId,
    policyCurrency: guarantee.policyCurrency,
    validTo: guarantee.validTo,
    handoff: state.handoffs.get(guaranteeId)
      ? {
          fromHospital: state.handoffs.get(guaranteeId).fromHospital,
          toHospital: state.handoffs.get(guaranteeId).toHospital,
          approvedAt: state.handoffs.get(guaranteeId).approvedAt,
        }
      : null,
    lines: lines.map((line) => ({
      lineKey: line.lineKey,
      billFrom: line.billFrom,
      chargeNo: line.chargeNo,
      kind: line.kind,
      status: line.status,
      serviceDay: line.serviceDay,
      charge: line.charge,
      chargePolicyMinor: line.chargePolicyMinor,
      pricingStatus: line.pricingStatus,
      eligible: line.eligible,
      insuranceAdjudicatedPolicyMinor: line.adjudicatedPolicyMinor,
      insuranceEstimatedCoveredPolicyMinor: line.estimatedCoveredPolicyMinor,
      insurancePaidPolicyMinor: line.paidPolicyMinor,
      refundDuePolicyMinor: line.refundDuePolicyMinor,
      depositAppliedPolicyMinor: line.depositAppliedPolicyMinor,
      selfPayPolicyMinor: line.selfPayPolicyMinor,
      awaiting: [
        line.pricingStatus === 'pending' ? 'FX_PRICING' : null,
        line.status === 'active' && !line.adjudicated ? 'INSURER_ADJUDICATION' : null,
        line.adjudicated && line.occupiedPolicyMinor > 0 && line.refundDuePolicyMinor === 0
          ? 'INSURER_PAYMENT'
          : null,
        line.refundDuePolicyMinor > 0 ? 'REFUND_RETURN' : null,
      ].filter(Boolean),
    })),
    deposits: deposits.map((deposit) => ({
      depositId: deposit.depositId,
      hospital: deposit.hospital,
      currency: deposit.currency,
      receivedMinor: deposit.amountMinor,
      balanceMinor: deposit.balanceMinor,
      refundedMinor: deposit.refundedMinor ?? 0,
      status: deposit.status,
      note: deposit.note ?? null,
      applications: deposit.applications.map((application) => ({
        appId: application.appId,
        lineKey: application.lineKey,
        foreignMinor: application.foreignMinor,
        policyMinor: application.policyMinor,
        status: application.status,
      })),
    })),
    totals,
    notice:
      '押金冲抵与保险代付分别记账：押金只能减少患者自付，不会被计为保险支付；待核价、待核付、待退回均单列。',
  };
}

/** 提交账单时按签约汇率核价；缺汇率则保留待核价责任。 */
export function priceCharge(guarantee, lineInput, rate) {
  const eligibility = isLineEligible(guarantee, lineInput.billFrom, lineInput.kind, lineInput.serviceDay);
  if (!rate) {
    // 同一服务发生日没有签约汇率：保留待核价责任，绝不以前一日汇率代替。
    return {
      eligibility,
      pricingStatus: 'pending',
      fxRateId: null,
      chargePolicyMinor: null,
      eligiblePolicyMinor: null,
    };
  }
  const chargePolicyMinor = convertMinor(lineInput.minor, rate);
  const eligiblePolicyMinor = eligibility.eligible
    ? applyBp(chargePolicyMinor, effectiveShareBp(guarantee, lineInput.kind))
    : 0;
  return {
    eligibility,
    pricingStatus: 'priced',
    fxRateId: rate.id ?? null,
    chargePolicyMinor,
    eligiblePolicyMinor,
  };
}
