// Where an authorization code may be sent. Anyone can register an OAuth client (claude.ai needs
// dynamic registration), so without this a stranger could register a client that redirects to
// their own server and phish the owner into approving it. Only Claude's callbacks and loopback
// (Claude Code and other local clients, which deliver the code to the owner's own machine) pass.
const CLAUDE_CALLBACKS = new Set([
	"https://claude.ai/api/mcp/auth_callback",
	"https://claude.com/api/mcp/auth_callback",
]);

export function redirectAllowed(uri: unknown): boolean {
	if (typeof uri !== "string") return false;
	if (CLAUDE_CALLBACKS.has(uri)) return true;
	try {
		const u = new URL(uri);
		return u.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(u.hostname);
	} catch {
		return false;
	}
}
