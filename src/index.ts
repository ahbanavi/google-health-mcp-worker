// google-health-mcp-worker: remote MCP server giving Claude read-only access to the owner's Google Health data.
// Claude (claude.ai connector) <-OAuth 2.1-> this Worker <-Google OAuth (offline)-> Google Health API.
import { env } from "cloudflare:workers";
import OAuthProvider, { OAuthError } from "@cloudflare/workers-oauth-provider";
import { createMcpHandler } from "agents/mcp/server";
import { GoogleGrantRevoked, refreshGoogle, type Props } from "./google";
import { GoogleHandler } from "./google-handler";
import { redirectAllowed } from "./policy";
import { createServer } from "./tools";

const mcpHandler = createMcpHandler(createServer);

const DAY = 86_400;

export default new OAuthProvider<Env>({
	apiRoute: "/mcp",
	apiHandler: {
		fetch(request: Request, env: Env, ctx: ExecutionContext) {
			return mcpHandler(request, env, ctx);
		},
	},
	authorizeEndpoint: "/authorize",
	tokenEndpoint: "/token",
	clientRegistrationEndpoint: "/register",
	defaultHandler: GoogleHandler as any,
	resourceMetadata: { resource: env.MCP_RESOURCE },

	// The grant lives 90 days and every refresh pushes that out again, so a connector that is
	// used at least once a quarter never needs a new sign-in. The default (30 days, fixed)
	// would force one every month. Claude's registered client must not expire either.
	refreshTokenTTL: 90 * DAY,
	refreshTokenIdleTTL: 90 * DAY,
	clientRegistrationTTL: undefined,

	// Only clients whose every redirect URI is Claude's callback or loopback may register.
	clientRegistrationCallback: async ({ clientMetadata }) => {
		const uris = clientMetadata.redirect_uris;
		if (!Array.isArray(uris) || uris.length === 0 || !uris.every(redirectAllowed)) {
			console.warn("Refused client registration with redirect URIs outside the allowlist");
			return {
				code: "access_denied",
				description: "Only Claude's connector callback and loopback redirect URIs are accepted",
				status: 403,
			};
		}
	},

	// Keep Claude's access token no longer-lived than the Google access token behind it, and
	// refresh the Google token whenever Claude refreshes its own.
	tokenExchangeCallback: async ({ grantType, props }) => {
		const p = props as Props;
		if (grantType === "authorization_code") {
			return { accessTokenTTL: Math.max(60, Math.floor((p.googleExpiresAt - Date.now()) / 1000) - 60) };
		}
		if (grantType !== "refresh_token") return;
		try {
			const t = await refreshGoogle(env, p.googleRefreshToken);
			const newProps: Props = {
				...p,
				googleAccessToken: t.access_token,
				googleRefreshToken: t.refresh_token || p.googleRefreshToken,
				googleExpiresAt: Date.now() + t.expires_in * 1000,
			};
			return { newProps, accessTokenTTL: Math.max(60, t.expires_in - 60) };
		} catch (e: any) {
			if (e instanceof GoogleGrantRevoked) {
				throw new OAuthError("invalid_grant", { description: "Google access was revoked; sign in again" });
			}
			throw new OAuthError("temporarily_unavailable", {
				description: "Google token refresh failed",
				statusCode: 503,
			});
		}
	},
});
