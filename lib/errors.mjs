/**
 * 业务错误：带稳定 code 与 HTTP 状态，便于 API 层统一渲染。
 */
export class AppError extends Error {
  constructor(code, message, { status = 400, details } = {}) {
    super(message);
    this.name = 'AppError';
    this.code = code;
    this.status = status;
    if (details !== undefined) this.details = details;
  }
}

export const badRequest = (code, message, details) =>
  new AppError(code, message, { status: 400, details });

export const unauthorized = (message = '缺少调用身份') =>
  new AppError('UNAUTHORIZED', message, { status: 401 });

export const forbidden = (message = '该身份无权执行此操作') =>
  new AppError('FORBIDDEN', message, { status: 403 });

export const notFound = (message) => new AppError('NOT_FOUND', message, { status: 404 });

export const conflict = (code, message, details) =>
  new AppError(code, message, { status: 409, details });

export const unprocessable = (code, message, details) =>
  new AppError(code, message, { status: 422, details });
