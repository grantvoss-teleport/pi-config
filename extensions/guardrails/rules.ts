/**
 * Pure logic for the guardrails extension: shell command parsing, rule
 * matching, rule suggestions and config persistence. No Pi imports here so it
 * can be unit tested with plain `node --test`.
 */

import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, resolve, sep } from "node:path";

// ---------------------------------------------------------------------------
// Config
// ---------------------------------------------------------------------------

export interface RuleSet {
	/** Bash command prefixes (token-wise), e.g. "git status", "npm run test". */
	bash?: string[];
	/** Tool names or globs, e.g. "mcp__github__*". */
	tools?: string[];
}

export interface GuardrailsConfig {
	/** Rules that auto-approve, everywhere. */
	allow: RuleSet;
	/** Rules that hard-block, everywhere (checked before allow). */
	deny: RuleSet;
	/** Per-project allow rules, keyed by absolute directory. Apply to that dir and below. */
	projects: Record<string, { allow: RuleSet }>;
	/**
	 * Paths that always require confirmation for read/edit/write, even when
	 * edits are auto-accepted. Supports a leading "~/" and a trailing "/" (dir),
	 * and "*" wildcards within a path segment.
	 */
	sensitivePaths: string[];
	/** Tools that never prompt (read-only or sandboxed). */
	safeTools: string[];
}

export const CONFIG_PATH = process.env.PI_GUARDRAILS_CONFIG || join(homedir(), ".pi", "agent", "guardrails.json");

export const DEFAULT_CONFIG: GuardrailsConfig = {
	allow: { bash: [], tools: [] },
	deny: {
		bash: ["rm -rf /", "rm -rf /*", "rm -rf ~", "rm -rf ~/", "rm -rf $HOME", "mkfs", ":(){ :|:& };:"],
		tools: [],
	},
	projects: {},
	sensitivePaths: [
		"~/.ssh/",
		"~/.aws/",
		"~/.gnupg/",
		"~/.kube/config",
		"~/.tsh/",
		"~/.config/gh/",
		"~/.netrc",
		"~/.pi/agent/",
		".env",
		".env.*",
		"*.pem",
		"*.key",
		".git/",
	],
	safeTools: [
		"read",
		"grep",
		"find",
		"ls",
		// codemode/tool_search are sandboxed; the tools they call still pass through this gate.
		"codemode",
		"tool_search",
		// pi-gui thread/schedule inspection
		"list_threads",
		"read_thread",
		"list_scheduled_tasks",
		// memory extension: reads only. memory_save is deliberately not listed, so writes prompt.
		"memory_recall",
		// session-search extension: read-only search over past session transcripts (no tool output indexed).
		"session_search",
		"session_read",
	],
};

export function loadConfig(path = CONFIG_PATH): GuardrailsConfig {
	let user: Partial<GuardrailsConfig> = {};
	if (existsSync(path)) {
		// Let JSON errors throw: the caller fails closed rather than silently dropping deny rules.
		user = JSON.parse(readFileSync(path, "utf8"));
	}
	return {
		allow: { bash: [...(user.allow?.bash ?? [])], tools: [...(user.allow?.tools ?? [])] },
		deny: {
			bash: unique([...(DEFAULT_CONFIG.deny.bash ?? []), ...(user.deny?.bash ?? [])]),
			tools: unique([...(DEFAULT_CONFIG.deny.tools ?? []), ...(user.deny?.tools ?? [])]),
		},
		projects: user.projects ?? {},
		sensitivePaths: user.sensitivePaths ?? DEFAULT_CONFIG.sensitivePaths,
		safeTools: user.safeTools ?? DEFAULT_CONFIG.safeTools,
	};
}

