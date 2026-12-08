// Worker secrets (wrangler secret put); vars and bindings come from worker-configuration.d.ts,
// which declares the global Env and Cloudflare.Env (what `cloudflare:workers` exports) separately.
interface HealthMcpSecrets {
	GOOGLE_CLIENT_ID: string;
	GOOGLE_CLIENT_SECRET: string;
	COOKIE_ENCRYPTION_KEY: string;
}
interface Env extends HealthMcpSecrets {}
declare namespace Cloudflare {
	interface Env extends HealthMcpSecrets {}
}
