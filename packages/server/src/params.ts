// A shared query type as it arrives: any field may be missing, and every value is unparsed text.
export type RawQuery<T> = { [K in keyof T]?: string };

export class BadRequestError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'BadRequestError';
  }
}

const ISO_DAY_RE = /^(\d{4})-(\d{2})-(\d{2})$/;

function isCalendarDay(value: string): boolean {
  const match = ISO_DAY_RE.exec(value);
  if (!match) return false;

  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  if (month < 1 || month > 12 || day < 1) return false;

  const leap = year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);
  const daysInMonth = [31, leap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
  return day <= daysInMonth[month - 1]!;
}

const TIMESTAMP_RE =
  /^\d{4}-\d{2}-\d{2}(?:[T ]\d{2}:\d{2}(?::\d{2}(?:\.\d{1,6})?)?(?:Z|[+-]\d{2}(?::?\d{2})?)?)?$/;

export function timestampParam(raw: string | undefined, field: string): string | undefined {
  if (raw === undefined) return undefined;
  const value = raw.trim();
  if (value === '') return undefined;
  if (
    !TIMESTAMP_RE.test(value) ||
    !isCalendarDay(value.slice(0, 10)) ||
    Number.isNaN(Date.parse(value))
  ) {
    throw new BadRequestError(
      `${field} must be YYYY-MM-DD or an ISO timestamp (got '${value}')`,
    );
  }
  return value;
}

export function isoDayParam(raw: string | undefined): string | undefined {
  if (raw === undefined) return undefined;
  const value = raw.trim();
  if (!isCalendarDay(value)) return undefined;
  return value;
}

export function enumParam<const T extends string>(
  raw: string | undefined,
  field: string,
  allowed: readonly T[],
  fallback: T,
): T {
  if (raw === undefined) return fallback;
  if (typeof raw !== 'string') {
    throw new BadRequestError(`${field} must be a single value (got '${String(raw)}')`);
  }
  const value = raw.trim();
  if (!allowed.some((candidate) => candidate === value)) {
    throw new BadRequestError(
      `${field} must be one of ${allowed.join(', ')} (got '${value}')`,
    );
  }
  return value as T;
}
