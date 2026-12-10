import { cloudflare } from "@cloudflare/vite-plugin";
import { defineConfig } from "vite";

export default defineConfig({
	plugins: [cloudflare()],
	// Same local port as before the move to cf, so the Google client's localhost redirect URI still matches.
	server: { port: 8787 },
});
