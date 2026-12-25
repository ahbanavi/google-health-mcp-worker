// Reads the GPS track out of a TCX file from Google's exportExerciseTcx.

export const TRACK_COLUMNS = ["time", "lat", "lon", "altitude_m", "distance_m", "heart_rate"] as const;
export type TrackRow = [time: string | null, ...values: (number | null)[]];

const field = (block: string, tag: string) =>
	new RegExp(`<(?:\\w+:)?${tag}(?:\\s[^>]*)?>\\s*([^<\\s][^<]*?)\\s*<`).exec(block)?.[1];

function num(s: string | undefined, digits: number): number | null {
	const n = s === undefined ? Number.NaN : Number(s);
	return Number.isFinite(n) ? Number(n.toFixed(digits)) : null;
}

/**
 * At most maxPoints track points, evenly spaced, first and last included. A three-hour hike has
 * over 10,000 points, so only the ones returned are parsed. Points without a position are skipped.
 * Times stay as they are in the file (RFC 3339).
 */
export function readTrack(tcx: string, maxPoints: number): { total: number; rows: TrackRow[] } {
	const blocks = tcx.split(/<(?:\w+:)?Trackpoint(?=[\s>])/).slice(1).filter((b) => b.includes("LatitudeDegrees"));
	const total = blocks.length;
	const n = Math.min(total, maxPoints);
	const rows: TrackRow[] = [];
	for (let i = 0; i < n; i++) {
		const b = blocks[n === 1 ? 0 : Math.round((i * (total - 1)) / (n - 1))];
		const hr = b.indexOf("HeartRateBpm");
		rows.push([
			field(b, "Time") ?? null,
			num(field(b, "LatitudeDegrees"), 5),
			num(field(b, "LongitudeDegrees"), 5),
			num(field(b, "AltitudeMeters"), 1),
			num(field(b, "DistanceMeters"), 0),
			num(hr < 0 ? undefined : field(b.slice(hr), "Value"), 0),
		]);
	}
	return { total, rows };
}
