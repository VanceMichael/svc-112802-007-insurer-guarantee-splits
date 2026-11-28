import { EventStore } from './store.mjs';
import {
  applyEvent,
  replay,
  lineKeyOf,
  findLine,
  isLineEligible,
  activeOccupancy,
  occupancySummary,
  heldReservations,
  guaranteeLines,
  priceCharge,
  hospitalView,
  ledgerView,
  patientView,
} from './state.mjs';
import { rateKey, isDateString, convertMinor } from './fx.mjs';
import { sumMinor } from './money.mjs';
import { badRequest, conflict, notFound, unprocessable } from './errors.mjs';

const requireString = (value, field) => {
  if (typeof value !== 'string' || !value.trim()) throw badRequest('VALIDATION', `${field} 必填且为字符串`, { field });
  return value;
};
const requireMinor = (value, field) => {
  if (!Number.isInteger(value) || value < 0) throw badRequest('VALIDATION', `${field} 必须是非负整数最小单位`, { field });
  return value;
};
const requireDate = (value, field) => {
  if (!isDateString(value)) throw badRequest('VALIDATION', `${field} 必须是 YYYY-MM-DD`, { field });
  return value;
};

export class DirectPayApp {
  constructor(dataDir) {
    this.store = new EventStore(dataDir);
    this.state = null;
    this.chain = Promise.resolve();
  }

