const MONTH_NAMES: Record<string, number> = {
	JAN: 1, FEB: 2, MAR: 3, APR: 4, MAY: 5, JUN: 6,
	JUL: 7, AUG: 8, SEP: 9, OCT: 10, NOV: 11, DEC: 12,
};

const DAY_NAMES: Record<string, number> = {
	SUN: 0, MON: 1, TUE: 2, WED: 3, THU: 4, FRI: 5, SAT: 6,
};

export interface ParsedCronSchedule {
	readonly expression: string;
	readonly timeZone: string;
	readonly minutes: readonly number[];
	readonly hours: readonly number[];
	readonly daysOfMonth: readonly number[];
	readonly months: readonly number[];
	readonly daysOfWeek: readonly number[];
	readonly dayOfMonthWildcard: boolean;
	readonly dayOfWeekWildcard: boolean;
}

interface TimeZoneParts {
	year: number;
	month: number;
	day: number;
	hour: number;
	minute: number;
	second: number;
}

const MAX_CACHE_SIZE = 256;
const MAX_SEARCH_DAYS = 366 * 8;
const formatterCache = new Map<string, Intl.DateTimeFormat>();
const cronCache = new Map<string, ParsedCronSchedule>();

function cacheSet<T>(cache: Map<string, T>, key: string, value: T): T {
	if (cache.size >= MAX_CACHE_SIZE) {
		const oldest = cache.keys().next().value;
		if (oldest !== undefined) cache.delete(oldest);
	}
	cache.set(key, value);
	return value;
}

function getFormatter(timeZone: string): Intl.DateTimeFormat {
	const cached = formatterCache.get(timeZone);
	if (cached) return cached;
	try {
		const formatter = new Intl.DateTimeFormat('en-US', {
			timeZone,
			calendar: 'gregory',
			numberingSystem: 'latn',
			year: 'numeric',
			month: '2-digit',
			day: '2-digit',
			hour: '2-digit',
			minute: '2-digit',
			second: '2-digit',
			hourCycle: 'h23',
		});
		return cacheSet(formatterCache, timeZone, formatter);
	} catch {
		throw new RangeError(`Invalid IANA time zone: ${timeZone}`);
	}
}

export function validateTimeZone(timeZone: string): string {
	if (typeof timeZone !== 'string' || !timeZone.trim()) throw new TypeError('Time zone must be a nonempty string');
	const normalized = timeZone.trim();
	getFormatter(normalized);
	return normalized;
}

function parseNumber(raw: string, label: string): number {
	if (!/^\d+$/.test(raw)) throw new RangeError(`Invalid ${label} value: ${raw}`);
	return Number(raw);
}

function parseValue(raw: string, min: number, max: number, names?: Record<string, number>): number {
	const named = names?.[raw.toUpperCase()];
	const value = named ?? parseNumber(raw, 'cron');
	if (!Number.isSafeInteger(value) || value < min || value > max) {
		throw new RangeError(`Cron value ${raw} must be between ${min} and ${max}`);
	}
	return value;
}

function parsePositiveStep(raw: string): number {
	const step = parseNumber(raw, 'cron step');
	if (step < 1) throw new RangeError('Cron step must be at least 1');
	return step;
}

