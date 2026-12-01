/**
 * SQLite FTS5 index over Pi session files (~/.pi/agent/sessions/**.jsonl).
 *
 * Indexed: user text, assistant text, assistant tool calls (as "[tool] command/path"),
 * compaction and branch summaries. Not indexed: tool results, thinking, system prompts.
 * The index is a cache: delete the DB file at any time and it is rebuilt on next search.
 */

import { existsSync, mkdirSync, readdirSync, readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve, sep } from "node:path";
import { DatabaseSync } from "node:sqlite";

const SCHEMA_VERSION = 1;

export function defaultSessionsDir(): string {
	return process.env.PI_CODING_AGENT_SESSION_DIR || join(homedir(), ".pi", "agent", "sessions");
}

export function defaultDbPath(): string {
	return process.env.PI_SESSION_SEARCH_DB || join(homedir(), ".pi", "agent", "session-search.db");
}

export interface Chunk {
	entryId: string;
	ts: string;
	role: "user" | "assistant" | "tool" | "summary";
	body: string;
}

export interface SessionMeta {
	path: string;
	sessionId: string;
	cwd: string;
	started: string;
	name: string;
}

export interface Hit {
	path: string;
	sessionId: string;
	cwd: string;
	started: string;
	name: string;
	entryId: string;
	ts: string;
	role: string;
	snippet: string;
}

// ---------------------------------------------------------------------------
// Parsing
// ---------------------------------------------------------------------------

function textOf(content: unknown): string {
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "";
	return content
		.filter((b) => b && b.type === "text" && typeof b.text === "string")
		.map((b) => b.text)
		.join("\n");
}

function describeToolCall(block: { name?: string; arguments?: Record<string, unknown> }): string {
	const args = block.arguments ?? {};
	const main =
		(typeof args.command === "string" && args.command) ||
		(typeof args.path === "string" && args.path) ||
		(typeof args.query === "string" && args.query) ||
		JSON.stringify(args);
	return `[${block.name ?? "tool"}] ${String(main).slice(0, 2000)}`;
}

/** Extract session metadata and searchable chunks from one JSONL session file's text. */
export function parseSession(text: string, path: string): { meta: SessionMeta; chunks: Chunk[] } {
	const meta: SessionMeta = { path, sessionId: "", cwd: "", started: "", name: "" };
	const chunks: Chunk[] = [];
	for (const line of text.split("\n")) {
		if (!line.trim()) continue;
		let e: any;
		try {
			e = JSON.parse(line);
		} catch {
			continue; // partially written last line, etc.
		}
		const ts = String(e.timestamp ?? "");
		const id = String(e.id ?? "");
		switch (e.type) {
			case "session":
				meta.sessionId = String(e.id ?? "");
				meta.cwd = String(e.cwd ?? "");
				meta.started = ts;
				break;
			case "session_info":
				if (typeof e.name === "string" && e.name.trim()) meta.name = e.name.trim();
				break;
			case "compaction":
			case "branch_summary":
				if (typeof e.summary === "string" && e.summary.trim())
					chunks.push({ entryId: id, ts, role: "summary", body: e.summary });
				break;
			case "message": {
				const m = e.message ?? {};
				if (m.role === "user") {
					const t = textOf(m.content);
					if (t.trim()) chunks.push({ entryId: id, ts, role: "user", body: t });
				} else if (m.role === "assistant" && Array.isArray(m.content)) {
					const t = textOf(m.content);
					if (t.trim()) chunks.push({ entryId: id, ts, role: "assistant", body: t });
					for (const b of m.content) {
						if (b?.type === "toolCall") chunks.push({ entryId: id, ts, role: "tool", body: describeToolCall(b) });
					}
				}
				break;
			}
		}
	}
	return { meta, chunks };
}

function listSessionFiles(dir: string): string[] {
	if (!existsSync(dir)) return [];
	const out: string[] = [];
	for (const d of readdirSync(dir, { withFileTypes: true })) {
		const p = join(dir, d.name);
		if (d.isDirectory()) {
			for (const f of readdirSync(p)) if (f.endsWith(".jsonl")) out.push(join(p, f));
		} else if (d.name.endsWith(".jsonl")) out.push(p);
	}
	return out;
}

// ---------------------------------------------------------------------------
// Index
// ---------------------------------------------------------------------------

export class SessionIndex {
	private db: DatabaseSync;
	private sessionsDir: string;

	constructor(dbPath = defaultDbPath(), sessionsDir = defaultSessionsDir()) {
		this.sessionsDir = sessionsDir;
		mkdirSync(dirname(dbPath), { recursive: true });
		this.db = new DatabaseSync(dbPath);
		this.db.exec("PRAGMA busy_timeout = 5000; PRAGMA journal_mode = WAL;");
		const version = (this.db.prepare("PRAGMA user_version").get() as { user_version: number }).user_version;
		if (version !== SCHEMA_VERSION) {
			this.db.exec(`
				DROP TABLE IF EXISTS files;
				DROP TABLE IF EXISTS chunks;
				CREATE TABLE files (
					path TEXT PRIMARY KEY, mtime REAL NOT NULL, size INTEGER NOT NULL,
					session_id TEXT, cwd TEXT, started TEXT, name TEXT
				);
				CREATE VIRTUAL TABLE chunks USING fts5(
					body, role UNINDEXED, path UNINDEXED, entry_id UNINDEXED, ts UNINDEXED,
					tokenize = 'porter unicode61'
				);
				PRAGMA user_version = ${SCHEMA_VERSION};
			`);
		}
	}

