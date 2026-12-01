/**
 * Guardrails: Claude Code-style permission prompts for Pi.
 *
 *  - bash / powershell: every command needs approval unless it matches an allow
 *    rule. "Always allow" saves a prefix rule for similar commands, either for
 *    this project or everywhere.
 *  - edit / write: shows the diff and asks before applying. "Accept all edits
 *    this session" auto-accepts edits inside the project. Paths outside the
 *    project and sensitive paths still prompt.
 *  - read: allowed, except sensitive paths (keys, credentials, Pi's own config).
 *  - Any other tool (MCP, extension tools): prompts, with "always allow this tool".
 *  - No UI (print/json mode): anything not explicitly allowed is blocked.
 *
 * Rules live in ~/.pi/agent/guardrails.json. Manage them with /guardrails.
 */

import {
	type ExtensionAPI,
	type ExtensionContext,
	generateDiffString,
	isToolCallEventType,
	renderDiff,
} from "@earendil-works/pi-coding-agent";
import { existsSync, readFileSync } from "node:fs";
import { relative } from "node:path";
import {
	addAllowRule,
	applyEdits,
	CONFIG_PATH,
	decideBash,
	effectiveAllow,
	type GuardrailsConfig,
	isSensitive,
	isWithin,
	loadConfig,
	matchesTool,
	resolvePath,
	suggestRules,
} from "./rules.ts";

const MAX_DIFF_LINES = 150;
const STATUS_KEY = "guardrails";

type Block = { block: true; reason: string; terminate?: boolean };

