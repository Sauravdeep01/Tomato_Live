import { logger } from '../utils/logger.js';

export function errorHandler(err, req, res, _next) {
  const isSyntaxError = err instanceof SyntaxError && err.status === 400 && 'body' in err;
  const statusCode = isSyntaxError ? 400 : err.statusCode || 500;
  const code = isSyntaxError ? 'INVALID_JSON' : err.code || 'INTERNAL_SERVER_ERROR';
  const isServerError = statusCode >= 500;

  const logMeta = { method: req.method, path: req.path, statusCode, code };
  if (isServerError) {
    logger.error('Request failed', logMeta);
  } else {
    logger.warn('Request error', logMeta);
  }

  const message = isServerError
    ? 'Internal server error'
    : isSyntaxError
      ? 'Malformed JSON request body'
      : err.message || 'Request failed';

  const body = { error: { code, message } };
  if (!isServerError && err.details !== undefined) {
    body.error.details = err.details;
  }

  res.status(statusCode).json(body);
}
