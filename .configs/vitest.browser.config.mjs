/**
 *
 *	@Project: @cldmv/sqlite-wasm
 *	@Filename: .configs/vitest.browser.config.mjs
 *	@Date: 2026-11-25T02:10:00-08:00 (1795601400)
 *	@Author: Nate Corcoran <CLDMV>
 *	@Email: <Shinrai@users.noreply.github.com>
 *	-----
 *	@Last modified by: Nate Corcoran <CLDMV> (Shinrai@users.noreply.github.com)
 *	@Last modified time: 2026-11-25T13:30:08-08:00 (1795642208)
 *	-----
 *	@Copyright: Copyright (c) 2013-2026 Catalyzed Motivation Inc. All rights reserved.
 *
 */

// Browser tests (npm run test:browser): OPFS and the worker client in a headless browser through Playwright, Chromium
// unless TEST_BROWSER names firefox or webkit; `npx playwright install` fetches the browsers. They are named
// *.browser.vitest.mjs so the Node runner (tests/run-vitest.mjs, *.test.vitest.mjs) never picks them up, and they need
// dist/sqlite3.wasm, so build first.
import { defineConfig } from "vitest/config";
import { playwright } from "@vitest/browser-playwright";
import { fileURLToPath } from "node:url";
import path from "node:path";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const browser = process.env.TEST_BROWSER ?? "chromium";

export default defineConfig({
	root,
	// Pre-bundle the drizzle modules the drizzle tests import. Left to discovery, Vite finds them mid-run, reloads the
	// page and the test file fails to import on a cold cache.
	optimizeDeps: {
		include: [
			"drizzle-orm/better-sqlite3/session",
			"drizzle-orm/logger",
			"drizzle-orm/relations",
			"drizzle-orm/sqlite-core",
			"drizzle-orm/sqlite-proxy"
		]
	},
	test: {
		include: ["tests/browser/**/*.browser.vitest.mjs"],
		testTimeout: 30000,
		// WebKit offers OPFS only in a persistent context, and vitest ignores that option when files run in parallel.
		fileParallelism: browser !== "webkit",
		browser: {
			enabled: true,
			headless: true,
			provider: playwright({ persistentContext: browser === "webkit" }),
			instances: [{ browser }]
		}
	}
});