export default function guardrails(pi: ExtensionAPI) {
	/** Session-only state; reset on every Pi start. */
	let autoAcceptEdits = false;
	const sessionAllowedTools = new Set<string>();

	const config = (): GuardrailsConfig => loadConfig();

	const updateStatus = (ctx: ExtensionContext) => {
		if (!ctx.hasUI) return;
		ctx.ui.setStatus(STATUS_KEY, autoAcceptEdits ? "⏵⏵ accept edits on" : "🛡 ask");
	};

	pi.on("session_start", (_event, ctx) => updateStatus(ctx));

	pi.on("tool_call", async (event, ctx): Promise<Block | undefined> => {
		let cfg: GuardrailsConfig;
		try {
			cfg = config();
		} catch (err) {
			return { block: true, reason: `guardrails: cannot parse ${CONFIG_PATH}: ${(err as Error).message}` };
		}
		const allow = effectiveAllow(cfg, ctx.cwd);

		if (matchesTool(event.toolName, cfg.deny.tools ?? [])) {
			return { block: true, reason: `Tool "${event.toolName}" is denied by guardrails config.` };
		}

		// ---------------- shell ----------------
		if (isToolCallEventType("bash", event) || event.toolName === "powershell") {
			const command = String((event.input as { command?: unknown }).command ?? "");
			return gateCommand(command, ctx, cfg, allow.bash);
		}

		// ---------------- file mutations ----------------
		if (isToolCallEventType("edit", event)) {
			const path = resolvePath(event.input.path, ctx.cwd);
			return gateFileChange("Edit", path, ctx, cfg, () => {
				const before = readIfExists(path);
				if (before === undefined) return { error: "file does not exist" };
				const after = applyEdits(before, event.input.edits ?? []);
				if (after === undefined) return { error: "an oldText block doesn't match exactly once" };
				return { before: before.replace(/\r\n/g, "\n"), after };
			}, () => rawEditPreview(event.input.edits ?? []));
		}
		if (isToolCallEventType("write", event)) {
			const path = resolvePath(event.input.path, ctx.cwd);
			return gateFileChange(existsSync(path) ? "Overwrite" : "Create", path, ctx, cfg, () => ({
				before: (readIfExists(path) ?? "").replace(/\r\n/g, "\n"),
				after: event.input.content.replace(/\r\n/g, "\n"),
			}));
		}

		// ---------------- reads ----------------
		if (isToolCallEventType("read", event)) {
			const path = resolvePath(event.input.path, ctx.cwd);
			const hit = isSensitive(path, cfg.sensitivePaths);
			if (!hit) return undefined;
			return askSimple(ctx, `🔒 Read sensitive file (matches "${hit}"):\n\n  ${display(path, ctx.cwd)}\n\nAllow?`);
		}

		// ---------------- everything else ----------------
		if (matchesTool(event.toolName, cfg.safeTools)) return undefined;
		if (matchesTool(event.toolName, allow.tools) || sessionAllowedTools.has(event.toolName)) return undefined;
		return gateTool(event.toolName, event.input, ctx);
	});

	// -------------------------------------------------------------------------

	async function gateCommand(
		command: string,
		ctx: ExtensionContext,
		cfg: GuardrailsConfig,
		allowRules: string[],
	): Promise<Block | undefined> {
		const decision = decideBash(command, allowRules, cfg.deny.bash ?? []);
		if (decision.kind === "deny") {
			if (ctx.hasUI) ctx.ui.notify(`Blocked by deny rule: ${decision.rule}`, "warning");
			return { block: true, reason: `Command blocked by guardrails deny rule "${decision.rule}".` };
		}
		if (decision.kind === "allow") return undefined;
		if (!ctx.hasUI) {
			return { block: true, reason: "Command not in guardrails allow list and no UI to confirm it." };
		}

		// Commands with risky constructs never get a "similar" rule offered.
		const rules = decision.risks.length ? [] : suggestRules(decision.unmatched);
		const ruleLabel = rules.map((r) => `\`${r}\``).join(", ");

		const YES = "Yes";
		const PROJECT = `Yes, and always allow ${ruleLabel} in this project`;
		const GLOBAL = `Yes, and always allow ${ruleLabel} everywhere`;
		const CUSTOM = "Yes, and always allow a custom rule…";
		const NO = "No";
		const FEEDBACK = "No, and tell Pi what to do instead…";
		const options = rules.length ? [YES, PROJECT, GLOBAL, CUSTOM, NO, FEEDBACK] : [YES, CUSTOM, NO, FEEDBACK];

		const lines = [`$ Run command in ${display(ctx.cwd, ctx.cwd) || "."}`, "", indent(command)];
		if (decision.risks.length) lines.push("", `⚠ Always asks: ${decision.risks.join("; ")}`);
		lines.push("", "Allow?");

		const choice = await ctx.ui.select(lines.join("\n"), options, { signal: ctx.signal });
		switch (choice) {
			case YES:
				return undefined;
			case PROJECT:
			case GLOBAL:
				for (const r of rules) addAllowRule("bash", r, choice === PROJECT ? ctx.cwd : undefined);
				ctx.ui.notify(`Saved allow rule${rules.length > 1 ? "s" : ""}: ${rules.join(", ")}`, "info");
				return undefined;
			case CUSTOM: {
				const rule = await ctx.ui.input(
					"Allow commands starting with (token prefix, e.g. `npm run test`):",
					rules[0] ?? decision.unmatched[0]?.join(" ") ?? "",
				);
				if (!rule?.trim()) return undefined; // still approve this one call
				const where = await ctx.ui.select(`Save \`${rule.trim()}\` for:`, ["This project", "Everywhere"]);
				addAllowRule("bash", rule.trim(), where === "Everywhere" ? undefined : ctx.cwd);
				ctx.ui.notify(`Saved allow rule: ${rule.trim()}`, "info");
				return undefined;
			}
			case FEEDBACK:
				return denyWithFeedback(ctx, "command");
			default:
				return { block: true, reason: "The user denied this command. Wait for their instructions.", terminate: true };
		}
	}

	async function gateFileChange(
		verb: string,
		path: string,
		ctx: ExtensionContext,
		cfg: GuardrailsConfig,
		compute: () => { before: string; after: string } | { error: string },
		fallback?: () => string,
	): Promise<Block | undefined> {
		const insideProject = isWithin(path, ctx.cwd);
		const sensitive = isSensitive(path, cfg.sensitivePaths);
		if (autoAcceptEdits && insideProject && !sensitive) return undefined;
		if (!ctx.hasUI) return { block: true, reason: "File changes need approval and there is no UI to confirm them." };

		let body: string;
		const result = compute();
		if ("error" in result) {
			body = `(No preview: ${result.error}. The edit tool will probably fail.)\n\n${fallback?.() ?? ""}`;
		} else if (result.before === result.after) {
			body = "(no changes)";
		} else {
			const { diff } = generateDiffString(result.before, result.after);
			const limited = truncateLines(diff, MAX_DIFF_LINES);
			body = ctx.mode === "tui" ? renderDiff(limited) : limited;
		}

		const header = [`✎ ${verb} ${display(path, ctx.cwd)}`];
		if (!insideProject) header.push("⚠ Outside the project directory");
		if (sensitive) header.push(`🔒 Sensitive path (matches "${sensitive}")`);

		const YES = "Yes";
		const ALL = "Yes, and accept all edits in this project for this session";
		const NO = "No";
		const FEEDBACK = "No, and tell Pi what to do instead…";
		const options = insideProject && !sensitive ? [YES, ALL, NO, FEEDBACK] : [YES, NO, FEEDBACK];

		const choice = await ctx.ui.select(`${header.join("\n")}\n\n${body}\n\nApply this change?`, options, {
			signal: ctx.signal,
		});
		switch (choice) {
			case YES:
				return undefined;
			case ALL:
				autoAcceptEdits = true;
				updateStatus(ctx);
				ctx.ui.notify("Accepting edits inside the project for this session. /guardrails edits ask to undo.", "info");
				return undefined;
			case FEEDBACK:
				return denyWithFeedback(ctx, "change");
			default:
				return { block: true, reason: "The user rejected this change. Wait for their instructions.", terminate: true };
		}
	}

	async function gateTool(name: string, input: unknown, ctx: ExtensionContext): Promise<Block | undefined> {
		if (!ctx.hasUI) return { block: true, reason: `Tool "${name}" needs approval and there is no UI to confirm it.` };
		const YES = "Yes";
		const SESSION = `Yes, and allow ${name} for this session`;
		const PROJECT = `Yes, and always allow ${name} in this project`;
		const GLOBAL = `Yes, and always allow ${name} everywhere`;
		const NO = "No";
		const FEEDBACK = "No, and tell Pi what to do instead…";
		const args = truncateLines(JSON.stringify(input, null, 2) ?? "", 40);
		const choice = await ctx.ui.select(
			`⚙ Use tool ${name}\n\n${indent(args)}\n\nAllow?`,
			[YES, SESSION, PROJECT, GLOBAL, NO, FEEDBACK],
			{ signal: ctx.signal },
		);
		switch (choice) {
			case YES:
				return undefined;
			case SESSION:
				sessionAllowedTools.add(name);
				return undefined;
			case PROJECT:
			case GLOBAL:
				addAllowRule("tools", name, choice === PROJECT ? ctx.cwd : undefined);
				return undefined;
			case FEEDBACK:
				return denyWithFeedback(ctx, "tool call");
			default:
				return { block: true, reason: "The user denied this tool call. Wait for their instructions.", terminate: true };
		}
	}

	async function askSimple(ctx: ExtensionContext, title: string): Promise<Block | undefined> {
		if (!ctx.hasUI) return { block: true, reason: "Access to a sensitive path needs approval and there is no UI." };
		const choice = await ctx.ui.select(title, ["Yes", "No"], { signal: ctx.signal });
		return choice === "Yes" ? undefined : { block: true, reason: "The user denied access to this path.", terminate: true };
	}

	async function denyWithFeedback(ctx: ExtensionContext, what: string): Promise<Block> {
		const feedback = await ctx.ui.input(`What should Pi do instead of this ${what}?`);
		if (!feedback?.trim()) {
			return { block: true, reason: `The user denied this ${what}. Wait for their instructions.`, terminate: true };
		}
		return { block: true, reason: `The user denied this ${what} and said: ${feedback.trim()}` };
	}

	// -------------------------------------------------------------------------

	pi.registerCommand("guardrails", {
		description: "Guardrails: show rules, or `edits ask|auto`, `allow <cmd prefix>`, `allow-global <cmd prefix>`",
		getArgumentCompletions: (prefix) =>
			["status", "edits ask", "edits auto", "allow ", "allow-global "]
				.filter((v) => v.startsWith(prefix))
				.map((v) => ({ value: v, label: v })),
		handler: async (args, ctx) => {
			const [sub, ...rest] = args.trim().split(/\s+/);
			const value = rest.join(" ");
			if (sub === "edits" && (value === "ask" || value === "auto")) {
				autoAcceptEdits = value === "auto";
				updateStatus(ctx);
				ctx.ui.notify(`Edits: ${autoAcceptEdits ? "auto-accept inside project" : "ask every time"}`, "info");
				return;
			}
			if ((sub === "allow" || sub === "allow-global") && value) {
				addAllowRule("bash", value, sub === "allow" ? ctx.cwd : undefined);
				ctx.ui.notify(`Saved ${sub === "allow" ? "project" : "global"} allow rule: ${value}`, "info");
				return;
			}
			const cfg = config();
			const a = effectiveAllow(cfg, ctx.cwd);
			const list = (xs: string[]) => (xs.length ? xs.map((x) => `  • ${x}`).join("\n") : "  (none)");
			ctx.ui.notify(
				[
					`Guardrails: ${CONFIG_PATH}`,
					`Edits: ${autoAcceptEdits ? "auto-accept inside project (this session)" : "ask"}`,
					`Allowed commands here:\n${list(a.bash)}`,
					`Allowed tools here:\n${list([...a.tools, ...sessionAllowedTools])}`,
					`Denied commands:\n${list(cfg.deny.bash ?? [])}`,
					"Edit the JSON file to remove rules.",
				].join("\n\n"),
				"info",
			);
		},
	});

	// shift+tab is Pi's thinking-level cycle, so use ctrl+shift+e (e for edits).
	pi.registerShortcut("ctrl+shift+e", {
		description: "Guardrails: toggle accept-edits mode",
		handler: (ctx) => {
			autoAcceptEdits = !autoAcceptEdits;
			updateStatus(ctx);
		},
	});
}

// ---------------------------------------------------------------------------

function readIfExists(path: string): string | undefined {
	try {
		return readFileSync(path, "utf8");
	} catch {
		return undefined;
	}
}

function display(path: string, cwd: string): string {
	const rel = relative(cwd, path);
	return rel && !rel.startsWith("..") ? rel : path;
}

function indent(s: string): string {
	return s
		.split("\n")
		.map((l) => `  ${l}`)
		.join("\n");
}

function truncateLines(s: string, max: number): string {
	const lines = s.split("\n");
	if (lines.length <= max) return s;
	return `${lines.slice(0, max).join("\n")}\n… ${lines.length - max} more lines`;
}

function rawEditPreview(edits: { oldText: string; newText: string }[]): string {
	return edits
		.map((e, i) => `--- edit ${i + 1}: replace\n${e.oldText}\n+++ with\n${e.newText}`)
		.map((s) => truncateLines(s, 40))
		.join("\n\n");
}