/** Persist a new allow rule. Re-reads the file first so concurrent sessions don't clobber each other. */
export function addAllowRule(kind: keyof RuleSet, rule: string, project: string | undefined, path = CONFIG_PATH) {
	const raw: any = existsSync(path) ? JSON.parse(readFileSync(path, "utf8")) : {};
	let target: RuleSet;
	if (project) {
		raw.projects ??= {};
		raw.projects[project] ??= { allow: {} };
		raw.projects[project].allow ??= {};
		target = raw.projects[project].allow;
	} else {
		raw.allow ??= {};
		target = raw.allow;
	}
	target[kind] = unique([...(target[kind] ?? []), rule]);
	mkdirSync(dirname(path), { recursive: true });
	const tmp = `${path}.${process.pid}.tmp`;
	writeFileSync(tmp, `${JSON.stringify(raw, null, "\t")}\n`);
	renameSync(tmp, path);
}

/** Allow rules applying to `cwd`: global + every project entry that contains cwd. */
export function effectiveAllow(config: GuardrailsConfig, cwd: string): Required<RuleSet> {
	const bash = [...(config.allow.bash ?? [])];
	const tools = [...(config.allow.tools ?? [])];
	for (const [dir, entry] of Object.entries(config.projects)) {
		if (isWithin(cwd, dir)) {
			bash.push(...(entry.allow?.bash ?? []));
			tools.push(...(entry.allow?.tools ?? []));
		}
	}
	return { bash, tools };
}

// ---------------------------------------------------------------------------
// Shell parsing
// ---------------------------------------------------------------------------

export interface ParsedCommand {
	/** Each simple command, as unquoted tokens. */
	segments: string[][];
	/** Reasons this command must always be confirmed manually, whatever the rules say. */
	risks: string[];
}

/**
 * Conservative shell splitter. Splits on unquoted && || ; | & and newlines,
 * unquotes words, and flags constructs that make prefix rules unsafe
 * (command/process substitution, file redirection, subshells).
 */
export function parseCommand(command: string): ParsedCommand {
	const segments: string[][] = [];
	const risks = new Set<string>();
	let tokens: string[] = [];
	let word = "";
	let inWord = false;
	let quote: "'" | '"' | null = null;

	const endWord = () => {
		if (inWord) tokens.push(word);
		word = "";
		inWord = false;
	};
	const endSegment = () => {
		endWord();
		if (tokens.length) segments.push(tokens);
		tokens = [];
	};

	for (let i = 0; i < command.length; i++) {
		const c = command[i];
		const next = command[i + 1];

		if (quote === "'") {
			if (c === "'") quote = null;
			else word += c;
			continue;
		}
		if (quote === '"') {
			if (c === '"') quote = null;
			else if (c === "\\" && next !== undefined && '"\\$`'.includes(next)) {
				word += next;
				i++;
			} else {
				if (c === "`" || (c === "$" && next === "(")) risks.add("command substitution");
				word += c;
			}
			continue;
		}

		if (c === "\\") {
			if (next === "\n") {
				i++;
				continue;
			}
			if (next !== undefined) {
				word += next;
				inWord = true;
				i++;
			}
			continue;
		}
		if (c === "'" || c === '"') {
			quote = c;
			inWord = true;
			continue;
		}
		if (c === "`" || (c === "$" && next === "(")) {
			risks.add("command substitution");
		}
		if ((c === "<" || c === ">") && next === "(") {
			risks.add("process substitution");
		}
		if (c === "(" || c === ")" || c === "{" || c === "}") {
			if (!inWord && (c === "(" || c === "{")) risks.add("subshell or group");
		}
		if (c === "\n" || c === ";") {
			endSegment();
			continue;
		}
		if (c === "&") {
			if (next === "&") i++;
			else if (command[i - 1] === ">" || next === ">") {
				// part of a redirect like 2>&1 or &>file; handled by the redirect check
				word += c;
				inWord = true;
				continue;
			}
			endSegment();
			continue;
		}
		if (c === "|") {
			if (next === "|") i++;
			endSegment();
			continue;
		}
		if (c === ">") {
			endWord();
			// read the redirect target
			let j = i + 1;
			if (command[j] === ">" || command[j] === "|") j++;
			if (command[j] === "&") {
				// >&2 / 2>&1: fd duplication, harmless
				j++;
				while (j < command.length && /[0-9-]/.test(command[j])) j++;
				i = j - 1;
				// drop a dangling fd number token like the "2" in "2>&1"
				if (tokens.length && /^\d$/.test(tokens[tokens.length - 1])) tokens.pop();
				continue;
			}
			while (command[j] === " " || command[j] === "\t") j++;
			let target = "";
			while (j < command.length && !/[\s;&|<>]/.test(command[j])) target += command[j++];
			if (target !== "/dev/null" && target !== "/dev/stdout" && target !== "/dev/stderr") {
				risks.add(`writes to ${target || "a file"} via redirect`);
			}
			if (tokens.length && /^\d$/.test(tokens[tokens.length - 1])) tokens.pop();
			i = j - 1;
			continue;
		}
		if (c === " " || c === "\t") {
			endWord();
			continue;
		}
		word += c;
		inWord = true;
	}
	if (quote) risks.add("unterminated quote");
	endSegment();
	return { segments, risks: [...risks] };
}

