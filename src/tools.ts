// MCP tools: read-only views over the Google Health API v4 for the signed-in owner.
import { McpServer } from "@modelcontextprotocol/server";
import { getMcpAuthContext } from "agents/mcp/server";
import { env } from "cloudflare:workers";
import { z } from "zod";
import { GoogleGrantRevoked, HealthApi, HealthApiError, type Props, withFreshToken } from "./google";
import { readTrack, TRACK_COLUMNS } from "./tcx";

// ---------------------------------------------------------------------------
// Data type registry (developers.google.com/health/data-types), read scopes we request only.
// kind picks the list/reconcile filter field; ops: L list, R reconcile, D dailyRollUp, U rollUp.
type Kind = "interval" | "sample" | "daily" | "session" | "sleep" | "other";
type TypeInfo = { kind: Kind; ops: string };
export const DATA_TYPES: Record<string, TypeInfo> = {
	"active-energy-burned": { kind: "interval", ops: "LRDU" },
	"active-minutes": { kind: "interval", ops: "LRDU" },
	"active-zone-minutes": { kind: "interval", ops: "LRDU" },
	"activity-level": { kind: "interval", ops: "LR" },
	altitude: { kind: "interval", ops: "LRDU" },
	"blood-glucose": { kind: "sample", ops: "LRDU" },
	"body-fat": { kind: "sample", ops: "LRDU" },
	"calories-in-heart-rate-zone": { kind: "interval", ops: "DU" },
	"core-body-temperature": { kind: "sample", ops: "LRDU" },
	"daily-heart-rate-variability": { kind: "daily", ops: "LR" },
	"daily-heart-rate-zones": { kind: "daily", ops: "LR" },
	"daily-oxygen-saturation": { kind: "daily", ops: "LR" },
	"daily-respiratory-rate": { kind: "daily", ops: "LR" },
	"daily-resting-heart-rate": { kind: "daily", ops: "LR" },
	"daily-sleep-temperature-derivations": { kind: "daily", ops: "LR" },
	"daily-vo2-max": { kind: "daily", ops: "LR" },
	distance: { kind: "interval", ops: "LRDU" },
	exercise: { kind: "session", ops: "LR" },
	floors: { kind: "interval", ops: "RDU" },
	food: { kind: "other", ops: "L" },
	"heart-rate": { kind: "sample", ops: "LRDU" },
	"heart-rate-notification": { kind: "interval", ops: "L" },
	"heart-rate-variability": { kind: "sample", ops: "LR" },
	height: { kind: "sample", ops: "LR" },
	"hydration-log": { kind: "other", ops: "LRDU" },
	"irregular-rhythm-notification": { kind: "other", ops: "L" },
	"nutrition-log": { kind: "other", ops: "LRDU" },
	"oxygen-saturation": { kind: "sample", ops: "LR" },
	"respiratory-rate-sleep-summary": { kind: "sample", ops: "LR" },
	"run-vo2-max": { kind: "sample", ops: "LRDU" },
	"sedentary-period": { kind: "interval", ops: "LRDU" },
	sleep: { kind: "sleep", ops: "LR" },
	speed: { kind: "sample", ops: "LRDU" },
	steps: { kind: "interval", ops: "LRDU" },
	"swim-lengths-data": { kind: "interval", ops: "LRDU" },
	"time-in-heart-rate-zone": { kind: "interval", ops: "LRDU" },
	"total-calories": { kind: "interval", ops: "DU" },
	"vo2-max": { kind: "sample", ops: "LR" },
	weight: { kind: "sample", ops: "LRDU" },
};
const TYPE_NAMES = Object.keys(DATA_TYPES) as [string, ...string[]];

// Google's docs show filter fields in both snake_case and camelCase; try one, fall back to the other.
type FilterStyle = "snake" | "camel";
let filterStyle: FilterStyle = "snake";
const snake = (dt: string) => dt.replace(/-/g, "_");
const camel = (dt: string) => dt.replace(/-([a-z0-9])/g, (_, ch: string) => ch.toUpperCase());

