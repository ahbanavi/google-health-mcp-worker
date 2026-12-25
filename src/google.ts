// Google OAuth + Google Health API v4 client.
// The Worker holds the owner's Google refresh token inside the OAuth grant props
// (encrypted by workers-oauth-provider); nothing else stores it.

export const HEALTH_SCOPES = [
	"https://www.googleapis.com/auth/googlehealth.activity_and_fitness.readonly",
	"https://www.googleapis.com/auth/googlehealth.location.readonly", // GPS routes (exportExerciseTcx)
	"https://www.googleapis.com/auth/googlehealth.health_metrics_and_measurements.readonly",
	"https://www.googleapis.com/auth/googlehealth.sleep.readonly",
	"https://www.googleapis.com/auth/googlehealth.nutrition.readonly",
	"https://www.googleapis.com/auth/googlehealth.irn.readonly",
	"https://www.googleapis.com/auth/googlehealth.profile.readonly",
	"https://www.googleapis.com/auth/googlehealth.settings.readonly",
];
export const GOOGLE_SCOPES = ["openid", "email", "profile", ...HEALTH_SCOPES];

const GOOGLE_AUTH_URL = "https://accounts.google.com/o/oauth2/v2/auth";
const GOOGLE_TOKEN_URL = "https://oauth2.googleapis.com/token";
const HEALTH_BASE = "https://health.googleapis.com/v4/";

// Props stored with every grant and access token.
export type Props = {
	sub: string; // Google account id (pinned owner)
	email: string;
	name: string;
	googleAccessToken: string;
	googleRefreshToken: string;
	googleExpiresAt: number; // epoch ms
};

export type GoogleTokens = {
	access_token: string;
	expires_in: number;
	refresh_token?: string;
	scope?: string;
	id_token?: string;
};

/** Google said the refresh token is dead (revoked, expired, password change). */
export class GoogleGrantRevoked extends Error {}

export function googleAuthorizeUrl(clientId: string, redirectUri: string, state: string): string {
	const u = new URL(GOOGLE_AUTH_URL);
	u.searchParams.set("client_id", clientId);
	u.searchParams.set("redirect_uri", redirectUri);
	u.searchParams.set("response_type", "code");
	u.searchParams.set("scope", GOOGLE_SCOPES.join(" "));
	u.searchParams.set("state", state);
	// offline + consent: Google returns a refresh token on every sign-in.
	u.searchParams.set("access_type", "offline");
	u.searchParams.set("prompt", "consent");
	return u.href;
}

async function tokenRequest(params: Record<string, string>): Promise<GoogleTokens> {
	const resp = await fetch(GOOGLE_TOKEN_URL, {
		method: "POST",
		headers: { "Content-Type": "application/x-www-form-urlencoded" },
		body: new URLSearchParams(params).toString(),
	});
	const body = (await resp.json().catch(() => ({}))) as GoogleTokens & {
		error?: string;
		error_description?: string;
	};
	if (!resp.ok || !body.access_token) {
		if (body.error === "invalid_grant") throw new GoogleGrantRevoked(body.error_description || "invalid_grant");
		throw new Error(`Google token endpoint ${resp.status}: ${body.error || ""} ${body.error_description || ""}`.trim());
	}
	return body;
}

export function exchangeCode(env: Env, code: string, redirectUri: string): Promise<GoogleTokens> {
	return tokenRequest({
		client_id: env.GOOGLE_CLIENT_ID,
		client_secret: env.GOOGLE_CLIENT_SECRET,
		code,
		grant_type: "authorization_code",
		redirect_uri: redirectUri,
	});
}

export function refreshGoogle(env: Env, refreshToken: string): Promise<GoogleTokens> {
	return tokenRequest({
		client_id: env.GOOGLE_CLIENT_ID,
		client_secret: env.GOOGLE_CLIENT_SECRET,
		refresh_token: refreshToken,
		grant_type: "refresh_token",
	});
}

/** Props with a fresh Google access token. Refreshes in memory if it is about to expire. */
export async function withFreshToken(env: Env, props: Props): Promise<Props> {
	if (props.googleExpiresAt - Date.now() > 60_000) return props;
	const t = await refreshGoogle(env, props.googleRefreshToken);
	return {
		...props,
		googleAccessToken: t.access_token,
		googleRefreshToken: t.refresh_token || props.googleRefreshToken,
		googleExpiresAt: Date.now() + t.expires_in * 1000,
	};
}