// ---------------------------------------------------------------------------
// Matching
// ---------------------------------------------------------------------------

export function ruleTokens(rule: string): string[] {
	return parseCommand(rule).segments[0] ?? [];
}

/** Token-wise prefix match: rule "git diff" matches "git diff --stat" but not "git difftool". */
export function matchesRule(segment: string[], rule: string): boolean {
	const r = ruleTokens(rule);
	if (r.length === 0 || r.length > segment.length) return false;
	return r.every((t, i) => t === segment[i]);
}

/** Tokens that make a command dangerous to auto-approve even if its prefix is allowed. */
const ALWAYS_ASK_ARGS: Record<string, string[]> = {
	find: ["-exec", "-execdir", "-ok", "-okdir", "-delete", "-fprint", "-fprintf", "-fls"],
	fd: ["-x", "--exec", "-X", "--exec-batch"],
	git: ["--force", "-f", "--force-with-lease", "--hard"],
	sed: ["-i", "--in-place"],
};

export function unsafeArgs(segment: string[]): string | undefined {
	const bad = ALWAYS_ASK_ARGS[segment[0]];
	if (!bad) return undefined;
	const hit = segment.slice(1).find((t) => bad.includes(t) || (segment[0] === "sed" && t.startsWith("-i")));
	return hit ? `\`${segment[0]} ${hit}\`` : undefined;
}

export type BashDecision =
	| { kind: "deny"; rule: string }
	| { kind: "allow" }
	| { kind: "ask"; unmatched: string[][]; risks: string[] };

const ASSIGNMENT = /^([A-Za-z_][A-Za-z0-9_]*)=/;

/**
 * Env vars that can make an otherwise-allowed command load or run arbitrary
 * code (or change which binary runs). Assigning these always asks.
 */
const RISKY_ENV_EXACT = new Set([
	"PATH", "IFS", "ENV", "BASH_ENV", "PS4", "PROMPT_COMMAND", "SHELLOPTS", "BASHOPTS", "ZDOTDIR", "HOME",
	"PAGER", "MANPAGER", "EDITOR", "VISUAL", "LESSOPEN", "LESSCLOSE", "BROWSER", "SHELL",
	"SSH_ASKPASS", "SUDO_ASKPASS", "NODE_OPTIONS", "NODE_PATH", "PERL5OPT", "PERL5LIB", "PERLLIB",
	"RUBYOPT", "RUBYLIB", "PYTHONPATH", "PYTHONSTARTUP", "PYTHONHOME", "PYTHONINSPECT", "JAVA_TOOL_OPTIONS",
	"_JAVA_OPTIONS", "GOFLAGS", "RUSTC_WRAPPER", "CARGO_BUILD_RUSTC_WRAPPER", "CC", "CXX", "MAKEFLAGS",
	"KUBECONFIG",
]);
const RISKY_ENV_PREFIXES = ["LD_", "DYLD_", "GIT_", "NPM_CONFIG_", "YARN_", "PNPM_", "AWS_", "TF_"];
/** Exceptions to the prefixes above: common, harmless selectors. */
const SAFE_ENV = new Set(["AWS_PROFILE", "AWS_REGION", "AWS_DEFAULT_REGION"]);