function parseCronField(
	raw: string,
	min: number,
	max: number,
	names?: Record<string, number>,
	normalizeSunday = false,
): { values: number[]; wildcard: boolean } {
	if (raw.includes('?') && raw !== '?') throw new RangeError('Cron "?" wildcard must occupy the entire field');
	const wildcard = raw === '*' || raw === '?';
	const values = new Set<number>();
	for (const segment of raw.split(',')) {
		if (!segment) throw new RangeError('Cron fields cannot contain empty list entries');
		const parts = segment.split('/');
		if (parts.length > 2) throw new RangeError(`Invalid cron segment: ${segment}`);
		const base = parts[0];
		const step = parts[1] === undefined ? 1 : parsePositiveStep(parts[1]);
		let start: number;
		let end: number;
		if (base === '*' || base === '?') {
			start = min;
			end = max;
		} else if (base.includes('-')) {
			const range = base.split('-');
			if (range.length !== 2) throw new RangeError(`Invalid cron range: ${base}`);
			start = parseValue(range[0], min, max, names);
			end = parseValue(range[1], min, max, names);
			if (start > end) throw new RangeError(`Cron range must ascend: ${base}`);
		} else {
			start = parseValue(base, min, max, names);
			end = parts[1] === undefined ? start : max;
		}
		for (let value = start; value <= end; value += step) {
			values.add(normalizeSunday && value === 7 ? 0 : value);
		}
	}
	if (values.size === 0) throw new RangeError('Cron field must match at least one value');
	return { values: [...values].sort((a, b) => a - b), wildcard };
}

export function parseCron(expression: string, timeZone = 'UTC'): ParsedCronSchedule {
	if (typeof expression !== 'string' || !expression.trim()) throw new TypeError('Cron expression must be a nonempty string');
	const normalizedZone = validateTimeZone(timeZone);
	const normalizedExpression = expression.trim();
	const cacheKey = `${normalizedExpression}\u0000${normalizedZone}`;
	const cached = cronCache.get(cacheKey);
	if (cached) return cached;

	const fields = normalizedExpression.split(/\s+/);
	if (fields.length !== 5) throw new RangeError('Cron expression must contain five fields: minute hour day month weekday');
	const minute = parseCronField(fields[0], 0, 59);
	const hour = parseCronField(fields[1], 0, 23);
	const dayOfMonth = parseCronField(fields[2], 1, 31);
	const month = parseCronField(fields[3], 1, 12, MONTH_NAMES);
	const dayOfWeek = parseCronField(fields[4], 0, 7, DAY_NAMES, true);
	const parsed: ParsedCronSchedule = Object.freeze({
		expression: normalizedExpression,
		timeZone: normalizedZone,
		minutes: Object.freeze(minute.values),
		hours: Object.freeze(hour.values),
		daysOfMonth: Object.freeze(dayOfMonth.values),
		months: Object.freeze(month.values),
		daysOfWeek: Object.freeze(dayOfWeek.values),
		dayOfMonthWildcard: dayOfMonth.wildcard,
		dayOfWeekWildcard: dayOfWeek.wildcard,
	});
	return cacheSet(cronCache, cacheKey, parsed);
}

function timeZoneParts(ms: number, timeZone: string): TimeZoneParts {
	const values: Partial<Record<Intl.DateTimeFormatPartTypes, string>> = {};
	for (const part of getFormatter(timeZone).formatToParts(new Date(ms))) {
		if (part.type !== 'literal') values[part.type] = part.value;
	}
	const numeric = (type: Intl.DateTimeFormatPartTypes): number => {
		const raw = values[type];
		if (raw === undefined) throw new Error(`Time zone formatter omitted ${type}`);
		return Number(raw);
	};
	return {
		year: numeric('year'),
		month: numeric('month'),
		day: numeric('day'),
		hour: numeric('hour') % 24,
		minute: numeric('minute'),
		second: numeric('second'),
	};
}

function timeZoneOffsetMs(ms: number, timeZone: string): number {
	const parts = timeZoneParts(ms, timeZone);
	const asUtc = Date.UTC(parts.year, parts.month - 1, parts.day, parts.hour, parts.minute, parts.second);
	const wholeSecond = Math.floor(ms / 1000) * 1000;
	return asUtc - wholeSecond;
}

function localToUtcInstants(
	year: number,
	month: number,
	day: number,
	hour: number,
	minute: number,
	timeZone: string,
): number[] {
	const guess = Date.UTC(year, month - 1, day, hour, minute, 0, 0);
	const offsets = new Set<number>([
		timeZoneOffsetMs(guess - 86_400_000, timeZone),
		timeZoneOffsetMs(guess, timeZone),
		timeZoneOffsetMs(guess + 86_400_000, timeZone),
	]);
	const matches = new Set<number>();
	for (const offset of offsets) {
		const candidate = guess - offset;
		const parts = timeZoneParts(candidate, timeZone);
		if (
			parts.year === year &&
			parts.month === month &&
			parts.day === day &&
			parts.hour === hour &&
			parts.minute === minute
		) {
			matches.add(candidate);
		}
	}
	return [...matches].sort((a, b) => a - b);
}

