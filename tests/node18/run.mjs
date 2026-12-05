/**
 *
 *	@Project: @cldmv/sqlite-wasm
 *	@Filename: tests/node18/run.mjs
 *	@Date: 2026-12-04T23:12:19-08:00 (1796454739)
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
 * Under Node 18 itself it runs the script directly; otherwise it fetches Node 18.0.0 and the latest Node 18 with
 * `npx node@18.0.0` and `npx node@18`, which needs the npm registry.
 */
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const smoke = fileURLToPath(new URL("./smoke.mjs", import.meta.url));
const major = Number(process.versions.node.split(".")[0]);

const npx = process.platform === "win32" ? "npx.cmd" : "npx";
// Node 18's first release and its latest: the floor `engines` promises, and what nodejs-mobile is closest to.
const runs = major === 18 ? [[process.execPath, [smoke]]] : ["18.0.0", "18"].map((version) => [npx, ["--yes", `node@${version}`, smoke]]);
for (const [command, args] of runs) {
	const result = spawnSync(command, args, { stdio: "inherit" });
	if (result.status !== 0) process.exit(result.status ?? 1);
}
