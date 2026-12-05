/**
 *
 *	@Project: @cldmv/sqlite-wasm
 *	@Filename: tests/node18/run.mjs
 *	@Date: 2026-11-25T01:49:24-08:00 (1795600164)
 *	@Author: Nate Corcoran <CLDMV>
 *	@Email: <Shinrai@users.noreply.github.com>
 *	-----
 *	@Last modified by: Nate Corcoran <CLDMV> (Shinrai@users.noreply.github.com)
 *	@Last modified time: 2026-11-25T13:30:17-08:00 (1795642217)
 *	-----
 *	@Copyright: Copyright (c) 2013-2026 Catalyzed Motivation Inc. All rights reserved.
 *
 */

/**
 * @fileoverview `npm run test:node18`: runs tests/node18/smoke.mjs on Node 18 against the built `dist/` (build first).
 * Under Node 18 itself it runs the script directly; otherwise it fetches Node 18 with `npx node@18`, which needs the
 * npm registry.
 */
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const smoke = fileURLToPath(new URL("./smoke.mjs", import.meta.url));
const major = Number(process.versions.node.split(".")[0]);

const [command, args] =
	major === 18 ? [process.execPath, [smoke]] : [process.platform === "win32" ? "npx.cmd" : "npx", ["--yes", "node@18", smoke]];
const result = spawnSync(command, args, { stdio: "inherit" });
process.exit(result.status ?? 1);