export function isRiskyEnv(name: string): boolean {
	const upper = name.toUpperCase();
	if (SAFE_ENV.has(upper)) return false;
	return RISKY_ENV_EXACT.has(upper) || RISKY_ENV_PREFIXES.some((p) => upper.startsWith(p));
}

/** Split leading `NAME=value` assignments off a simple command. */
export function splitAssignments(segment: string[]): { env: string[]; argv: string[] } {
	let i = 0;
	while (i < segment.length && ASSIGNMENT.test(segment[i])) i++;
	return { env: segment.slice(0, i).map((t) => ASSIGNMENT.exec(t)![1]), argv: segment.slice(i) };
}

export function decideBash(command: string, allow: string[], deny: string[]): BashDecision {
	const parsed = parseCommand(command);
	const risks = [...parsed.risks];
	// Match rules against the command itself, ignoring leading env assignments.
	// Segments that are only assignments (e.g. `FOO=bar;`) are dropped.
	const segments: string[][] = [];
	for (const seg of parsed.segments) {
		const { env, argv } = splitAssignments(seg);
		for (const name of env) if (isRiskyEnv(name)) risks.push(`sets ${name}`);
		if (argv.length) segments.push(argv);
	}
	for (const seg of segments) {
		const d = deny.find((rule) => matchesRule(seg, rule));
		if (d) return { kind: "deny", rule: d };
	}
	for (const seg of segments) {
		const u = unsafeArgs(seg);
		if (u) risks.push(`uses ${u}`);
	}
	if (parsed.segments.length === 0) return { kind: "ask", unmatched: [], risks: ["empty command"] };
	const unmatched = segments.filter((seg) => !allow.some((rule) => matchesRule(seg, rule)));
	if (unmatched.length === 0 && risks.length === 0) return { kind: "allow" };
	return { kind: "ask", unmatched, risks: unique(risks) };
}

// ---------------------------------------------------------------------------
// Suggestions ("allow similar")
// ---------------------------------------------------------------------------

/** Commands whose prefix alone says nothing about what runs: only suggest the exact command. */
const EXACT_ONLY = new Set([
	"sh", "bash", "zsh", "fish", "eval", "exec", "source", ".", "sudo", "su", "doas", "env", "xargs",
	"nohup", "time", "timeout", "nice", "watch", "command", "builtin",
	"python", "python3", "node", "ruby", "perl", "deno", "bun", "npx", "bunx", "uvx", "pnpx",
	"rm", "rmdir", "dd", "mkfs", "chmod", "chown", "kill", "pkill", "killall", "shutdown", "reboot",
	"curl", "wget", "ssh", "scp", "rsync", "osascript", "open", "defaults", "launchctl", "security",
]);

/** Tools with subcommands: suggest "<tool> <subcommand>". */
const SUBCOMMAND_TOOLS = new Set([
	"git", "go", "cargo", "make", "just", "brew", "terraform", "tofu", "tsh", "tctl", "tbot", "teleport",
	"kubectl", "helm", "docker", "podman", "npm", "pnpm", "yarn", "uv", "pip", "pip3", "poetry", "gcloud",
	"az", "mise", "asdf", "nix", "systemctl", "pi",
]);

/** Tools with two levels of subcommands: suggest "<tool> <a> <b>". */
const TWO_LEVEL: Record<string, Set<string> | "*"> = {
	aws: "*",
	gh: "*",
	npm: new Set(["run", "exec"]),
	pnpm: new Set(["run", "exec"]),
	yarn: new Set(["run"]),
	docker: new Set(["compose", "container", "image", "volume", "network"]),
	kubectl: new Set(["config", "rollout"]),
	go: new Set(["mod", "tool"]),
	git: new Set(["stash", "remote", "worktree", "submodule"]),
	terraform: new Set(["state", "workspace"]),
	gcloud: "*",
};

const isSubcommandWord = (t: string | undefined) => !!t && /^[a-z][a-z0-9:._-]*$/i.test(t) && !t.includes("/");