function asTimestamp(value: number | Date, label: string): number {
	const numeric = value instanceof Date ? value.getTime() : value;
	if (typeof numeric !== 'number' || !Number.isFinite(numeric)) {
		throw new RangeError(`${label} must be a valid timestamp`);
	}
	return Math.trunc(numeric);
}

function dayMatches(parsed: ParsedCronSchedule, year: number, month: number, day: number): boolean {
	const weekday = new Date(Date.UTC(year, month - 1, day)).getUTCDay();
	const dayOfMonthMatches = parsed.daysOfMonth.includes(day);
	const dayOfWeekMatches = parsed.daysOfWeek.includes(weekday);
	if (parsed.dayOfMonthWildcard) return parsed.dayOfWeekWildcard ? true : dayOfWeekMatches;
	if (parsed.dayOfWeekWildcard) return dayOfMonthMatches;
	return dayOfMonthMatches || dayOfWeekMatches;
}

export function nextCronOccurrence(cron: string, after: number | Date, timeZone = 'UTC'): number {
	const parsed = parseCron(cron, timeZone);
	const afterMs = asTimestamp(after, 'Cron cursor');
	const localStart = timeZoneParts(afterMs, parsed.timeZone);
	const dayBase = Date.UTC(localStart.year, localStart.month - 1, localStart.day);

	for (let offset = 0; offset < MAX_SEARCH_DAYS; offset++) {
		const date = new Date(dayBase + offset * 86_400_000);
		const year = date.getUTCFullYear();
		const month = date.getUTCMonth() + 1;
		const day = date.getUTCDate();
		if (!parsed.months.includes(month) || !dayMatches(parsed, year, month, day)) continue;
		for (const hour of parsed.hours) {
			for (const minute of parsed.minutes) {
				for (const candidate of localToUtcInstants(year, month, day, hour, minute, parsed.timeZone)) {
					if (candidate > afterMs) return candidate;
				}
			}
		}
	}
	throw new RangeError(`Cron expression has no occurrence within ${MAX_SEARCH_DAYS} days: ${parsed.expression}`);
}

export function previousCronOccurrence(cron: string, before: number | Date, timeZone = 'UTC'): number {
	const parsed = parseCron(cron, timeZone);
	const beforeMs = asTimestamp(before, 'Cron cursor');
	const localStart = timeZoneParts(beforeMs, parsed.timeZone);
	const dayBase = Date.UTC(localStart.year, localStart.month - 1, localStart.day);

	for (let offset = 0; offset < MAX_SEARCH_DAYS; offset++) {
		const date = new Date(dayBase - offset * 86_400_000);
		const year = date.getUTCFullYear();
		const month = date.getUTCMonth() + 1;
		const day = date.getUTCDate();
		if (!parsed.months.includes(month) || !dayMatches(parsed, year, month, day)) continue;
		for (let hourIndex = parsed.hours.length - 1; hourIndex >= 0; hourIndex--) {
			for (let minuteIndex = parsed.minutes.length - 1; minuteIndex >= 0; minuteIndex--) {
				const candidates = localToUtcInstants(
					year,
					month,
					day,
					parsed.hours[hourIndex],
					parsed.minutes[minuteIndex],
					parsed.timeZone,
				);
				for (let index = candidates.length - 1; index >= 0; index--) {
					if (candidates[index] <= beforeMs) return candidates[index];
				}
			}
		}
	}
	throw new RangeError(`Cron expression has no occurrence within ${MAX_SEARCH_DAYS} days: ${parsed.expression}`);
}
