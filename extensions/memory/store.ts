/**
 * File-backed memory store. One markdown file per memory:
 *
 *   ~/.pi/agent/memory/global/<name>.md
 *   ~/.pi/agent/memory/projects/<project-slug>/<name>.md
 *
 * A "project" is the nearest ancestor of cwd containing .git (else cwd itself),
 * so subdirectories of a repo share memories.
 */

import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";

export type Scope = "global" | "project";
export const MEMORY_TYPES = ["user", "feedback", "project", "reference"] as const;
export type MemoryType = (typeof MEMORY_TYPES)[number];

export interface Memory {
	name: string;
	description: string;
	type: MemoryType;
	scope: Scope;
	updated: string;
	body: string;
	path: string;
}

export function memoryRoot(): string {
	return process.env.PI_MEMORY_DIR || join(homedir(), ".pi", "agent", "memory");
}

export function projectRoot(cwd: string): string {
	let dir = resolve(cwd);
	for (;;) {
		if (existsSync(join(dir, ".git"))) return dir;
		const parent = dirname(dir);
		if (parent === dir) return resolve(cwd);
		dir = parent;
	}
}

/** Same style as Pi's session dirs: /Users/x/repo -> -Users-x-repo */
export function projectSlug(root: string): string {
	return root.replace(/[^A-Za-z0-9._-]+/g, "-");
}

export function scopeDir(scope: Scope, cwd: string, root = memoryRoot()): string {
	return scope === "global" ? join(root, "global") : join(root, "projects", projectSlug(projectRoot(cwd)));
}

/** kebab-case slug; rejects anything that could escape the directory. */
export function normalizeName(name: string): string {
	const slug = name
		.trim()
		.toLowerCase()
		.replace(/[^a-z0-9]+/g, "-")
		.replace(/^-+|-+$/g, "")
		.slice(0, 64);
	if (!slug) throw new Error(`Invalid memory name: "${name}"`);
	return slug;
}

const oneLine = (s: string) => s.replace(/\s+/g, " ").trim();

export function serialize(m: Omit<Memory, "path" | "scope">): string {
	return [
		"---",
		`name: ${m.name}`,
		`description: ${oneLine(m.description)}`,
		`type: ${m.type}`,
		`updated: ${m.updated}`,
		"---",
		"",
		m.body.trim(),
		"",
	].join("\n");
}

export function parse(text: string, path: string, scope: Scope): Memory | undefined {
	const match = /^---\n([\s\S]*?)\n---\n?([\s\S]*)$/.exec(text.replace(/\r\n/g, "\n"));
	if (!match) return undefined;
	const meta: Record<string, string> = {};
	for (const line of match[1].split("\n")) {
		const i = line.indexOf(":");
		if (i > 0) meta[line.slice(0, i).trim()] = line.slice(i + 1).trim();
	}
	if (!meta.name) return undefined;
	const type = (MEMORY_TYPES as readonly string[]).includes(meta.type) ? (meta.type as MemoryType) : "reference";
	return {
		name: meta.name,
		description: meta.description ?? "",
		type,
		scope,
		updated: meta.updated ?? "",
		body: match[2].trim(),
		path,
	};
}

export function list(cwd: string, root = memoryRoot()): Memory[] {
	const out: Memory[] = [];
	for (const scope of ["project", "global"] as Scope[]) {
		const dir = scopeDir(scope, cwd, root);
		if (!existsSync(dir)) continue;
		for (const f of readdirSync(dir).sort()) {
			if (!f.endsWith(".md")) continue;
			const p = join(dir, f);
			const m = parse(readFileSync(p, "utf8"), p, scope);
			if (m) out.push(m);
		}
	}
	return out;
}

/** Project memories shadow global ones with the same name. */
export function find(name: string, cwd: string, root = memoryRoot()): Memory | undefined {
	const n = normalizeName(name);
	return list(cwd, root).find((m) => m.name === n);
}

export function save(
	input: { name: string; description: string; body: string; type: MemoryType; scope: Scope },
	cwd: string,
	root = memoryRoot(),
	now = new Date(),
): { memory: Memory; created: boolean } {
	const name = normalizeName(input.name);
	const dir = scopeDir(input.scope, cwd, root);
	mkdirSync(dir, { recursive: true });
	const path = join(dir, `${name}.md`);
	const created = !existsSync(path);
	const memory: Memory = {
		name,
		description: oneLine(input.description),
		type: input.type,
		scope: input.scope,
		updated: now.toISOString().slice(0, 10),
		body: input.body.trim(),
		path,
	};
	const tmp = `${path}.${process.pid}.tmp`;
	writeFileSync(tmp, serialize(memory));
	renameSync(tmp, path);
	if (input.scope === "project") writeProjectMarker(dir, projectRoot(cwd));
	return { memory, created };
}

/** Records which directory a project slug belongs to, for humans browsing the folder. */
function writeProjectMarker(dir: string, root: string) {
	const marker = join(dir, ".project");
	if (!existsSync(marker)) writeFileSync(marker, `${root}\n`);
}

export function remove(name: string, scope: Scope | undefined, cwd: string, root = memoryRoot()): Memory | undefined {
	const n = normalizeName(name);
	const m = list(cwd, root).find((x) => x.name === n && (!scope || x.scope === scope));
	if (!m) return undefined;
	unlinkSync(m.path);
	return m;
}

/**
 * Text for the system prompt: an index of everything, plus full bodies of the
 * most recently updated memories until `budget` characters are used.
 */
export function renderForPrompt(memories: Memory[], budget = 6000): string {
	if (memories.length === 0) return "";
	const byRecent = [...memories].sort((a, b) => b.updated.localeCompare(a.updated));
	const full = new Set<Memory>();
	let used = 0;
	for (const m of byRecent) {
		const size = m.body.length + m.description.length + 80;
		if (used + size > budget) continue;
		full.add(m);
		used += size;
	}
	const lines: string[] = [];
	for (const m of memories) {
		const tag = `${m.name} [${m.scope}/${m.type}${m.updated ? `, ${m.updated}` : ""}]`;
		if (full.has(m)) lines.push(`### ${tag}\n${m.description}\n\n${m.body}`);
		else lines.push(`- ${tag}: ${m.description} (call memory_recall to read)`);
	}
	return lines.join("\n\n");
}