/** The "similar commands" rule suggested for one simple command. */
export function suggestRule(segment: string[]): string {
	const [cmd, a, b] = segment;
	if (EXACT_ONLY.has(cmd) || unsafeArgs(segment)) return formatRule(segment);
	const out = [cmd];
	if (SUBCOMMAND_TOOLS.has(cmd) || TWO_LEVEL[cmd]) {
		if (isSubcommandWord(a)) {
			out.push(a);
			const two = TWO_LEVEL[cmd];
			if (two && (two === "*" || two.has(a)) && isSubcommandWord(b)) out.push(b);
		}
	}
	return formatRule(out);
}

export function suggestRules(segments: string[][]): string[] {
	return unique(segments.map(suggestRule));
}

/** Re-quote tokens so the rule round-trips through parseCommand. */
export function formatRule(tokens: string[]): string {
	return tokens.map((t) => (/^[\w@%+=:,./~-]+$/.test(t) ? t : `'${t.replace(/'/g, `'\\''`)}'`)).join(" ");
}

// ---------------------------------------------------------------------------
// Tools and paths
// ---------------------------------------------------------------------------

export function globMatch(pattern: string, value: string): boolean {
	const re = new RegExp(`^${pattern.split("*").map(escapeRe).join(".*")}$`);
	return re.test(value);
}

export function matchesTool(name: string, patterns: string[]): boolean {
	return patterns.some((p) => globMatch(p, name));
}

export function expandHome(p: string): string {
	if (p === "~") return homedir();
	if (p.startsWith("~/")) return join(homedir(), p.slice(2));
	return p;
}

export function resolvePath(p: string, cwd: string): string {
	const e = expandHome(p.replace(/^@/, ""));
	return isAbsolute(e) ? resolve(e) : resolve(cwd, e);
}

export function isWithin(child: string, parent: string): boolean {
	const c = resolve(child);
	const p = resolve(parent);
	return c === p || c.startsWith(p.endsWith(sep) ? p : p + sep);
}

/**
 * Sensitive path match. Patterns starting with "~/" or "/" are anchored; a
 * trailing "/" means "anything under this directory". Bare patterns
 * (".env", "*.pem", ".git/") match any path segment(s).
 */
export function isSensitive(absPath: string, patterns: string[]): string | undefined {
	const parts = absPath.split(sep);
	for (const raw of patterns) {
		const dir = raw.endsWith("/");
		const pat = dir ? raw.slice(0, -1) : raw;
		if (pat.startsWith("~/") || pat.startsWith("/")) {
			const base = expandHome(pat);
			if (dir ? isWithin(absPath, base) : globMatch(base, absPath)) return raw;
			continue;
		}
		const name = parts[parts.length - 1];
		if (dir) {
			if (parts.slice(0, -1).some((s) => globMatch(pat, s))) return raw;
		} else if (globMatch(pat, name)) return raw;
	}
	return undefined;
}

// ---------------------------------------------------------------------------
// Edits
// ---------------------------------------------------------------------------

export interface Edit {
	oldText: string;
	newText: string;
}

/** Apply edit replacements like Pi's edit tool (exact, unique matches). Returns undefined if any edit won't apply cleanly. */
export function applyEdits(content: string, edits: Edit[]): string | undefined {
	const text = content.replace(/\r\n/g, "\n");
	const spans: { start: number; end: number; newText: string }[] = [];
	for (const e of edits) {
		const old = e.oldText.replace(/\r\n/g, "\n");
		if (!old) return undefined;
		const start = text.indexOf(old);
		if (start < 0 || text.indexOf(old, start + 1) >= 0) return undefined;
		spans.push({ start, end: start + old.length, newText: e.newText.replace(/\r\n/g, "\n") });
	}
	spans.sort((x, y) => x.start - y.start);
	for (let i = 1; i < spans.length; i++) if (spans[i].start < spans[i - 1].end) return undefined;
	let out = text;
	for (const s of [...spans].reverse()) out = out.slice(0, s.start) + s.newText + out.slice(s.end);
	return out;
}

// ---------------------------------------------------------------------------

function unique<T>(xs: T[]): T[] {
	return [...new Set(xs)];
}

function escapeRe(s: string): string {
	return s.replace(/[.+?^${}()|[\]\\]/g, "\\$&");
}