export class HealthApiError extends Error {
	constructor(
		public status: number,
		public reason: string,
		message: string,
	) {
		super(message);
	}
}

/** Thin Google Health API v4 client for one user ("users/me"). */
export class HealthApi {
	constructor(private token: string) {}

	private async send(
		method: "GET" | "POST",
		path: string,
		query?: Record<string, string | undefined>,
		body?: unknown,
	): Promise<string> {
		const u = new URL(path, HEALTH_BASE);
		for (const [k, v] of Object.entries(query || {})) if (v !== undefined && v !== "") u.searchParams.set(k, v);
		const resp = await fetch(u.href, {
			method,
			headers: {
				Authorization: `Bearer ${this.token}`,
				...(body ? { "Content-Type": "application/json" } : {}),
			},
			body: body ? JSON.stringify(body) : undefined,
		});
		const text = await resp.text();
		if (!resp.ok) {
			const e = parseJson(text).error || {};
			const reason = e.status || e.details?.[0]?.reason || String(resp.status);
			throw new HealthApiError(resp.status, reason, `${resp.status} ${reason}: ${e.message || text.slice(0, 300)}`);
		}
		return text;
	}

	private async call(method: "GET" | "POST", path: string, query?: Record<string, string | undefined>, body?: unknown) {
		return parseJson(await this.send(method, path, query, body));
	}

	get(path: string, query?: Record<string, string | undefined>) {
		return this.call("GET", path, query);
	}

	post(path: string, body: unknown) {
		return this.call("POST", path, undefined, body);
	}

	/**
	 * dataPoints.list (raw, per source) or dataPoints:reconcile (merged across sources, what the
	 * Google Health app shows), following page tokens up to maxPoints.
	 */
	async list(
		dataType: string,
		filter: string | undefined,
		pageSize: number,
		maxPoints: number,
		method: "list" | "reconcile" = "reconcile",
	) {
		const points: any[] = [];
		let pageToken: string | undefined;
		let truncated = false;
		const suffix = method === "reconcile" ? ":reconcile" : "";
		do {
			const r = await this.get(`users/me/dataTypes/${dataType}/dataPoints${suffix}`, {
				filter,
				pageSize: String(pageSize),
				pageToken,
			});
			points.push(...(r.dataPoints || []));
			pageToken = r.nextPageToken;
			if (points.length >= maxPoints) {
				truncated = Boolean(pageToken) || points.length > maxPoints;
				break;
			}
		} while (pageToken);
		return { points: points.slice(0, maxPoints), truncated };
	}

	/** dataPoints:exportExerciseTcx: one workout's GPS route as a TCX file. Needs the location scope. */
	exportTcx(dataPointName: string) {
		return this.send("GET", `${dataPointName}:exportExerciseTcx`, { alt: "media" });
	}

	/** dataPoints:dailyRollUp over a civil date range [start, endExclusive). */
	async dailyRollUp(dataType: string, start: string, endExclusive: string) {
		const r = await this.post(`users/me/dataTypes/${dataType}/dataPoints:dailyRollUp`, {
			range: { start: civil(start), end: civil(endExclusive) },
			windowSizeDays: 1,
			pageSize: 90,
		});
		return (r.rollupDataPoints || []) as any[];
	}

	/** dataPoints:rollUp over a physical range [startIso, endIso) in windows of windowSeconds. */
	async rollUp(dataType: string, startIso: string, endIso: string, windowSeconds: number) {
		const out: any[] = [];
		let pageToken: string | undefined;
		do {
			const r = await this.post(`users/me/dataTypes/${dataType}/dataPoints:rollUp`, {
				range: { startTime: startIso, endTime: endIso },
				windowSize: `${windowSeconds}s`,
				pageSize: 10000,
				pageToken,
			});
			out.push(...(r.rollupDataPoints || []));
			pageToken = r.nextPageToken;
		} while (pageToken && out.length < 20000);
		return out;
	}
}

function parseJson(text: string): any {
	try {
		return text ? JSON.parse(text) : {};
	} catch {
		return { raw: text.slice(0, 500) };
	}
}

function civil(date: string) {
	const [year, month, day] = date.split("-").map(Number);
	return { date: { year, month, day } };
}