  /** 所有命令串行执行，并行账单也不可能用出两份同一余额。 */
  #enqueue(task) {
    const run = this.chain.then(() => task());
    this.chain = run.catch(() => {});
    return run;
  }

  async start() {
    await this.store.start();
    const events = await this.store.readAll();
    this.state = replay(events);
    this.store.sequence = events.length;
  }

  #guardStarted() {
    if (!this.state) throw new Error('DirectPayApp 尚未 start()');
  }

  #guarantee(guaranteeId) {
    const guarantee = this.state.guarantees.get(guaranteeId);
    if (!guarantee) throw notFound(`担保不存在：${guaranteeId}`);
    return guarantee;
  }

  #rate(foreignCurrency, policyCurrency, asOf) {
    return this.state.rates.get(rateKey(foreignCurrency, policyCurrency, asOf)) ?? null;
  }

  #activeHandoff(guaranteeId) {
    return this.state.handoffs.get(guaranteeId) ?? null;
  }

  // ---------- 担保与汇率 ----------

  registerGuarantee(input) {
    return this.#enqueue(async () => {
      this.#guardStarted();
      const guaranteeId = requireString(input.guaranteeId, 'guaranteeId');
      requireString(input.member, 'member');
      requireString(input.policyCurrency, 'policyCurrency');
      requireMinor(input.capMinor, 'capMinor');
      if (!Number.isInteger(input.shareBp) || input.shareBp < 0 || input.shareBp > 10000) {
        throw badRequest('VALIDATION', 'shareBp 必须是 0..10000 万分数');
      }
      if (!input.scope || typeof input.scope !== 'object') {
        throw badRequest('VALIDATION', 'scope 必须是 医院 -> 类别数组 的映射');
      }
      for (const [hospital, kinds] of Object.entries(input.scope)) {
        if (!Array.isArray(kinds) || kinds.some((kind) => typeof kind !== 'string')) {
          throw badRequest('VALIDATION', `scope.${hospital} 必须是类别字符串数组`);
        }
      }
      requireDate(input.validTo, 'validTo');
      if (input.shareByKind) {
        for (const [kind, bp] of Object.entries(input.shareByKind)) {
          if (!Number.isInteger(bp) || bp < 0 || bp > 10000) {
            throw badRequest('VALIDATION', `shareByKind.${kind} 必须是 0..10000`);
          }
        }
      }
      if (this.state.guarantees.has(guaranteeId)) {
        throw conflict('GUARANTEE_EXISTS', `担保已登记：${guaranteeId}`);
      }
      const data = {
        guaranteeId,
        member: input.member,
        policyCurrency: input.policyCurrency,
        capMinor: input.capMinor,
        shareBp: input.shareBp,
        shareByKind: input.shareByKind ?? {},
        scope: input.scope,
        validTo: input.validTo,
      };
      await this.store.append('guarantee.registered', data);
      applyEvent(this.state, { type: 'guarantee.registered', data });
      return data;
    });
  }

  registerRate(input) {
    return this.#enqueue(async () => {
      this.#guardStarted();
      const foreign = requireString(input.foreign, 'foreign');
      const policy = requireString(input.policy, 'policy');
      const asOf = requireDate(input.asOf, 'asOf');
      if (!Number.isInteger(input.ratioNumerator) || input.ratioNumerator <= 0) {
        throw badRequest('VALIDATION', 'ratioNumerator 必须是正整数');
      }
      if (!Number.isInteger(input.ratioDenominator) || input.ratioDenominator <= 0) {
        throw badRequest('VALIDATION', 'ratioDenominator 必须是正整数');
      }
      const key = rateKey(foreign, policy, asOf);
      if (this.state.rates.has(key)) {
        throw conflict('RATE_EXISTS', `该币对日的签约汇率已存在：${key}`);
      }
      const data = {
        id: input.id ?? `FX-${this.state.rates.size + 1}`,
        foreign,
        policy,
        asOf,
        ratioNumerator: input.ratioNumerator,
        ratioDenominator: input.ratioDenominator,
      };
      await this.store.append('rate.registered', data);
      applyEvent(this.state, { type: 'rate.registered', data });
      return data;
    });
  }

  // ---------- 保留额 ----------

  holdReservation(input) {
    return this.#enqueue(async () => {
      this.#guardStarted();
      const guarantee = this.#guarantee(requireString(input.caseId, 'caseId'));
      const hospital = requireString(input.hospital, 'hospital');
      const kind = requireString(input.kind, 'kind');
      const serviceDay = requireDate(input.serviceDay, 'serviceDay');
      requireMinor(input.estimateForeignMinor, 'estimateForeignMinor');
      const currency = requireString(input.currency ?? guarantee.policyCurrency, 'currency');
      requireString(input.clientRef, 'clientRef');

      const eligibility = isLineEligible(guarantee, hospital, kind, serviceDay);
      if (!eligibility.eligible) {
        throw unprocessable('RESERVATION_INELIGIBLE', `该服务不符合担保适用条件：${eligibility.reason}`, eligibility);
      }
      const handoff = this.#activeHandoff(guarantee.guaranteeId);
      if (handoff && handoff.fromHospital === hospital) {
        throw unprocessable(
          'TRANSFEROR_LOCKED',
          `转院自 ${handoff.approvedAt} 起生效，原院 ${hospital} 不得再增加保留额`,
        );
      }
      for (const reservation of this.state.reservations.values()) {
        if (
          reservation.caseId === guarantee.guaranteeId &&
          reservation.hospital === hospital &&
          reservation.clientRef === input.clientRef &&
          reservation.status === 'held'
        ) {
          throw conflict('RESERVATION_DUPLICATE', `clientRef 已用于有效保留额：${input.clientRef}`);
        }
      }

      this.state.counters.reservation += 1;
      const rid = `RSV-${String(this.state.counters.reservation).padStart(6, '0')}`;
      const rate = currency === guarantee.policyCurrency
        ? { ratioNumerator: 1, ratioDenominator: 1, id: null }
        : this.#rate(currency, guarantee.policyCurrency, serviceDay);

      let pricingStatus = 'pending';
      let estimatePolicyMinor = null;
      let fxRateId = null;
      if (currency === guarantee.policyCurrency) {
        estimatePolicyMinor = input.estimateForeignMinor;
        pricingStatus = 'priced';
      } else if (rate) {
        estimatePolicyMinor = convertMinor(input.estimateForeignMinor, rate);
        pricingStatus = 'priced';
        fxRateId = rate.id ?? null;
      }

      const data = {
        rid,
        caseId: guarantee.guaranteeId,
        hospital,
        kind,
        serviceDay,
        currency,
        estimateForeignMinor: input.estimateForeignMinor,
        pricingStatus,
        estimatePolicyMinor,
        fxRateId,
        clientRef: input.clientRef,
        note: input.note ?? null,
      };

      if (pricingStatus === 'priced') {
        const summary = occupancySummary(this.state, guarantee.guaranteeId);
        if (summary.availableMinor < estimatePolicyMinor) {
          throw unprocessable('CAP_INSUFFICIENT', '担保共同上限不足，无法保留该额度', {
            availableMinor: summary.availableMinor,
            requestedMinor: estimatePolicyMinor,
          });
        }
      }
      await this.store.append('reservation.held', data);
      applyEvent(this.state, { type: 'reservation.held', data });
      return { ...data, status: 'held', pendingPricing: pricingStatus === 'pending' };
    });
  }

  releaseReservation(input) {
    return this.#enqueue(async () => {
      this.#guardStarted();
      const rid = requireString(input.rid, 'rid');
      const reservation = this.state.reservations.get(rid);
      if (!reservation) throw notFound(`保留额不存在：${rid}`);
      if (reservation.status !== 'held') {
        throw conflict('RESERVATION_NOT_HELD', `保留额当前状态为 ${reservation.status}，不能释放`);
      }
      const data = { rid, reason: requireString(input.reason ?? 'manual_release', 'reason') };
      await this.store.append('reservation.released', data);
      applyEvent(this.state, { type: 'reservation.released', data });
      return { rid, status: 'released' };
    });
  }

  /** 服务发生日的签约汇率后补时，把待核价的保留额/行项目补核价。 */
  repricePending(input) {
    return this.#enqueue(async () => {
      this.#guardStarted();
      const guarantee = this.#guarantee(requireString(input.caseId, 'caseId'));
      const serviceDay = requireDate(input.serviceDay, 'serviceDay');
      const result = { reservations: [], lines: [] };

      const reservations = heldReservations(this.state, guarantee.guaranteeId).filter(
        (reservation) =>
          reservation.serviceDay === serviceDay && reservation.pricingStatus === 'pending',
      );
      for (const reservation of reservations) {
        const rate = this.#rate(reservation.currency, guarantee.policyCurrency, serviceDay);
        if (!rate) continue; // 仍无签约汇率：继续保留待核责任，不用前一日汇率
        const estimatePolicyMinor = convertMinor(reservation.estimateForeignMinor, rate);
        const summary = occupancySummary(this.state, guarantee.guaranteeId);
        if (summary.availableMinor < estimatePolicyMinor) {
          throw unprocessable('CAP_INSUFFICIENT_ON_REPRICE', '补核价后共同上限不足', {
            rid: reservation.rid,
            availableMinor: summary.availableMinor,
            requestedMinor: estimatePolicyMinor,
          });
        }
        const data = { rid: reservation.rid, estimatePolicyMinor, fxRateId: rate.id };
        await this.store.append('reservation.priced', data);
        applyEvent(this.state, { type: 'reservation.priced', data });
        result.reservations.push(data);
      }

      const lines = guaranteeLines(this.state, guarantee.guaranteeId).filter(
        (line) =>
          line.status === 'active' &&
          line.serviceDay === serviceDay &&
          line.pricingStatus === 'pending',
      );
      for (const line of lines) {
        const rate = this.#rate(line.currency, guarantee.policyCurrency, serviceDay);
        if (!rate) continue;
        const priced = priceCharge(
          guarantee,
          { billFrom: line.billFrom, kind: line.kind, serviceDay: line.serviceDay, minor: line.chargeMinor },
          rate,
        );
        const data = {
          lineKey: line.lineKey,
          fxRateId: rate.id,
          chargePolicyMinor: priced.chargePolicyMinor,
          eligiblePolicyMinor: priced.eligiblePolicyMinor,
        };
        await this.store.append('line.priced', data);
        applyEvent(this.state, { type: 'line.priced', data });
        result.lines.push(data);
      }
      return result;
    });
  }

  // ---------- 账单 ----------

  submitLine(input) {
    return this.#enqueue(async () => {
      this.#guardStarted();
      const guarantee = this.#guarantee(requireString(input.caseId, 'caseId'));
      const billFrom = requireString(input.billFrom, 'billFrom');
      const chargeNo = requireString(input.chargeNo, 'chargeNo');
      const kind = requireString(input.kind, 'kind');
      const serviceDay = requireDate(input.serviceDay, 'serviceDay');
      requireMinor(input.minor, 'minor');
      const currency = requireString(input.currency ?? guarantee.policyCurrency, 'currency');
      if (input.replaces !== undefined && input.replaces !== null && typeof input.replaces !== 'string') {
        throw badRequest('VALIDATION', 'replaces 必须是同院被更正票据的 chargeNo');
      }

      const existing = findLine(this.state, billFrom, chargeNo);
      if (existing) {
        throw conflict('CHARGE_NO_DUPLICATE', `医院 ${billFrom} 的账单号 ${chargeNo} 已存在`, {
          lineKey: existing.lineKey,
        });
      }

      const handoff = this.#activeHandoff(guarantee.guaranteeId);
      if (handoff && handoff.fromHospital === billFrom) {
        const approvalDay = handoff.approvedAt.slice(0, 10);
        if (serviceDay > approvalDay) {
          throw unprocessable(
            'TRANSFEROR_LOCKED',
            `转院于 ${handoff.approvedAt} 生效，原院 ${billFrom} 不得再登记新服务的行项目`,
          );
        }
      }

      const eligibility = isLineEligible(guarantee, billFrom, kind, serviceDay);
      const sameCurrency = currency === guarantee.policyCurrency;
      const rate = sameCurrency
        ? { ratioNumerator: 1, ratioDenominator: 1, id: null }
        : this.#rate(currency, guarantee.policyCurrency, serviceDay);
      const priced = priceCharge(guarantee, { billFrom, kind, serviceDay, minor: input.minor }, sameCurrency || rate ? rate : null);

      let oldLine = null;
      let reservationRid = null;
      if (input.replaces) {
        oldLine = findLine(this.state, billFrom, input.replaces);
        if (!oldLine) throw notFound(`被更正票据不存在：${billFrom}#${input.replaces}`);
        if (oldLine.status !== 'active') {
          throw conflict('CHARGE_NOT_REPLACEABLE', `被更正票据状态为 ${oldLine.status}`, {
            lineKey: oldLine.lineKey,
          });
        }
        if (oldLine.caseId !== guarantee.guaranteeId) {
          throw badRequest('VALIDATION', '更正票据必须属于同一张担保');
        }
        reservationRid = oldLine.reservationRid ?? null;
      } else if (input.reservationRid) {
        const reservation = this.state.reservations.get(input.reservationRid);
        if (!reservation) throw notFound(`保留额不存在：${input.reservationRid}`);
        if (reservation.status !== 'held') {
          throw conflict('RESERVATION_NOT_HELD', `保留额状态为 ${reservation.status}`);
        }
        if (reservation.caseId !== guarantee.guaranteeId || reservation.hospital !== billFrom) {
          throw badRequest('VALIDATION', '保留额不属于该担保或该医院');
        }
        reservationRid = reservation.rid;
      }

      const lineKey = lineKeyOf(billFrom, chargeNo);
      const lineData = {
        lineKey,
        caseId: guarantee.guaranteeId,
        billFrom,
        chargeNo,
        kind,
        replaces: input.replaces ?? null,
        currency,
        chargeMinor: input.minor,
        serviceDay,
        occurredAt: input.occurredAt ?? null,
        reservationRid,
        pricingStatus: priced.pricingStatus,
        fxRateId: priced.fxRateId,
        chargePolicyMinor: priced.chargePolicyMinor,
        eligiblePolicyMinor: priced.eligiblePolicyMinor,
        eligibility: priced.eligibility,
      };
      await this.store.append('line.billed', lineData);
      applyEvent(this.state, { type: 'line.billed', data: lineData });

      const warnings = [];
      let supersedeData = null;
      if (oldLine) {
        const successor = this.state.lines.get(lineKey);
        const provisionalRefund = Math.max(0, oldLine.paidPolicyMinor - (successor.eligiblePolicyMinor ?? 0));
        supersedeData = {
          oldLineKey: oldLine.lineKey,
          successorLineKey: lineKey,
          carriedPaidPolicyMinor: oldLine.paidPolicyMinor,
          provisionalRefundDuePolicyMinor: provisionalRefund,
        };
        await this.store.append('line.superseded', supersedeData);
        applyEvent(this.state, { type: 'line.superseded', data: supersedeData });
        warnings.push(
          provisionalRefund > 0
            ? `旧票已有 ${oldLine.paidPolicyMinor} 到款，新承诺 ${successor.eligiblePolicyMinor ?? 0}，其中 ${provisionalRefund} 记为待退回`
            : '旧票到款随血脉转入新票，待重新核付',
        );
      }

      if (priced.pricingStatus === 'priced' && eligibility.eligible) {
        const summary = occupancySummary(this.state, guarantee.guaranteeId);
        if (summary.overCapMinor > 0) {
          warnings.push(
            `本次账单后占用超出共同上限 ${summary.overCapMinor}，可先受理，由保险方确认部分直付，超出部分患者自付`,
          );
        }
      }
      if (priced.pricingStatus === 'pending') {
        warnings.push('该服务发生日尚无签约汇率，已保留待核价责任；不会使用前一日汇率代替');
      }

      return {
        lineKey,
        pricingStatus: priced.pricingStatus,
        eligibility: priced.eligibility,
        chargePolicyMinor: priced.chargePolicyMinor,
        estimatedCoveredPolicyMinor: priced.eligiblePolicyMinor,
        supersession: supersedeData,
        warnings,
      };
    });
  }

  voidLine(input) {
    return this.#enqueue(async () => {
      this.#guardStarted();
      const billFrom = requireString(input.billFrom, 'billFrom');
      const chargeNo = requireString(input.chargeNo, 'chargeNo');
      const line = findLine(this.state, billFrom, chargeNo);
      if (!line) throw notFound(`行项目不存在：${billFrom}#${chargeNo}`);
      if (line.status !== 'active') {
        throw conflict('CHARGE_NOT_VOIDABLE', `行项目状态为 ${line.status}`);
      }
      const refundDue = line.paidPolicyMinor;
      const data = { lineKey: line.lineKey, refundDuePolicyMinor: refundDue, reason: input.reason ?? 'void' };
      await this.store.append('line.voided', data);
      applyEvent(this.state, { type: 'line.voided', data });
      return {
        lineKey: line.lineKey,
        status: 'voided',
        refundDuePolicyMinor: refundDue,
        note:
          refundDue > 0
            ? '有款已到：记为应向付款方退回，真实退回前接收院不可使用该额度'
            : '未结撤销：承诺已修正，额度立即释放',
      };
    });
  }

  // ---------- 核付 ----------

  adjudicate(input) {
    return this.#enqueue(async () => {
      this.#guardStarted();
      const billFrom = requireString(input.billFrom, 'billFrom');
      const chargeNo = requireString(input.chargeNo, 'chargeNo');
      const line = findLine(this.state, billFrom, chargeNo);
      if (!line) throw notFound(`行项目不存在：${billFrom}#${chargeNo}`);
      if (line.status !== 'active') throw conflict('LINE_NOT_ACTIVE', `行项目状态为 ${line.status}`);
      if (line.pricingStatus !== 'priced') {
        throw unprocessable('AWAITING_PRICING', '该行尚无签约汇率核价，不能核付');
      }
      if (line.adjudicated) {
        throw conflict('ALREADY_ADJUDICATED', '该行已核付；如需变更请用更正票据或重新核付接口');
      }
      requireMinor(input.adjudicatedPolicyMinor, 'adjudicatedPolicyMinor');
      const guarantee = this.#guarantee(line.caseId);
      const maximum = line.eligibility.eligible ? line.eligiblePolicyMinor : 0;
      if (input.adjudicatedPolicyMinor > maximum) {
        throw unprocessable('ADJUDICATION_EXCEEDS_ELIGIBLE', '核付额不能超过符合适用条件的可覆盖额', {
          maximumPolicyMinor: maximum,
        });
      }

      // 共同上限是全院共享的硬约束：核付时按“硬占用”夹紧——
      // 保留额、已核付未到款、待真实退款都占额度；尚未核付行的软估算不提前锁死，
      // 但会在提交时给出超限预警，由保险方逐张确认部分直付。
      const hardOccupancy =
        sumMinor(
          heldReservations(this.state, guarantee.guaranteeId)
            .filter((reservation) => reservation.pricingStatus === 'priced')
            .map((reservation) => reservation.estimatePolicyMinor),
        ) +
        sumMinor(
          guaranteeLines(this.state, guarantee.guaranteeId).map((other) => {
            if (other.lineKey === line.lineKey) return other.refundDuePolicyMinor;
            // 只有已核付的承诺是硬占用；未核付行的软估算留给保险方逐张判定。
            if (other.status !== 'active' || !other.adjudicated) return other.refundDuePolicyMinor;
            return activeOccupancy(other);
          }),
        );
      const capRoom = Math.max(0, guarantee.capMinor - hardOccupancy);
      let finalMinor = Math.min(input.adjudicatedPolicyMinor, capRoom);
      const clamped = finalMinor < input.adjudicatedPolicyMinor;
      const partialDirectPay = finalMinor < maximum;

      const data = {
        lineKey: line.lineKey,
        adjudicatedPolicyMinor: finalMinor,
        adjudicatedBy: requireString(input.adjudicatedBy, 'adjudicatedBy'),
        partialDirectPay,
        note: input.note ?? (clamped ? '共同上限不足，确认部分直付，其余患者自付' : null),
      };
      await this.store.append('line.adjudicated', data);
      applyEvent(this.state, { type: 'line.adjudicated', data });
      return {
        ...data,
        requestedPolicyMinor: input.adjudicatedPolicyMinor,
        clampedByCap: clamped,
        selfPayPolicyMinor: Math.max(0, line.chargePolicyMinor - finalMinor),
      };
    });
  }

  // ---------- 保险网关回执 ----------

  recordReceipt(input) {
    return this.#enqueue(async () => {
      this.#guardStarted();
      const ref = requireString(input.ref, 'ref');
      const billFrom = requireString(input.billFrom, 'billFrom');
      const chargeNo = requireString(input.chargeNo, 'chargeNo');
      const line = findLine(this.state, billFrom, chargeNo);
      if (!line) throw notFound(`回执对应行项目不存在：${billFrom}#${chargeNo}（复合键不匹配将拒绝，防止抵错票）`);
      const outcome = input.outcome ?? (input.kind === '退款' ? 'refund' : 'payment');
      if (!['payment', 'refund'].includes(outcome)) {
        throw badRequest('VALIDATION', "outcome 只能是 'payment' 或 'refund'");
      }
      requireMinor(input.policyMinor, 'policyMinor');
      const confirmed = Boolean(input.confirmed);
      // 网关可能先返回处理中，后补到账或拒付：rejected=true 表示该付款引用终态拒付。
      const rejected = Boolean(input.rejected);
      if (confirmed && rejected) {
        throw badRequest('VALIDATION', '同一回执不能既 confirmed 又 rejected');
      }

      const existing = this.state.receipts.get(ref);
      if (existing) {
        // 重试回执复用保险方付款引用：必须指向同一张票、同一方向。
        if (existing.lineKey !== line.lineKey) {
          throw conflict('RECEIPT_REF_MISMATCH', `付款引用 ${ref} 已属于另一行项目`, {
            existingLineKey: existing.lineKey,
          });
        }
        if (existing.outcome !== outcome) {
          throw conflict('RECEIPT_KIND_MISMATCH', `付款引用 ${ref} 的收付方向与既有回执不一致`);
        }
        if (existing.confirmed && confirmed) {
          return { ref, status: 'duplicate_confirmed', ignored: true, lineKey: line.lineKey };
        }
        if (existing.rejected && rejected) {
          return { ref, status: 'duplicate_rejected', ignored: true, lineKey: line.lineKey };
        }
        if ((existing.confirmed || existing.rejected) && !rejected) {
          throw conflict('RECEIPT_TERMINAL', `付款引用 ${ref} 已处于终态，不能再被处理中回执改写`);
        }
      }

      if (outcome === 'refund' && confirmed) {
        const cap = line.refundDuePolicyMinor;
        if (input.policyMinor > cap) {
          throw unprocessable('REFUND_EXCEEDS_DUE', '真实退回超过该行待退义务，拒绝以防重复退款', {
            refundDuePolicyMinor: cap,
            attemptedMinor: input.policyMinor,
          });
        }
      }

      const data = {
        ref,
        cycle: input.cycle ?? null,
        outcome,
        confirmed,
        rejected,
        billFrom,
        chargeNo,
        lineKey: line.lineKey,
        policyMinor: input.policyMinor,
        reason: input.reason ?? null,
        gatewayId: input.gatewayId ?? input.id ?? null,
      };
      await this.store.append('gateway.receipt', data);
      applyEvent(this.state, { type: 'gateway.receipt', data });
      const status = rejected
        ? 'rejected'
        : confirmed
          ? (outcome === 'refund' ? 'refund_confirmed' : 'paid_confirmed')
          : 'processing';
      return { ref, status, ignored: false, lineKey: line.lineKey, commitmentReleased: false };
    });
  }

  // ---------- 转院与押金 ----------

  registerHandoff(input) {
    return this.#enqueue(async () => {
      this.#guardStarted();
      const caseId = requireString(input.caseId, 'caseId');
      const guarantee = this.#guarantee(caseId);
      const fromHospital = requireString(input.fromHospital, 'fromHospital');
      const toHospital = requireString(input.toHospital, 'toHospital');
      const approvedAt = requireString(input.approvedAt, 'approvedAt');
      if (fromHospital === toHospital) throw badRequest('VALIDATION', '转院双方不能是同一家医院');
      if (!guarantee.scope[fromHospital]) throw unprocessable('HANDOFF_OUT_OF_SCOPE', `原院不在担保适用机构内：${fromHospital}`);
      if (!guarantee.scope[toHospital]) throw unprocessable('HANDOFF_OUT_OF_SCOPE', `接收院不在担保适用机构内：${toHospital}`);
      if (this.state.handoffs.has(caseId)) {
        throw conflict('HANDOFF_EXISTS', `该担保已有转院登记：${caseId}`);
      }
      const data = {
        caseId,
        fromHospital,
        toHospital,
        approvedAt,
        depositCurrency: input.depositCurrency ?? null,
        depositMinor: input.depositMinor ?? null,
      };
      await this.store.append('handoff.registered', data);
      applyEvent(this.state, { type: 'handoff.registered', data });

      // 原院仍 held 的保留额中，确定不再可能用到的部分立即释放。
      const released = [];
      for (const reservation of heldReservations(this.state, caseId)) {
        if (reservation.hospital === fromHospital) {
          const release = { rid: reservation.rid, reason: 'handoff_transferor_release' };
          await this.store.append('reservation.released', release);
          applyEvent(this.state, { type: 'reservation.released', data: release });
          released.push(reservation.rid);
        }
      }
      return { ...data, releasedReservations: released };
    });
  }

  receiveDeposit(input) {
    return this.#enqueue(async () => {
      this.#guardStarted();
      const caseId = requireString(input.caseId, 'caseId');
      this.#guarantee(caseId);
      const hospital = requireString(input.hospital, 'hospital');
      const currency = requireString(input.currency, 'currency');
      requireMinor(input.amountMinor, 'amountMinor');
      this.state.counters.deposit += 1;
      const depositId = `DEP-${String(this.state.counters.deposit).padStart(6, '0')}`;
      const data = {
        depositId,
        caseId,
        hospital,
        currency,
        amountMinor: input.amountMinor,
        note: input.note ?? null,
      };
      await this.store.append('deposit.received', data);
      applyEvent(this.state, { type: 'deposit.received', data });
      return data;
    });
  }

  applyDeposit(input) {
    return this.#enqueue(async () => {
      this.#guardStarted();
      const depositId = requireString(input.depositId, 'depositId');
      const deposit = this.state.deposits.get(depositId);
      if (!deposit) throw notFound(`押金不存在：${depositId}`);
      const billFrom = requireString(input.billFrom, 'billFrom');
      const chargeNo = requireString(input.chargeNo, 'chargeNo');
      const line = findLine(this.state, billFrom, chargeNo);
      if (!line) throw notFound(`行项目不存在：${billFrom}#${chargeNo}`);
      if (line.caseId !== deposit.caseId) throw badRequest('VALIDATION', '押金与行项目不属于同一担保');
      if (line.status !== 'active') throw conflict('LINE_NOT_ACTIVE', `行项目状态为 ${line.status}`);
      requireMinor(input.foreignMinor, 'foreignMinor');
      if (input.foreignMinor > deposit.balanceMinor) {
        throw unprocessable('DEPOSIT_INSUFFICIENT', '押金可用余额不足', {
          balanceMinor: deposit.balanceMinor,
          requestedMinor: input.foreignMinor,
        });
      }
      if (input.foreignMinor > line.chargeMinor) {
        throw unprocessable('DEPOSIT_EXCEEDS_CHARGE', '押金冲抵不能超过该行票面金额');
      }

      const guarantee = this.#guarantee(deposit.caseId);
      let policyMinor;
      if (deposit.currency === guarantee.policyCurrency) {
        policyMinor = input.foreignMinor;
      } else {
        const rate = this.#rate(deposit.currency, guarantee.policyCurrency, line.serviceDay);
        if (!rate) {
          throw unprocessable('AWAITING_PRICING', '押金币种与政策币不同且该发生日无签约汇率，保留待核价');
        }
        policyMinor = convertMinor(input.foreignMinor, rate);
      }

      // 押金只能冲患者自付：保险已承诺/已付的部分不能再用押金抵。
      const coveredByInsurance = line.adjudicated
        ? line.adjudicatedPolicyMinor
        : (line.eligiblePolicyMinor ?? 0);
      const selfPay = Math.max(0, (line.chargePolicyMinor ?? 0) - coveredByInsurance);
      const alreadyApplied = sumMinor(
        this.state.depositApplications
          .filter((application) => application.lineKey === line.lineKey && application.status === 'applied')
          .map((application) => application.policyMinor),
      );
      if (alreadyApplied + policyMinor > selfPay) {
        throw unprocessable('DEPOSIT_DOUBLE_DIP', '押金只能冲抵患者自付，不能同时算作保险支付', {
          selfPayPolicyMinor: selfPay,
          alreadyAppliedPolicyMinor: alreadyApplied,
        });
      }

      this.state.counters.application += 1;
      const appId = `APP-${String(this.state.counters.application).padStart(6, '0')}`;
      const data = {
        appId,
        depositId,
        lineKey: line.lineKey,
        caseId: deposit.caseId,
        foreignMinor: input.foreignMinor,
        currency: deposit.currency,
        policyMinor,
      };
      await this.store.append('deposit.applied', data);
      applyEvent(this.state, { type: 'deposit.applied', data });
      return data;
    });
  }

  refundDeposit(input) {
    return this.#enqueue(async () => {
      this.#guardStarted();
      const depositId = requireString(input.depositId, 'depositId');
      const deposit = this.state.deposits.get(depositId);
      if (!deposit) throw notFound(`押金不存在：${depositId}`);
      requireMinor(input.foreignMinor, 'foreignMinor');
      if (input.foreignMinor > deposit.balanceMinor) {
        throw unprocessable('DEPOSIT_INSUFFICIENT', '可退押金余额不足', { balanceMinor: deposit.balanceMinor });
      }
      const data = { depositId, foreignMinor: input.foreignMinor, reason: input.reason ?? 'patient_refund' };
      await this.store.append('deposit.refunded', data);
      applyEvent(this.state, { type: 'deposit.refunded', data });
      return { depositId, ...data, remainingBalanceMinor: deposit.balanceMinor };
    });
  }

  // ---------- 查询 ----------

  hospitalGuaranteeView(guaranteeId, hospital) {
    this.#guardStarted();
    const result = hospitalView(this.state, guaranteeId, hospital);
    if (!result) throw notFound(`担保不存在：${guaranteeId}`);
    return result;
  }

  ledger(guaranteeId) {
    this.#guardStarted();
    const result = ledgerView(this.state, guaranteeId);
    if (!result) throw notFound(`担保不存在：${guaranteeId}`);
    return result;
  }

  patientStatement(guaranteeId) {
    this.#guardStarted();
    const result = patientView(this.state, guaranteeId);
    if (!result) throw notFound(`担保不存在：${guaranteeId}`);
    return result;
  }
}