function buildFilter(dt: string, start: string, endExclusive: string, style: FilterStyle): string | undefined {
	const f = style === "snake" ? snake(dt) : camel(dt);
	const range = (field: string) => `${field} >= "${start}" AND ${field} < "${endExclusive}"`;
	switch (DATA_TYPES[dt]?.kind) {
		case "interval":
		case "session":
			return range(`${f}.interval.civil_start_time`);
		case "sample":
			return range(`${f}.sample_time.civil_time`);
		case "daily":
			return range(`${f}.date`);
		case "sleep":
			return range("sleep.interval.civil_end_time");
		default:
			return undefined;
	}
}

/** list/reconcile with a civil date range, retrying with the other filter-field style on 400. */
async function listRange(
	api: HealthApi,
	dt: string,
	start: string,
	endExclusive: string,
	opts: { method?: "list" | "reconcile"; pageSize?: number; maxPoints?: number; rawFilter?: string } = {},
) {
	const method = opts.method || (DATA_TYPES[dt]?.ops.includes("R") ? "reconcile" : "list");
	const pageSize = opts.pageSize || (dt === "sleep" || dt === "exercise" ? 25 : 1000);
	const maxPoints = opts.maxPoints || 500;
	if (opts.rawFilter !== undefined) return api.list(dt, opts.rawFilter || undefined, pageSize, maxPoints, method);
	try {
		return await api.list(dt, buildFilter(dt, start, endExclusive, filterStyle), pageSize, maxPoints, method);
	} catch (e) {
		if (!(e instanceof HealthApiError) || e.status !== 400 || DATA_TYPES[dt]?.kind === "sleep") throw e;
		const other: FilterStyle = filterStyle === "snake" ? "camel" : "snake";
		const r = await api.list(dt, buildFilter(dt, start, endExclusive, other), pageSize, maxPoints, method);
		filterStyle = other;
		return r;
	}
}

// ---------------------------------------------------------------------------
// Dates and compaction

const DATE = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "YYYY-MM-DD");
const DATETIME = z.string().regex(/^\d{4}-\d{2}-\d{2}(T\d{2}:\d{2})?$/, "YYYY-MM-DD or YYYY-MM-DDTHH:MM");

function addDays(date: string, n: number): string {
	const [y, m, d] = date.split("-").map(Number);
	return new Date(Date.UTC(y, m - 1, d + n)).toISOString().slice(0, 10);
}
function daysBetween(a: string, b: string): number {
	return Math.round((Date.parse(`${b}T00:00:00Z`) - Date.parse(`${a}T00:00:00Z`)) / 86_400_000);
}
function checkRange(start: string, end: string, maxDays: number) {
	const n = daysBetween(start, end) + 1;
	if (n < 1) throw new UserError("end_date is before start_date");
	if (n > maxDays) throw new UserError(`range is ${n} days; this tool allows at most ${maxDays}`);
	return n;
}
function* chunks(start: string, endExclusive: string, size: number) {
	for (let s = start; s < endExclusive; s = addDays(s, size)) {
		const e = addDays(s, size);
		yield [s, e < endExclusive ? e : endExclusive] as const;
	}
}

const pad = (n: number) => String(n).padStart(2, "0");
const isDateObj = (v: any) =>
	v && typeof v === "object" && "year" in v && Object.keys(v).every((k) => ["year", "month", "day"].includes(k));
const fmtDate = (v: any) => `${v.year}-${pad(v.month || 1)}-${pad(v.day || 1)}`;
const fmtTime = (v: any) => `${pad(v.hours || 0)}:${pad(v.minutes || 0)}${v.seconds ? `:${pad(v.seconds)}` : ""}`;

function sourceLabel(ds: any): string | undefined {
	if (!ds || typeof ds !== "object") return undefined;
	return (
		ds.device?.displayName ||
		[ds.device?.manufacturer, ds.device?.model].filter(Boolean).join(" ") ||
		ds.application?.displayName ||
		ds.application?.packageName ||
		ds.platform ||
		ds.recordingMethod
	);
}

