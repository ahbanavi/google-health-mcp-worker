// Copy to cloudflare.config.ts (gitignored) and fill in the two placeholders. See README.md.
// Secrets are declared here and set with `cf workers secrets update`: GOOGLE_CLIENT_ID,
// GOOGLE_CLIENT_SECRET, COOKIE_ENCRYPTION_KEY. Never put their values in this file.
import { bindings, defineConfig } from "cf/config";

export default defineConfig({
	worker: {
		name: "google-health-mcp",
		compatibilityDate: "2026-12-01",
		compatibilityFlags: ["nodejs_compat"],
		entrypoint: "src/index.ts",
		workersDev: true,
		previewUrls: false,
		observability: { enabled: true },
		env: {
			// The URL MCP clients connect to. Every token is bound to it.
			MCP_RESOURCE: bindings.text("https://google-health-mcp.<your-subdomain>.workers.dev/mcp"),
			// OAuth clients, grants and tokens (Google tokens encrypted inside), and the owner pin
			OAUTH_KV: bindings.kv({ id: "<your-kv-namespace-id>" }),
			GOOGLE_CLIENT_ID: bindings.secret(),
			GOOGLE_CLIENT_SECRET: bindings.secret(),
			COOKIE_ENCRYPTION_KEY: bindings.secret(),
		},
	},
});
