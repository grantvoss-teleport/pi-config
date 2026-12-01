import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { find, list, normalizeName, projectRoot, remove, renderForPrompt, save, scopeDir } from "./store.ts";

function setup() {
	const base = mkdtempSync(join(tmpdir(), "pi-mem-"));
	const root = join(base, "store");
	const repo = join(base, "repo");
	mkdirSync(join(repo, ".git"), { recursive: true });
	mkdirSync(join(repo, "sub", "dir"), { recursive: true });
	return { root, repo };
}

test("names are slugged and cannot escape", () => {
	assert.equal(normalizeName("Prefers Terraform Plan!"), "prefers-terraform-plan");
	assert.equal(normalizeName("../../etc/passwd"), "etc-passwd");
	assert.throws(() => normalizeName("///"));
});

test("project root is the git root", () => {
	const { repo } = setup();
	assert.equal(projectRoot(join(repo, "sub", "dir")), repo);
});

test("save, list, update, scopes, delete", () => {
	const { root, repo } = setup();
	const sub = join(repo, "sub", "dir");
	const a = save({ name: "Plan first", description: "show plan", body: "Always plan.", type: "feedback", scope: "project" }, sub, root);
	assert.equal(a.created, true);
	assert.ok(a.memory.path.startsWith(scopeDir("project", repo, root)));
	save({ name: "who", description: "backend engineer", body: "The user is a backend engineer.", type: "user", scope: "global" }, repo, root);
	const again = save({ name: "plan-first", description: "show the plan", body: "Always plan!", type: "feedback", scope: "project" }, repo, root);
	assert.equal(again.created, false);

	const all = list(sub, root);
	assert.deepEqual(all.map((m) => `${m.scope}:${m.name}`), ["project:plan-first", "global:who"]);
	assert.equal(find("plan-first", repo, root)?.body, "Always plan!");
	assert.match(readFileSync(again.memory.path, "utf8"), /^---\nname: plan-first\ndescription: show the plan\ntype: feedback\nupdated: \d{4}-\d{2}-\d{2}\n---\n\nAlways plan!\n$/);

	// other project doesn't see project memories, does see global
	const other = mkdtempSync(join(tmpdir(), "pi-mem-other-"));
	assert.deepEqual(list(other, root).map((m) => m.name), ["who"]);

	assert.equal(remove("plan-first", undefined, repo, root)?.scope, "project");
	assert.equal(remove("plan-first", undefined, repo, root), undefined);
});

test("prompt rendering respects budget", () => {
	const { root, repo } = setup();
	save({ name: "small", description: "s", body: "tiny", type: "user", scope: "project" }, repo, root, new Date("2026-11-20"));
	save({ name: "big", description: "b", body: "x".repeat(5000), type: "reference", scope: "project" }, repo, root, new Date("2026-11-01"));
	const text = renderForPrompt(list(repo, root), 1000);
	assert.match(text, /### small/);
	assert.match(text, /- big \[project\/reference, 2026-11-01\]: b \(call memory_recall to read\)/);
	assert.ok(!text.includes("xxxx"));
	assert.equal(renderForPrompt([]), "");
});