/** Physical RFC 3339 time + Google offset ("3600s") -> local "YYYY-MM-DDTHH:MM[:SS]". */
function toLocal(iso: string, offset: string): string {
	const m = /^(-?\d+(?:\.\d+)?)s$/.exec(offset || "");
	const t = Date.parse(iso);
	if (!m || Number.isNaN(t)) return iso;
	const s = new Date(t + Number(m[1]) * 1000).toISOString().slice(0, 19);
	return s.endsWith(":00") ? s.slice(0, 16) : s;
}

const RESOURCE_KEYS = new Set(["name", "dataPointName"]);

/**
 * Shrinks Google's verbose JSON for the model: civil dates and physical times become local time
 * strings, int64 strings become numbers, floats are rounded, resource names and timestamps of
 * record bookkeeping are dropped.
 */
export function compact(v: any): any {
	if (Array.isArray(v)) return v.map(compact);
	if (v && typeof v === "object") {
		if (isDateObj(v)) return fmtDate(v);
		const keys = Object.keys(v);
		if (isDateObj(v.date) && keys.every((k) => k === "date" || k === "time")) {
			return fmtDate(v.date) + (v.time ? `T${fmtTime(v.time)}` : "");
		}
		if (keys.length && keys.every((k) => ["hours", "minutes", "seconds", "nanos"].includes(k))) return fmtTime(v);
		// ObservationSampleTime {physicalTime, utcOffset, civilTime} -> one local time string
		if (typeof v.physicalTime === "string" && keys.every((k) => ["physicalTime", "utcOffset", "civilTime"].includes(k))) {
			return toLocal(v.physicalTime, v.utcOffset);
		}
		const out: any = {};
		for (const [k, val] of Object.entries(v)) {
			if (RESOURCE_KEYS.has(k) && typeof val === "string" && val.startsWith("users/")) continue;
			if (k === "createTime" || k === "updateTime") continue;
			if (k === "dataSource") {
				const s = sourceLabel(val);
				if (s) out.source = s;
				continue;
			}
			// startTime + startUtcOffset (and endTime, eventTime, ...) -> local startTime
			if (k.endsWith("UtcOffset") && typeof v[k.replace(/UtcOffset$/, "Time")] === "string") continue;
			const offKey = k.replace(/Time$/, "UtcOffset");
			if (k.endsWith("Time") && typeof val === "string" && typeof v[offKey] === "string") {
				out[k] = toLocal(val, v[offKey]);
				continue;
			}
			out[k] = compact(val);
		}
		return out;
	}
	if (typeof v === "string") {
		if (/^-?\d{1,15}$/.test(v)) return Number(v);
		const dur = /^(\d+)\.\d+s$/.exec(v);
		if (dur) return `${dur[1]}s`;
		return v;
	}
	if (typeof v === "number" && !Number.isInteger(v)) {
		return Math.abs(v) < 1 ? Math.round(v * 1e4) / 1e4 : Math.round(v * 100) / 100;
	}
	return v;
}

/** {source, someType: {...}} -> {...fields, source} */
function unwrap(point: any): any {
	const p = compact(point);
	const key = Object.keys(p).find((k) => k !== "source");
	if (!key || typeof p[key] !== "object") return p;
	return p.source ? { ...p[key], source: p.source } : { ...p[key] };
}

// ---------------------------------------------------------------------------
// Plumbing

class UserError extends Error {}

let tzCache: { offsetSec: number; timeZone?: string; at: number } | undefined;
async function userOffset(api: HealthApi) {
	if (tzCache && Date.now() - tzCache.at < 3_600_000) return tzCache;
	const s = await api.get("users/me/settings");
	const m = /^(-?\d+(?:\.\d+)?)s$/.exec(s.utcOffset || "");
	tzCache = { offsetSec: m ? Math.round(Number(m[1])) : 0, timeZone: s.timeZone, at: Date.now() };
	return tzCache;
}

