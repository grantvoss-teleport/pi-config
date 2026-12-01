import assert from "node:assert/strict";
import { appendFileSync, mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { parseSession, SessionIndex, toTerms } from "./indexer.ts";

const line = (o: object) => `${JSON.stringify(o)}\n`;

function session(id: string, cwd: string, msgs: { role: string; text: string; tool?: string }[], name?: string) {
	let s = line({ type: "session", version: 3, id, timestamp: "2026-11-20T10:00:00.000Z", cwd });
	s += line({ type: "message", id: "sys", message: { role: "system", content: "", sections: { preamble: "SYSTEMSECRET" } } });
	if (name) s += line({ type: "session_info", id: "n1", name });
	msgs.forEach((m, i) => {
		const ts = `2026-11-20T10:0${i}:00.000Z`;
		if (m.role === "user") s += line({ type: "message", id: `u${i}`, timestamp: ts, message: { role: "user", content: m.text } });
		if (m.role === "assistant")
			s += line({
				type: "message",
				id: `a${i}`,
				timestamp: ts,
				message: {
					role: "assistant",
					content: [
						{ type: "thinking", thinking: "THINKINGSECRET" },
						{ type: "text", text: m.text },
						...(m.tool ? [{ type: "toolCall", id: "t", name: "bash", arguments: { command: m.tool } }] : []),
					],
				},
			});
		if (m.role === "toolResult")
			s += line({ type: "message", id: `r${i}`, timestamp: ts, message: { role: "toolResult", content: [{ type: "text", text: m.text }] } });
	});
	return s;
}

function setup() {
	const base = mkdtempSync(join(tmpdir(), "pi-ss-"));
	const sessions = join(base, "sessions");
	mkdirSync(join(sessions, "--repo--"), { recursive: true });
	mkdirSync(join(sessions, "--other--"), { recursive: true });
	const a = join(sessions, "--repo--", "a.jsonl");
	const b = join(sessions, "--other--", "b.jsonl");
	writeFileSync(
		a,
		session("aaaa-1111", "/work/repo/sub", [
			{ role: "user", text: "How should we roll out the VPC endpoints?" },
			{ role: "assistant", text: "Use terraform plan first, then apply.", tool: "terraform plan -out=tf.plan" },
			{ role: "toolResult", text: "TOOLOUTPUTSECRET Plan: 3 to add" },
		], "VPC rollout"),
	);
	writeFileSync(b, session("bbbb-2222", "/work/other", [{ role: "user", text: "kubectl get pods is failing on the dev cluster" }]));
	const idx = new SessionIndex(join(base, "idx.db"), sessions);
	return { base, sessions, a, b, idx };
}

test("parseSession picks user/assistant/tool calls, skips system/thinking/tool output", () => {
	const { meta, chunks } = parseSession(
		session("x", "/c", [
			{ role: "user", text: "hello" },
			{ role: "assistant", text: "hi", tool: "ls -la" },
			{ role: "toolResult", text: "TOOLOUT" },
		], "Named") + "{not json",
		"/p",
	);
	assert.equal(meta.sessionId, "x");
	assert.equal(meta.cwd, "/c");
	assert.equal(meta.name, "Named");
	assert.deepEqual(chunks.map((c) => `${c.role}:${c.body}`), ["user:hello", "assistant:hi", "tool:[bash] ls -la"]);
});

test("search, ranking info, privacy of skipped content", () => {
	const { idx } = setup();
	assert.deepEqual(idx.sync(), { indexed: 2, removed: 0, total: 2 });
	const hits = idx.search("VPC endpoints");
	assert.equal(hits.length, 1);
	assert.equal(hits[0].sessionId, "aaaa-1111");
	assert.equal(hits[0].name, "VPC rollout");
	assert.match(hits[0].snippet, /«VPC» «endpoints»/);
	assert.equal(idx.search("terraform", { roles: ["tool"] })[0].snippet, "[bash] «terraform» plan -out=tf.plan");
	for (const secret of ["SYSTEMSECRET", "THINKINGSECRET", "TOOLOUTPUTSECRET"]) assert.equal(idx.search(secret).length, 0);
});

test("stemming, AND then OR fallback, punctuation-safe queries", () => {
	const { idx } = setup();
	idx.sync();
	assert.equal(idx.search("failing pod").length, 1); // porter: pods->pod
	assert.equal(idx.search("terraform kubectl").length, 3); // no single chunk has both -> OR
	assert.doesNotThrow(() => idx.search('tf.plan "unbalanced (quote AND OR NOT *'));
	assert.equal(idx.search("tf.plan")[0].role, "tool");
	assert.deepEqual(idx.search("   ...   "), []);
	assert.deepEqual(toTerms("foo-bar baz."), ['"foo-bar"', '"baz"']);
});

test("project scoping by cwd prefix", () => {
	const { idx } = setup();
	idx.sync();
	assert.equal(idx.search("terraform OR kubectl", { withinDir: "/work/repo" }).every((h) => h.cwd.startsWith("/work/repo")), true);
	assert.equal(idx.search("kubectl", { withinDir: "/work/repo" }).length, 0);
	assert.equal(idx.search("kubectl", { withinDir: "/work/rep" }).length, 0); // not a prefix match on partial names
	assert.equal(idx.search("kubectl", { withinDir: "/work/other" }).length, 1);
});

test("incremental sync: unchanged skipped, appended reindexed, deleted removed", () => {
	const { idx, a, b } = setup();
	idx.sync();
	assert.deepEqual(idx.sync(), { indexed: 0, removed: 0, total: 2 });
	appendFileSync(b, line({ type: "message", id: "u9", timestamp: "2026-11-21T09:00:00.000Z", message: { role: "user", content: "helm upgrade broke ingress" } }));
	utimesSync(b, new Date(), new Date(Date.now() + 5000));
	assert.deepEqual(idx.sync(), { indexed: 1, removed: 0, total: 2 });
	assert.equal(idx.search("ingress").length, 1);
	assert.equal(idx.search("kubectl").length, 1); // no duplicates after reindex
	rmSync(a);
	assert.deepEqual(idx.sync(), { indexed: 0, removed: 1, total: 1 });
	assert.equal(idx.search("terraform").length, 0);
	assert.deepEqual(idx.stats(), { sessions: 1, chunks: 2 });
});

test("resolveSession and transcript", () => {
	const { idx, a } = setup();
	idx.sync();
	assert.equal(idx.resolveSession("aaaa")?.path, a);
	assert.equal(idx.resolveSession("zzzz"), undefined);
	assert.deepEqual(idx.transcript(a).map((c) => c.role), ["user", "assistant", "tool"]);
});
