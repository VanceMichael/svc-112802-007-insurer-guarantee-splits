import { AppError, forbidden, unauthorized } from './errors.mjs';

/**
 * node:http 的 IncomingMessage.headers 是小写键的普通对象（非 Fetch Headers），
 * 统一通过该助手读取，避免大小写差异。
 */
function header(req, name) {
  const value = req.headers[name.toLowerCase()];
  return Array.isArray(value) ? value[0] : value;
}

/**
 * 演示用身份模型：请求头携带
 *   x-actor-role: insurer | desk | hospital | patient
 *   x-actor-id:   机构或人员代号（医院视角时即医院代号，如 H2）
 * 生产环境应替换为签名令牌，这里把角色边界显式化，便于测试越权拦截。
 */
export function authenticate(req) {
  const role = header(req, 'x-actor-role');
  const actorId = header(req, 'x-actor-id');
  if (!role || !actorId) throw unauthorized();
  if (!['insurer', 'desk', 'hospital', 'patient'].includes(role)) {
    throw unauthorized('未知角色：' + role);
  }
  return { role, actorId };
}

export function requireRole(actor, ...roles) {
  if (!roles.includes(actor.role)) {
    throw forbidden(`角色 ${actor.role} 无权访问，需要 ${roles.join(' / ')}`);
  }
}

export function requireHospital(actor, hospital) {
  if (actor.role !== 'hospital' || actor.actorId !== hospital) {
    throw forbidden('医院只能访问本院行项目');
  }
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > 1_048_576) {
        reject(new AppError('PAYLOAD_TOO_LARGE', '请求体超过 1 MiB 限制', { status: 413 }));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

export async function readJson(req) {
  if (req.method === 'GET' || req.method === 'DELETE') return {};
  const text = await readBody(req);
  if (!text.trim()) return {};
  try {
    const body = JSON.parse(text);
    if (typeof body !== 'object' || body === null || Array.isArray(body)) {
      throw new Error('body 必须是 JSON 对象');
    }
    return body;
  } catch (error) {
    if (error instanceof AppError) throw error;
    throw new AppError('INVALID_JSON', '请求体不是合法 JSON 对象：' + error.message, { status: 400 });
  }
}

export function sendJson(res, status, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(body),
  });
  res.end(body);
}

export function sendError(res, error) {
  if (error instanceof AppError) {
    sendJson(res, error.status, {
      error: { code: error.code, message: error.message, details: error.details ?? null },
    });
    return;
  }
  sendJson(res, 500, { error: { code: 'INTERNAL', message: error.message } });
}