async function run(fn: (api: HealthApi) => Promise<unknown>) {
	try {
		const props = getMcpAuthContext()?.props as Props | undefined;
		if (!props?.googleRefreshToken) throw new UserError("not signed in");
		const fresh = await withFreshToken(env, props);
		const result = await fn(new HealthApi(fresh.googleAccessToken));
		return { content: [{ type: "text" as const, text: JSON.stringify(result) }] };
	} catch (e: any) {
		let msg: string;
		if (e instanceof GoogleGrantRevoked) {
			msg = "Google access was revoked or expired. Reconnect the connector in Claude's settings.";
		} else if (e instanceof HealthApiError && e.status === 403) {
			msg = `Google refused this read (${e.message}). The scope may not have been granted at sign-in; reconnect and keep all boxes ticked.`;
		} else if (e instanceof UserError || e instanceof HealthApiError) {
			msg = e.message;
		} else {
			console.error("tool error:", e?.message);
			msg = `Internal error: ${e?.message || e}`;
		}
		return { content: [{ type: "text" as const, text: msg }], isError: true };
	}
}

const READ_ONLY = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false };

// ---------------------------------------------------------------------------
// Tools

const SUMMARY_ROLLUPS = [
	"steps",
	"distance",
	"floors",
	"total-calories",
	"active-minutes",
	"active-zone-minutes",
	"heart-rate",
];
const SUMMARY_DAILY = [
	"daily-resting-heart-rate",
	"daily-heart-rate-variability",
	"daily-oxygen-saturation",
	"daily-respiratory-rate",
	"daily-sleep-temperature-derivations",
	"daily-vo2-max",
];

const COVERAGE_TYPES = [
	"steps",
	"heart-rate",
	"sleep",
	"exercise",
	"active-zone-minutes",
	"daily-resting-heart-rate",
	"daily-heart-rate-variability",
	"daily-oxygen-saturation",
	"daily-respiratory-rate",
	"daily-sleep-temperature-derivations",
	"daily-vo2-max",
	"heart-rate-variability",
	"oxygen-saturation",
	"weight",
	"body-fat",
	"hydration-log",
	"nutrition-log",
	"irregular-rhythm-notification",
];

