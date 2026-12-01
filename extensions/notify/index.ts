/**
 * notify: macOS notification when Pi finishes, or is waiting on you.
 *
 * - "Finished" fires on agent_settled, i.e. after retries, compaction and
 *   queued follow-ups are done, so you only get one per prompt.
 * - "Needs your input" fires when an extension prompt opens (e.g. a guardrails
 *   approval), since Pi is stuck until you answer.
 *
 * Skipped under Zed's ACP adapter (rpc mode without PI_WEBVIEW), which has
 * its own notifications. Set PI_NOTIFY=0 to turn it off.
 *
 * Under pi-webview (PI_WEBVIEW=1) it writes an OSC 777 sequence to stderr
 * instead: the pi-webview bridge turns that into its own notification, using
 * the mode chosen in its /settings (VS Code / Desktop / Off). pi itself never
 * emits OSC 777, so without this pi-webview never notifies.
 */

import { execFile } from "node:child_process";
import { basename } from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

const APPLESCRIPT = `on run argv
  display notification (item 2 of argv) with title (item 1 of argv) sound name "Glass"
end run`;

function notify(title: string, body: string): void {
	if (process.env.PI_WEBVIEW) {
		const clean = (s: string) => s.replace(/[\x00-\x1f;]/g, " ");
		process.stderr.write(`\x1b]777;notify;${clean(title)};${clean(body)}\x07`);
		return;
	}
	if (process.platform !== "darwin") return;
	execFile("osascript", ["-e", APPLESCRIPT, title, body], () => {});
}

export default function (pi: ExtensionAPI) {
	const enabled = (mode: string) => {
		if (process.env.PI_NOTIFY === "0") return false;
		if (mode === "print" || mode === "json") return false;
		if (mode === "rpc" && !process.env.PI_WEBVIEW) return false;
		return true;
	};

	pi.on("agent_settled", async (event, ctx) => {
		if (event.aborted || !enabled(ctx.mode)) return;
		notify(`Pi · ${basename(ctx.cwd)}`, "Finished");
	});

	pi.on("ui_prompt_start", async (event, ctx) => {
		if (!enabled(ctx.mode)) return;
		notify(`Pi · ${basename(ctx.cwd)}`, event.title ? `Needs your input: ${event.title}` : "Needs your input");
	});
}