	close() {
		this.db.close();
	}

	/** Bring the index up to date with the session files on disk. Returns counts for display. */
	sync(): { indexed: number; removed: number; total: number } {
		const files = listSessionFiles(this.sessionsDir);
		const known = new Map(
			(this.db.prepare("SELECT path, mtime, size FROM files").all() as { path: string; mtime: number; size: number }[]).map(
				(r) => [r.path, r],
			),
		);
		const delChunks = this.db.prepare("DELETE FROM chunks WHERE path = ?");
		const delFile = this.db.prepare("DELETE FROM files WHERE path = ?");
		const upFile = this.db.prepare(
			"INSERT OR REPLACE INTO files (path, mtime, size, session_id, cwd, started, name) VALUES (?, ?, ?, ?, ?, ?, ?)",
		);
		const insChunk = this.db.prepare("INSERT INTO chunks (body, role, path, entry_id, ts) VALUES (?, ?, ?, ?, ?)");

		let indexed = 0;
		let removed = 0;
		this.db.exec("BEGIN IMMEDIATE");
		try {
			const onDisk = new Set(files);
			for (const path of known.keys()) {
				if (!onDisk.has(path)) {
					delChunks.run(path);
					delFile.run(path);
					removed++;
				}
			}
			for (const path of files) {
				let st;
				try {
					st = statSync(path);
				} catch {
					continue;
				}
				const k = known.get(path);
				if (k && k.mtime === st.mtimeMs && k.size === st.size) continue;
				const { meta, chunks } = parseSession(readFileSync(path, "utf8"), path);
				delChunks.run(path);
				for (const c of chunks) insChunk.run(c.body, c.role, path, c.entryId, c.ts);
				upFile.run(path, st.mtimeMs, st.size, meta.sessionId, meta.cwd, meta.started, meta.name);
				indexed++;
			}
			this.db.exec("COMMIT");
		} catch (err) {
			this.db.exec("ROLLBACK");
			throw err;
		}
		return { indexed, removed, total: files.length };
	}

	/**
	 * Full-text search. Terms are ANDed; if that finds nothing, they are ORed.
	 * `withinDir` limits results to sessions whose cwd is that directory or below it.
	 */
	search(query: string, opts: { limit?: number; withinDir?: string; roles?: string[] } = {}): Hit[] {
		const terms = toTerms(query);
		if (terms.length === 0) return [];
		const limit = Math.max(1, Math.min(opts.limit ?? 10, 100));
		const run = (match: string) => {
			const params: (string | number)[] = [match];
			let where = "chunks MATCH ?";
			if (opts.withinDir) {
				const d = resolve(opts.withinDir);
				where += " AND (f.cwd = ? OR f.cwd LIKE ? ESCAPE '\\')";
				params.push(d, `${likeEscape(d.endsWith(sep) ? d : d + sep)}%`);
			}
			if (opts.roles?.length) {
				where += ` AND c.role IN (${opts.roles.map(() => "?").join(",")})`;
				params.push(...opts.roles);
			}
			params.push(limit);
			return this.db
				.prepare(
					`SELECT c.path AS path, f.session_id AS sessionId, f.cwd AS cwd, f.started AS started, f.name AS name,
					        c.entry_id AS entryId, c.ts AS ts, c.role AS role,
					        snippet(chunks, 0, '«', '»', ' … ', 32) AS snippet
					 FROM chunks c JOIN files f ON f.path = c.path
					 WHERE ${where}
					 ORDER BY bm25(chunks) LIMIT ?`,
				)
				.all(...params) as unknown as Hit[];
		};
		const hits = run(terms.join(" AND "));
		return hits.length || terms.length === 1 ? hits : run(terms.join(" OR "));
	}

	/** Find a session by full or partial id (or file path). */
	resolveSession(idOrPath: string): SessionMeta | undefined {
		const q = idOrPath.trim();
		if (!q) return undefined;
		const rows = this.db
			.prepare(
				"SELECT path, session_id AS sessionId, cwd, started, name FROM files WHERE path = ? OR session_id = ? OR session_id LIKE ? ESCAPE '\\' ORDER BY started DESC",
			)
			.all(q, q, `${likeEscape(q)}%`) as unknown as SessionMeta[];
		return rows[0];
	}

	/** The indexed transcript of one session, in order. */
	transcript(path: string): Chunk[] {
		return this.db
			.prepare("SELECT entry_id AS entryId, ts, role, body FROM chunks WHERE path = ? ORDER BY rowid")
			.all(path) as unknown as Chunk[];
	}

	stats(): { sessions: number; chunks: number } {
		const s = this.db.prepare("SELECT COUNT(*) AS n FROM files").get() as { n: number };
		const c = this.db.prepare("SELECT COUNT(*) AS n FROM chunks").get() as { n: number };
		return { sessions: s.n, chunks: c.n };
	}
}

/** Split free text into FTS5-safe quoted terms (no FTS syntax errors from user punctuation). */
export function toTerms(query: string): string[] {
	return (query.match(/[\p{L}\p{N}_][\p{L}\p{N}_.\-/:@]*/gu) ?? [])
		.map((t) => t.replace(/[.\-/:@]+$/, ""))
		.filter(Boolean)
		.slice(0, 16)
		.map((t) => `"${t.replace(/"/g, '""')}"`);
}

function likeEscape(s: string): string {
	return s.replace(/[\\%_]/g, (c) => `\\${c}`);
}