export function createServer() {
	const server = new McpServer(
		{ name: "google-health", version: "0.1.0" },
		{
			instructions:
				"Read-only access to the owner's Google Health data (Fitbit or Pixel Watch, synced through the Google Health app). " +
				"Dates are civil dates in the owner's local time zone (YYYY-MM-DD); end dates are inclusive. " +
				"All times in results are local times in that zone (see the profile tool), without an offset. " +
				"Start with daily_summary for trends, sleep for nights, exercises for workouts, exercise_route for a workout's GPS track, " +
				"heart_rate for intraday detail, " +
				"available_data to see which data types exist, and query_data for anything else. " +
				"Numbers come straight from Google; field names follow the Google Health API v4 schema.",
		},
	);

	server.registerTool(
		"daily_summary",
		{
			title: "Daily health summary",
			description:
				"Per-day totals and daily metrics for a date range (max 31 days): steps, distance, floors, total calories, " +
				"active minutes, active zone minutes, heart rate min/avg/max, resting heart rate, HRV, SpO2, respiratory rate, " +
				"nightly skin temperature deviation and VO2 max. Values are merged across sources like the Google Health app.",
			inputSchema: z.object({
				start_date: DATE.describe("First day, YYYY-MM-DD (local)"),
				end_date: DATE.describe("Last day, inclusive, YYYY-MM-DD (local)"),
			}),
			annotations: READ_ONLY,
		},
		async ({ start_date, end_date }) =>
			run(async (api) => {
				checkRange(start_date, end_date, 31);
				const endEx = addDays(end_date, 1);
				const days: Record<string, Record<string, unknown>> = {};
				const errors: Record<string, string> = {};
				const day = (d: string) => (days[d] ||= {});

				const jobs: Promise<void>[] = [];
				for (const dt of SUMMARY_ROLLUPS) {
					for (const [s, e] of chunks(start_date, endEx, 14)) {
						jobs.push(
							api.dailyRollUp(dt, s, e).then((pts) => {
								for (const p of pts) {
									const c = compact(p);
									const d = String(c.civilStartTime).slice(0, 10);
									const key = Object.keys(c).find((k) => k !== "civilStartTime" && k !== "civilEndTime");
									if (key) day(d)[key] = c[key];
								}
							}),
						);
					}
				}
				for (const dt of SUMMARY_DAILY) {
					jobs.push(
						listRange(api, dt, start_date, endEx).then(({ points }) => {
							const key = camel(dt).replace(/^daily(.)/, (_, ch: string) => ch.toLowerCase());
							for (const p of points) {
								const u = unwrap(p);
								const d = typeof u.date === "string" ? u.date : undefined;
								if (!d) continue;
								delete u.date;
								day(d)[key] = u;
							}
						}),
					);
				}
				const settled = await Promise.allSettled(jobs);
				const allJobs = [...SUMMARY_ROLLUPS.flatMap((dt) => [...chunks(start_date, endEx, 14)].map(() => dt)), ...SUMMARY_DAILY];
				settled.forEach((r, i) => {
					if (r.status === "rejected") errors[allJobs[i]] = String(r.reason?.message || r.reason);
				});
				const ordered = Object.keys(days)
					.sort()
					.map((d) => ({ date: d, ...days[d] }));
				return Object.keys(errors).length ? { days: ordered, errors } : { days: ordered };
			}),
	);

	server.registerTool(
		"sleep",
		{
			title: "Sleep sessions",
			description:
				"Sleep sessions that ended within a date range (max 62 days): start/end, type, summary (minutes asleep, " +
				"per-stage minutes, efficiency where available). Set include_stages for the stage-by-stage timeline.",
			inputSchema: z.object({
				start_date: DATE.describe("First wake-up day, YYYY-MM-DD (local)"),
				end_date: DATE.describe("Last wake-up day, inclusive"),
				include_stages: z.boolean().default(false).describe("Include stage segments and short awakenings"),
			}),
			annotations: READ_ONLY,
		},
		async ({ start_date, end_date, include_stages }) =>
			run(async (api) => {
				checkRange(start_date, end_date, 62);
				const { points, truncated } = await listRange(api, "sleep", start_date, addDays(end_date, 1), {
					maxPoints: 100,
				});
				const sessions = points.map((p) => {
					const s = unwrap(p);
					if (!include_stages) {
						delete s.stages;
						delete s.shortAwakenings;
						delete s.outOfBedSegments;
					}
					return s;
				});
				return truncated ? { sessions, truncated } : { sessions };
			}),
	);

	server.registerTool(
		"exercises",
		{
			title: "Workouts",
			description:
				"Exercise sessions that started within a date range (max 92 days): type, name, start/end, active duration " +
				"and metrics summary (heart rate, calories, distance, zones). Set include_splits for splits and events. " +
				"exerciseMetadata.hasGps marks the ones exercise_route has a GPS track for.",
			inputSchema: z.object({
				start_date: DATE,
				end_date: DATE.describe("Inclusive"),
				include_splits: z.boolean().default(false),
			}),
			annotations: READ_ONLY,
		},
		async ({ start_date, end_date, include_splits }) =>
			run(async (api) => {
				checkRange(start_date, end_date, 92);
				const { points, truncated } = await listRange(api, "exercise", start_date, addDays(end_date, 1), {
					maxPoints: 200,
				});
				const sessions = points.map((p) => {
					const s = unwrap(p);
					if (!include_splits) {
						delete s.splits;
						delete s.splitSummaries;
						delete s.exerciseEvents;
					}
					return s;
				});
				return truncated ? { sessions, truncated } : { sessions };
			}),
	);

	server.registerTool(
		"exercise_route",
		{
			title: "Workout GPS track",
			description:
				"The GPS track of one workout: local time, latitude, longitude, altitude, cumulative distance and heart rate " +
				"per point, where recorded. Points are evenly thinned to max_points; total_points says how many were recorded. " +
				"Only workouts with exerciseMetadata.hasGps in the exercises tool have one.",
			inputSchema: z.object({
				start: z
					.string()
					.regex(/^\d{4}-\d{2}-\d{2}(T\d{2}:\d{2}(:\d{2})?)?$/, "YYYY-MM-DD or YYYY-MM-DDTHH:MM[:SS]")
					.describe("The workout's local startTime from the exercises tool, or its date if only one that day has GPS"),
				max_points: z.number().int().min(2).max(2000).default(200),
			}),
			annotations: READ_ONLY,
		},
		async ({ start, max_points }) =>
			run(async (api) => {
				const day = start.slice(0, 10);
				const { points } = await listRange(api, "exercise", day, addDays(day, 1), { maxPoints: 100 });
				const withGps = points
					.filter((p) => p.exercise?.exerciseMetadata?.hasGps)
					.map((p) => ({ raw: p, workout: unwrap(p) }));
				// Local times are shown without ":00" seconds, so compare them that way.
				const wanted = start.length === 19 ? start.replace(/:00$/, "") : start;
				const found = withGps.filter(({ workout }) => String(workout.interval?.startTime).startsWith(wanted));
				if (found.length !== 1) {
					const list = withGps.map(({ workout }) => `${workout.interval?.startTime} ${workout.displayName || ""}`.trim());
					throw new UserError(
						`${found.length || "No"} workouts with GPS match ${start}. With GPS on ${day}: ${list.join(", ") || "none"}`,
					);
				}
				const { raw, workout } = found[0];
				const name = raw.dataPointName || raw.name;
				if (!name) throw new UserError("Google gave no id for this workout, so its route cannot be exported");
				const { total, rows } = readTrack(await api.exportTcx(name), max_points);
				const offset = raw.exercise.interval?.startUtcOffset;
				for (const r of rows) if (r[0]) r[0] = toLocal(r[0], offset);
				delete workout.splits;
				delete workout.splitSummaries;
				delete workout.exerciseEvents;
				return { workout, total_points: total, columns: TRACK_COLUMNS, points: rows };
			}),
	);

	server.registerTool(
		"heart_rate",
		{
			title: "Intraday heart rate",
			description:
				"Heart rate rolled up into windows (min/avg/max per window) between two local times. Max 7 days and at most " +
				"2016 windows, so pick window_minutes accordingly (e.g. 5 for a day, 60 for a week).",
			inputSchema: z.object({
				start: DATETIME.describe("Local start, YYYY-MM-DD or YYYY-MM-DDTHH:MM"),
				end: DATETIME.describe("Local end, exclusive, YYYY-MM-DD or YYYY-MM-DDTHH:MM"),
				window_minutes: z.number().int().min(1).max(1440).default(15),
			}),
			annotations: READ_ONLY,
		},
		async ({ start, end, window_minutes }) =>
			run(async (api) => {
				const { offsetSec, timeZone } = await userOffset(api);
				const toUtc = (local: string) => Date.parse(`${local.length === 10 ? `${local}T00:00` : local}:00Z`) - offsetSec * 1000;
				const s = toUtc(start);
				const e = toUtc(end);
				if (!(e > s)) throw new UserError("end must be after start");
				if (e - s > 7 * 86_400_000) throw new UserError("range is over 7 days");
				const windows = Math.ceil((e - s) / (window_minutes * 60_000));
				if (windows > 2016) throw new UserError(`${windows} windows; raise window_minutes`);
				const pts = await api.rollUp(
					"heart-rate",
					new Date(s).toISOString(),
					new Date(e).toISOString(),
					window_minutes * 60,
				);
				const rows = pts
					.map((p) => {
						const c = compact(p);
						const key = Object.keys(c).find((k) => !["startTime", "endTime"].includes(k));
						return key && c[key] ? { start: toLocal(p.startTime, `${offsetSec}s`), ...c[key] } : null;
					})
					.filter(Boolean)
					.sort((a: any, b: any) => (a.start < b.start ? -1 : 1));
				return { timeZone, utcOffsetSeconds: offsetSec, window_minutes, windows: rows };
			}),
	);

	server.registerTool(
		"available_data",
		{
			title: "Which data exists",
			description:
				"For the main data types, whether any data exists in the last N days and the newest data point's date. " +
				"Use it to learn what the tracker records before querying.",
			inputSchema: z.object({ days: z.number().int().min(1).max(365).default(30) }),
			annotations: READ_ONLY,
		},
		async ({ days }) =>
			run(async (api) => {
				const today = new Date().toISOString().slice(0, 10);
				const start = addDays(today, -days);
				const end = addDays(today, 2);
				const out: Record<string, string> = {};
				await Promise.all(
					COVERAGE_TYPES.map(async (dt) => {
						try {
							const { points } = await listRange(api, dt, start, end, {
								pageSize: 1,
								maxPoints: 1,
								method: DATA_TYPES[dt].ops.includes("L") ? "list" : "reconcile",
							});
							const m = JSON.stringify(compact(points[0] || {})).match(/\d{4}-\d{2}-\d{2}(T\d{2}:\d{2})?/);
							out[dt] = points.length ? `latest ${m ? m[0] : "(date not found)"}` : "none";
						} catch (e: any) {
							out[dt] = `error: ${e?.message || e}`;
						}
					}),
				);
				return { window: `${start}..${today}`, types: out };
			}),
	);

	server.registerTool(
		"profile",
		{
			title: "Profile and settings",
			description: "The owner's Google Health profile (age, height, stride and similar) and settings (time zone, units).",
			inputSchema: z.object({}),
			annotations: READ_ONLY,
		},
		async () =>
			run(async (api) => {
				const [profile, settings] = await Promise.allSettled([api.get("users/me/profile"), api.get("users/me/settings")]);
				const val = (r: PromiseSettledResult<any>) =>
					r.status === "fulfilled" ? compact(r.value) : { error: String(r.reason?.message || r.reason) };
				return { profile: val(profile), settings: val(settings) };
			}),
	);

	server.registerTool(
		"query_data",
		{
			title: "Query any data type",
			description:
				"Raw access to one data type over a date range. method: 'reconcile' (merged across sources, default), " +
				"'list' (per source, with device names) or 'daily_rollup' (one aggregate per day; max 90 days). " +
				"Types without a date filter (food, hydration-log, nutrition-log, irregular-rhythm-notification) return the " +
				"newest points; pass filter to override (AIP-160 syntax, see Google Health API docs).",
			inputSchema: z.object({
				data_type: z.enum(TYPE_NAMES),
				start_date: DATE,
				end_date: DATE.describe("Inclusive"),
				method: z.enum(["reconcile", "list", "daily_rollup"]).default("reconcile"),
				max_points: z.number().int().min(1).max(2000).default(200),
				filter: z.string().max(500).optional().describe("Raw filter; replaces the date filter"),
			}),
			annotations: READ_ONLY,
		},
		async ({ data_type, start_date, end_date, method, max_points, filter }) =>
			run(async (api) => {
				const info = DATA_TYPES[data_type];
				const endEx = addDays(end_date, 1);
				if (method === "daily_rollup") {
					if (!info.ops.includes("D")) throw new UserError(`${data_type} has no daily rollup`);
					checkRange(start_date, end_date, 90);
					const pts: any[] = [];
					for (const [s, e] of chunks(start_date, endEx, 14)) pts.push(...(await api.dailyRollUp(data_type, s, e)));
					const rows = pts.map((p) => {
						const c = compact(p);
						const key = Object.keys(c).find((k) => k !== "civilStartTime" && k !== "civilEndTime");
						return { date: String(c.civilStartTime).slice(0, 10), ...(key ? c[key] : {}) };
					});
					return { data_type, method, count: rows.length, points: rows.slice(0, max_points) };
				}
				const letter = method === "list" ? "L" : "R";
				if (!info.ops.includes(letter)) throw new UserError(`${data_type} does not support ${method}`);
				checkRange(start_date, end_date, 366);
				const { points, truncated } = await listRange(api, data_type, start_date, endEx, {
					method,
					maxPoints: max_points,
					rawFilter: filter,
				});
				return { data_type, method, count: points.length, truncated, points: points.map(unwrap) };
			}),
	);

	return server;
}
