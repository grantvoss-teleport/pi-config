/**
 * Session search: full-text search over past Pi sessions (SQLite FTS5).
 *
 *  - session_search: ranked snippets matching a query, optionally limited to this project.
 *  - session_read: the transcript of one past session (user/assistant text, tool calls, summaries).
 *  - /search-sessions <query>: the same search, for you.
 *
 * Index: ~/.pi/agent/session-search.db (override PI_SESSION_SEARCH_DB). It is a
 * cache rebuilt incrementally from ~/.pi/agent/sessions on each search.
 */

import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { existsSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { Type } from "typebox";
import { defaultDbPath, type Hit, SessionIndex } from "./indexer.ts";

const MAX_TRANSCRIPT_CHARS = 40_000;

const stringEnum = <T extends string>(values: readonly T[], description: string) =>
	Type.Unsafe<T>({ type: "string", enum: [...values], description });

export default function sessionSearch(pi: ExtensionAPI) {
	let index: SessionIndex | undefined;
	const open = () => (index ??= new SessionIndex());

	pi.on("session_shutdown", () => {
		index?.close();
		index = undefined;
	});

	pi.registerTool({
		name: "session_search",
		label: "Session search",
		description:
			"Full-text search over past Pi sessions on this machine: what the user asked, what you replied, and the tool calls made (commands, file paths). Tool output is not indexed. Returns ranked snippets with session id, date and directory; use session_read to open one.",
		promptSnippet: "Search past Pi sessions (earlier conversations, decisions, commands run)",
		promptGuidelines: [
			"Use session_search when the user refers to earlier work (\"last time\", \"what did we decide about…\", \"that command we ran\") or when context from previous sessions would help; then session_read for detail.",
		],
		parameters: Type.Object({
			query: Type.String({ description: "Keywords to search for. All words must match; falls back to any word." }),
			scope: Type.Optional(stringEnum(["project", "all"] as const, 'Default "all". "project" = sessions in this repo/dir.')),
			roles: Type.Optional(
				Type.Array(stringEnum(["user", "assistant", "tool", "summary"] as const, "Entry kind"), {
					description: "Only search these entry kinds, e.g. [\"tool\"] for commands that were run.",
				}),
			),
			limit: Type.Optional(Type.Number({ description: "Max results, default 10, max 100." })),
		}),
		async execute(_id, params, _signal, _onUpdate, ctx) {
			const idx = open();
			idx.sync();
			const hits = idx.search(params.query, {
				limit: params.limit,
				withinDir: params.scope === "project" ? projectRoot(ctx.cwd) : undefined,
				roles: params.roles,
			});
			const current = currentSessionPath(ctx);
			const text = hits.length ? formatHits(hits, current) : `No past sessions match "${params.query}".`;
			return { content: [{ type: "text", text }], details: { count: hits.length } };
		},
	});

	pi.registerTool({
		name: "session_read",
		label: "Session read",
		description:
			"Read the transcript of a past Pi session found with session_search: user and assistant messages, tool calls and summaries, in order (no tool output). Pass the session id (or a unique prefix).",
		promptSnippet: "Read the transcript of a past Pi session by id",
		parameters: Type.Object({
			session: Type.String({ description: "Session id or unique prefix, as shown by session_search." }),
			offset: Type.Optional(Type.Number({ description: "Skip this many entries (for paging long sessions)." })),
		}),
		async execute(_id, params, _signal, _onUpdate, ctx) {
			const idx = open();
			idx.sync();
			const meta = idx.resolveSession(params.session);
			if (!meta) throw new Error(`No session matching "${params.session}". Use session_search first.`);
			const all = idx.transcript(meta.path);
			const start = Math.max(0, Math.floor(params.offset ?? 0));
			const lines = [
				`Session ${meta.sessionId}${meta.name ? ` "${meta.name}"` : ""}`,
				`Started ${meta.started} in ${meta.cwd}${meta.path === currentSessionPath(ctx) ? " (this is the current session)" : ""}`,
				"",
			];
			let used = 0;
			let shown = 0;
			for (const c of all.slice(start)) {
				const entry = `[${c.ts.slice(0, 16).replace("T", " ")}] ${c.role.toUpperCase()}: ${c.body}`;
				if (used + entry.length > MAX_TRANSCRIPT_CHARS && shown > 0) break;
				lines.push(entry, "");
				used += entry.length;
				shown++;
			}
			const rest = all.length - start - shown;
			if (rest > 0) lines.push(`… ${rest} more entries. Call session_read again with offset ${start + shown}.`);
			return { content: [{ type: "text", text: lines.join("\n") }], details: { entries: shown } };
		},
	});

	pi.registerCommand("search-sessions", {
		description: "Search past Pi sessions: /search-sessions <words>  (prefix with 'here' to limit to this project)",
		handler: async (args, ctx) => {
			let q = args.trim();
			let withinDir: string | undefined;
			if (q.startsWith("here ")) {
				withinDir = projectRoot(ctx.cwd);
				q = q.slice(5);
			}
			if (!q) return ctx.ui.notify("Usage: /search-sessions [here] <words>", "info");
			const idx = open();
			const { indexed } = idx.sync();
			const hits = idx.search(q, { limit: 15, withinDir });
			const { sessions } = idx.stats();
			ctx.ui.notify(
				`${hits.length ? formatHits(hits, currentSessionPath(ctx)) : `No matches for "${q}".`}\n\n(${sessions} sessions indexed${indexed ? `, ${indexed} updated` : ""}; ${defaultDbPath()})`,
				"info",
			);
		},
	});
}

function formatHits(hits: Hit[], currentPath: string | undefined): string {
	return hits
		.map((h, i) => {
			const when = (h.ts || h.started).slice(0, 16).replace("T", " ");
			const label = [h.sessionId.slice(0, 13), h.name && h.name !== "New thread" ? `"${h.name}"` : "", h.path === currentPath ? "(current session)" : ""]
				.filter(Boolean)
				.join(" ");
			return `${i + 1}. ${when}  ${h.cwd}\n   session ${label} · ${h.role}\n   ${h.snippet.replace(/\s+/g, " ").trim()}`;
		})
		.join("\n\n");
}

function currentSessionPath(ctx: ExtensionContext): string | undefined {
	try {
		return ctx.sessionManager.getSessionFile() ?? undefined;
	} catch {
		return undefined;
	}
}

function projectRoot(cwd: string): string {
	let dir = resolve(cwd);
	for (;;) {
		if (existsSync(join(dir, ".git"))) return dir;
		const parent = dirname(dir);
		if (parent === dir) return resolve(cwd);
		dir = parent;
	}
}
