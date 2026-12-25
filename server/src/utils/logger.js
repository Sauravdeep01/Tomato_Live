const LEVEL_PRIORITY = {
  debug: 10,
  info: 20,
  warn: 30,
  error: 40,
};

const SENSITIVE_KEY_PATTERN = /(pass(word)?|secret|token|authorization|cookie|signature|database.?url|connection.?string)/i;

function sanitizeMeta(meta) {
  const clean = {};
  for (const [key, value] of Object.entries(meta)) {
    clean[key] = SENSITIVE_KEY_PATTERN.test(key) ? '[REDACTED]' : value;
  }
  return clean;
}

function getConfiguredLevel() {
  const raw = (process.env.LOG_LEVEL || 'info').toLowerCase();
  return LEVEL_PRIORITY[raw] ? raw : 'info';
}

function writeLog(level, message, meta = {}) {
  if (LEVEL_PRIORITY[level] < LEVEL_PRIORITY[getConfiguredLevel()]) {
    return;
  }

  const line = JSON.stringify({ level, message, ...sanitizeMeta(meta) });
  if (level === 'error' || level === 'warn') {
    console.error(line);
  } else {
    console.log(line);
  }
}

export const logger = {
  debug: (message, meta) => writeLog('debug', message, meta),
  info: (message, meta) => writeLog('info', message, meta),
  warn: (message, meta) => writeLog('warn', message, meta),
  error: (message, meta) => writeLog('error', message, meta),
};
