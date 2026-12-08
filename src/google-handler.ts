// Portions adapted from cloudflare/ai demos/remote-mcp-google-oauth,
// MIT License, Copyright (c) 2025 Cloudflare, Inc. See LICENSE.
//
// OAuth front door: Claude -> /authorize -> (approval page) -> Google -> /callback -> Claude.
// Adapted from cloudflare/ai demos/remote-mcp-google-oauth, plus: Google offline access
// (refresh token kept in the grant props) and an owner pin on the Google account id.
import type { AuthRequest, OAuthHelpers } from "@cloudflare/workers-oauth-provider";
import { Hono } from "hono";
import { exchangeCode, googleAuthorizeUrl, type Props } from "./google";
import { redirectAllowed } from "./policy";
import {
	addApprovedClient,
	bindStateToSession,
	createOAuthState,
	generateCSRFProtection,
	isClientApproved,
	OAuthError,
	renderApprovalDialog,
	validateCSRFToken,
	validateOAuthState,
} from "./workers-oauth-utils";

// The first Google account that completes sign-in owns this server; any other is refused.
// The Google client is in Personal mode too, so Google itself only lets its creator in.
// To re-pin: delete this key from the OAUTH_KV namespace.
const OWNER_KEY = "owner:google-sub";

const app = new Hono<{ Bindings: Env & { OAUTH_PROVIDER: OAuthHelpers } }>();

app.get("/", (c) => c.text("google-health-mcp-worker: remote MCP server. Connect at /mcp.\n"));

app.get("/authorize", async (c) => {
	let oauthReqInfo: AuthRequest;
	try {
		// Throws on an unknown client or a redirect_uri the client did not register.
		oauthReqInfo = await c.env.OAUTH_PROVIDER.parseAuthRequest(c.req.raw);
	} catch (e: any) {
		return c.text(`Invalid authorization request: ${e?.message || e}`, 400);
	}
	const { clientId } = oauthReqInfo;
	if (!clientId) {
		return c.text("Invalid request", 400);
	}
	if (!redirectAllowed(oauthReqInfo.redirectUri)) {
		return c.text("redirect_uri not allowed", 400);
	}

	if (await isClientApproved(c.req.raw, clientId, c.env.COOKIE_ENCRYPTION_KEY)) {
		const { stateToken } = await createOAuthState(oauthReqInfo, c.env.OAUTH_KV);
		const { setCookie: sessionBindingCookie } = await bindStateToSession(stateToken);
		return redirectToGoogle(c.req.raw, c.env, stateToken, { "Set-Cookie": sessionBindingCookie });
	}

	const { token: csrfToken, setCookie } = generateCSRFProtection();
	return renderApprovalDialog(c.req.raw, {
		client: await c.env.OAUTH_PROVIDER.lookupClient(clientId),
		csrfToken,
		server: {
			name: "Google Health MCP",
			description:
				"Read-only access to your Google Health (Fitbit, Pixel Watch) data. You will sign in with Google next; only the owner's Google account is accepted.",
		},
		setCookie,
		state: { oauthReqInfo },
	});
});

app.post("/authorize", async (c) => {
	try {
		const formData = await c.req.raw.formData();
		validateCSRFToken(formData, c.req.raw);

		const encodedState = formData.get("state");
		if (!encodedState || typeof encodedState !== "string") {
			return c.text("Missing state in form data", 400);
		}
		let state: { oauthReqInfo?: AuthRequest };
		try {
			state = JSON.parse(atob(encodedState));
		} catch {
			return c.text("Invalid state data", 400);
		}
		if (!state.oauthReqInfo || !state.oauthReqInfo.clientId) {
			return c.text("Invalid request", 400);
		}
		if (!redirectAllowed(state.oauthReqInfo.redirectUri)) {
			return c.text("redirect_uri not allowed", 400);
		}

		const approvedClientCookie = await addApprovedClient(
			c.req.raw,
			state.oauthReqInfo.clientId,
			c.env.COOKIE_ENCRYPTION_KEY,
		);
		const { stateToken } = await createOAuthState(state.oauthReqInfo, c.env.OAUTH_KV);
		const { setCookie: sessionBindingCookie } = await bindStateToSession(stateToken);

		const headers = new Headers();
		headers.append("Set-Cookie", approvedClientCookie);
		headers.append("Set-Cookie", sessionBindingCookie);
		return redirectToGoogle(c.req.raw, c.env, stateToken, Object.fromEntries(headers));
	} catch (error: any) {
		console.error("POST /authorize error:", error?.message);
		if (error instanceof OAuthError) return error.toResponse();
		return c.text("Internal server error", 500);
	}
});

function redirectToGoogle(request: Request, env: Env, stateToken: string, headers: Record<string, string> = {}) {
	return new Response(null, {
		status: 302,
		headers: {
			...headers,
			location: googleAuthorizeUrl(env.GOOGLE_CLIENT_ID, new URL("/callback", request.url).href, stateToken),
		},
	});
}

app.get("/callback", async (c) => {
	let oauthReqInfo: AuthRequest;
	let clearSessionCookie: string;
	try {
		const result = await validateOAuthState(c.req.raw, c.env.OAUTH_KV);
		oauthReqInfo = result.oauthReqInfo;
		clearSessionCookie = result.clearCookie;
	} catch (error: any) {
		if (error instanceof OAuthError) return error.toResponse();
		return c.text("Internal server error", 500);
	}
	if (!oauthReqInfo.clientId || !redirectAllowed(oauthReqInfo.redirectUri)) {
		return c.text("Invalid OAuth request data", 400);
	}

	const googleError = c.req.query("error");
	if (googleError) {
		return c.text(`Google sign-in failed: ${googleError}`, 400);
	}
	const code = c.req.query("code");
	if (!code) {
		return c.text("Missing code", 400);
	}

	let tokens;
	try {
		tokens = await exchangeCode(c.env, code, new URL("/callback", c.req.url).href);
	} catch (e: any) {
		console.error("Google code exchange failed:", e?.message);
		return c.text("Google token exchange failed", 502);
	}
	if (!tokens.refresh_token) {
		return c.text("Google returned no refresh token; revoke the app at myaccount.google.com/permissions and retry", 502);
	}

	const userResp = await fetch("https://openidconnect.googleapis.com/v1/userinfo", {
		headers: { Authorization: `Bearer ${tokens.access_token}` },
	});
	if (!userResp.ok) {
		return c.text("Failed to fetch Google user info", 502);
	}
	const user = (await userResp.json()) as { sub: string; email?: string; name?: string };

	const owner = await c.env.OAUTH_KV.get(OWNER_KEY);
	if (owner && owner !== user.sub) {
		console.warn("Refused sign-in from a non-owner Google account");
		return c.text("This server belongs to another Google account.", 403);
	}
	if (!owner) {
		await c.env.OAUTH_KV.put(OWNER_KEY, user.sub);
	}

	const props: Props = {
		sub: user.sub,
		email: user.email || "",
		name: user.name || "",
		googleAccessToken: tokens.access_token,
		googleRefreshToken: tokens.refresh_token,
		googleExpiresAt: Date.now() + tokens.expires_in * 1000,
	};

	const { redirectTo } = await c.env.OAUTH_PROVIDER.completeAuthorization({
		metadata: { label: user.name || "owner" },
		props,
		request: oauthReqInfo,
		scope: oauthReqInfo.scope,
		userId: user.sub,
	});

	const headers = new Headers({ Location: redirectTo });
	if (clearSessionCookie) headers.set("Set-Cookie", clearSessionCookie);
	return new Response(null, { status: 302, headers });
});

export { app as GoogleHandler };
