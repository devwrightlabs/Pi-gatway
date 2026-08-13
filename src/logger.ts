export interface LogFields {
  [key: string]: unknown;
}

function format(level: string, fields: LogFields, msg: string): string {
  const ts = new Date().toISOString();
  return JSON.stringify({ ts, level, msg, ...fields });
}

function shouldLog(): boolean {
  return process.env['NODE_ENV'] !== 'test';
}

export const logger = {
  info(fields: LogFields, msg: string): void {
    if (shouldLog()) console.log(format('info', fields, msg));
  },
  warn(fields: LogFields, msg: string): void {
    if (shouldLog()) console.warn(format('warn', fields, msg));
  },
  error(fields: LogFields, msg: string): void {
    if (shouldLog()) console.error(format('error', fields, msg));
  },
  debug(fields: LogFields, msg: string): void {
    if (process.env['LOG_LEVEL'] === 'debug' && shouldLog()) {
      console.log(format('debug', fields, msg));
    }
  },
};
