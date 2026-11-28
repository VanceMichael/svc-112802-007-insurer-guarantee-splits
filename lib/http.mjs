import { createServer } from 'node:http';
import { DirectPayApp } from './commands.mjs';
import { authenticate, readJson, sendError, sendJson, requireRole } from './http-util.mjs';
import { badRequest } from './errors.mjs';

/**
 * 路由表：路径常量集中声明，角色边界在每个处理器上显式检查。
 * 医院视角的处理器内部再做“只看本院行项目”的强制过滤。
 */
export const ROUTES = {
  guarantees: '/api/guarantees',
  rates: '/api/rates',
  reservations: '/api/reservations',
  reservationRelease: '/api/reservations/release',
  reprice: '/api/reprice',
  bills: '/api/bills',
  billsVoid: '/api/bills/void',
  adjudications: '/api/adjudications',
  receipts: '/api/gateway/receipts',
  handoffs: '/api/handoffs',
  deposits: '/api/deposits',
  depositApply: '/api/deposits/apply',
  depositRefund: '/api/deposits/refund',
  hospitalGuarantee: '/api/hospital/guarantees',
  ledger: '/api/ledger',
  patient: '/api/patient/statement',
};

export function createApp(app) {
  return createServer(async (req, res) => {
    try {
      const url = new URL(req.url, 'http://localhost');
      const path = url.pathname;

      // 健康检查不要求身份
      if (req.method === 'GET' && path === '/health') {
        sendJson(res, 200, { ok: true });
        return;
      }

      const actor = authenticate(req);
      const body = await readJson(req);
      const query = Object.fromEntries(url.searchParams);

      switch (path) {
        // ---------- 保险方 ----------
        case ROUTES.guarantees: {
          requireRole(actor, 'insurer');
          const data = await app.registerGuarantee(body);
          sendJson(res, 201, data);
          return;
        }
        case ROUTES.rates: {
          requireRole(actor, 'insurer');
          const data = await app.registerRate(body);
          sendJson(res, 201, data);
          return;
        }
        case ROUTES.adjudications: {
          requireRole(actor, 'insurer');
          const data = await app.adjudicate({ ...body, adjudicatedBy: body.adjudicatedBy ?? actor.actorId });
          sendJson(res, 200, data);
          return;
        }
        case ROUTES.receipts: {
          requireRole(actor, 'insurer');
          const data = await app.recordReceipt(body);
          sendJson(res, 200, data);
          return;
        }
        case ROUTES.ledger: {
          requireRole(actor, 'insurer', 'desk');
          if (!query.guaranteeId) throw badRequest('VALIDATION', '查询参数 guaranteeId 必填');
          sendJson(res, 200, await app.ledger(query.guaranteeId));
          return;
        }

        // ---------- 就医服务台 ----------
        case ROUTES.reprice: {
          requireRole(actor, 'insurer', 'desk');
          sendJson(res, 200, await app.repricePending(body));
          return;
        }
        case ROUTES.handoffs: {
          requireRole(actor, 'desk');
          sendJson(res, 201, await app.registerHandoff(body));
          return;
        }
        case ROUTES.deposits: {
          requireRole(actor, 'desk', 'hospital');
          sendJson(res, 201, await app.receiveDeposit(body));
          return;
        }
        case ROUTES.depositApply: {
          requireRole(actor, 'desk', 'hospital');
          sendJson(res, 200, await app.applyDeposit(body));
          return;
        }
        case ROUTES.depositRefund: {
          requireRole(actor, 'desk', 'hospital');
          sendJson(res, 200, await app.refundDeposit(body));
          return;
        }

        // ---------- 医院 ----------
        case ROUTES.reservations: {
          requireRole(actor, 'hospital');
          sendJson(res, 201, await app.holdReservation({ ...body, hospital: actor.actorId }));
          return;
        }
        case ROUTES.reservationRelease: {
          requireRole(actor, 'hospital');
          sendJson(res, 200, await app.releaseReservation(body));
          return;
        }
        case ROUTES.bills: {
          requireRole(actor, 'hospital');
          sendJson(res, 201, await app.submitLine({ ...body, billFrom: actor.actorId }));
          return;
        }
        case ROUTES.billsVoid: {
          requireRole(actor, 'hospital');
          sendJson(res, 200, await app.voidLine({ ...body, billFrom: actor.actorId }));
          return;
        }
        case ROUTES.hospitalGuarantee: {
          requireRole(actor, 'hospital');
          if (!query.guaranteeId) throw badRequest('VALIDATION', '查询参数 guaranteeId 必填');
          // 视角被强制绑定到调用医院，任何医院都只能看本院行项目。
          sendJson(res, 200, await app.hospitalGuaranteeView(query.guaranteeId, actor.actorId));
          return;
        }

        // ---------- 患者 ----------
        case ROUTES.patient: {
          requireRole(actor, 'patient');
          if (!query.guaranteeId) throw badRequest('VALIDATION', '查询参数 guaranteeId 必填');
          sendJson(res, 200, await app.patientStatement(query.guaranteeId));
          return;
        }
        default:
          sendJson(res, 404, { error: { code: 'NOT_FOUND', message: `没有此路径：${path}` } });
      }
    } catch (error) {
      sendError(res, error);
    }
  });
}

export async function buildApp(dataDir) {
  const app = new DirectPayApp(dataDir);
  await app.start();
  return { app, server: createApp(app) };
}
