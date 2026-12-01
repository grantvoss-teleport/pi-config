import assert from "node:assert/strict";
import { mkdtempSync, readFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
	addAllowRule,
	applyEdits,
	decideBash,
	DEFAULT_CONFIG,
	effectiveAllow,
	isSensitive,
	loadConfig,
	parseCommand,
	suggestRule,
	suggestRules,
} from "./rules.ts";

test("parse splits compound commands and unquotes", () => {
	const p = parseCommand(`git status && echo "a b" | grep 'x;y'; ls -la`);
	assert.deepEqual(p.segments, [["git", "status"], ["echo", "a b"], ["grep", "x;y"], ["ls", "-la"]]);
	assert.deepEqual(p.risks, []);
});

test("parse flags risky constructs", () => {
	assert.match(parseCommand("echo $(whoami)").risks.join(), /command substitution/);
	assert.match(parseCommand('echo "`id`"').risks.join(), /command substitution/);
	assert.match(parseCommand("diff <(ls a) <(ls b)").risks.join(), /process substitution/);
	assert.match(parseCommand("echo hi > out.txt").risks.join(), /out.txt/);
	assert.match(parseCommand("echo hi >>~/.zshrc").risks.join(), /zshrc/);
	assert.deepEqual(parseCommand("echo '$(not run)'").risks, []);
});

test("harmless redirects are not risks", () => {
	const p = parseCommand("go test ./... 2>&1 | tail -20");
	assert.deepEqual(p.risks, []);
	assert.deepEqual(p.segments, [["go", "test", "./..."], ["tail", "-20"]]);
	assert.deepEqual(parseCommand("ls nope 2>/dev/null").risks, []);
	assert.deepEqual(parseCommand("ls nope 2>/dev/null").segments, [["ls", "nope"]]);
});

test("allow requires every segment to match", () => {
	const allow = ["git status", "ls"];
	assert.equal(decideBash("git status -s", allow, []).kind, "allow");
	assert.equal(decideBash("ls && git status", allow, []).kind, "allow");
	const d = decideBash("ls && rm -rf build", allow, []);
	assert.equal(d.kind, "ask");
	assert.deepEqual(d.kind === "ask" && d.unmatched, [["rm", "-rf", "build"]]);
});

test("token prefix, not string prefix", () => {
	assert.equal(decideBash("git statusfoo", ["git status"], []).kind, "ask");
	assert.equal(decideBash("lsof", ["ls"], []).kind, "ask");
});

test("allowed prefix with risky construct still asks", () => {
	assert.equal(decideBash("ls $(rm -rf ~)", ["ls"], []).kind, "ask");
	assert.equal(decideBash("echo x > ~/.ssh/authorized_keys", ["echo"], []).kind, "ask");
	assert.equal(decideBash("find . -name x -delete", ["find"], []).kind, "ask");
	assert.equal(decideBash("git push --force", ["git push"], []).kind, "ask");
	assert.equal(decideBash("sed -i.bak s/a/b/ f", ["sed"], []).kind, "ask");
	assert.equal(decideBash("(rm -rf x)", ["ls"], []).kind, "ask");
});

test("env assignments are ignored for matching", () => {
	assert.equal(decideBash("WORD=test echo $WORD", ["echo"], []).kind, "allow");
	assert.equal(decideBash("A=1 B='x y' git status", ["git status"], []).kind, "allow");
	assert.equal(decideBash("FOO=bar; ls", ["ls"], []).kind, "allow");
	const d = decideBash("CI=1 npm run test", [], []);
	assert.deepEqual(d.kind === "ask" && suggestRules(d.unmatched), ["npm run test"]);
	// deny still applies behind assignments
	assert.equal(decideBash("X=1 rm -rf /", ["rm"], DEFAULT_CONFIG.deny.bash!).kind, "deny");
	// risky vars and substitutions in values still ask
	assert.equal(decideBash("GIT_PAGER='rm -rf ~' git log", ["git log"], []).kind, "ask");
	assert.equal(decideBash("PATH=/tmp/evil:$PATH ls", ["ls"], []).kind, "ask");
	assert.equal(decideBash("LD_PRELOAD=x.so ls", ["ls"], []).kind, "ask");
	assert.equal(decideBash("X=$(id) ls", ["ls"], []).kind, "ask");
	assert.equal(decideBash("AWS_PROFILE=dev AWS_REGION=eu-west-1 aws s3 ls", ["aws s3 ls"], []).kind, "allow");
	assert.equal(decideBash("AWS_CONFIG_FILE=x aws s3 ls", ["aws s3 ls"], []).kind, "ask");
	// only leading assignments are stripped
	assert.equal(decideBash("echo A=1", ["echo"], []).kind, "allow");
	assert.equal(decideBash("A=1 rm x", ["echo"], []).kind, "ask");
});

test("deny rules win, per segment", () => {
	const deny = DEFAULT_CONFIG.deny.bash!;
	assert.equal(decideBash("ls && rm -rf /", ["ls", "rm"], deny).kind, "deny");
	assert.equal(decideBash("rm -rf ~", ["rm"], deny).kind, "deny");
	assert.notEqual(decideBash("rm -rf /tmp/x", [], deny).kind, "deny");
});

test("suggestions", () => {
	assert.equal(suggestRule(["git", "diff", "--stat"]), "git diff");
	assert.equal(suggestRule(["git", "stash", "list"]), "git stash list");
	assert.equal(suggestRule(["npm", "run", "test", "--", "-u"]), "npm run test");
	assert.equal(suggestRule(["npm", "install"]), "npm install");
	assert.equal(suggestRule(["aws", "s3", "ls", "s3://b"]), "aws s3 ls");
	assert.equal(suggestRule(["gh", "pr", "view", "12"]), "gh pr view");
	assert.equal(suggestRule(["terraform", "plan", "-out=x"]), "terraform plan");
	assert.equal(suggestRule(["kubectl", "get", "pods"]), "kubectl get");
	assert.equal(suggestRule(["ls", "-la", "src"]), "ls");
	assert.equal(suggestRule(["git", "-C", "x", "log"]), "git");
	// never broad
	assert.equal(suggestRule(["rm", "-rf", "build"]), "rm -rf build");
	assert.equal(suggestRule(["bash", "-c", "echo hi"]), "bash -c 'echo hi'");
	assert.equal(suggestRule(["curl", "https://x"]), "curl https://x");
	assert.equal(suggestRule(["git", "reset", "--hard"]), "git reset --hard");
	assert.deepEqual(suggestRules([["ls"], ["ls", "-l"], ["wc", "-l"]]), ["ls", "wc"]);
});

test("suggested exact rules round-trip", () => {
	for (const cmd of [`bash -c "echo 'hi'"`, "rm -rf 'my dir'", "curl 'https://x?a=1&b=2'"]) {
		const seg = parseCommand(cmd).segments[0];
		const rule = suggestRule(seg);
		const d = decideBash(cmd, [rule], []);
		assert.equal(d.kind === "ask" ? d.unmatched.length : 0, 0, `${cmd} -> ${rule}`);
	}
});

test("sensitive paths", () => {
	const p = DEFAULT_CONFIG.sensitivePaths;
	assert.ok(isSensitive(join(homedir(), ".ssh", "id_ed25519"), p));
	assert.ok(isSensitive(join(homedir(), ".pi", "agent", "guardrails.json"), p));
	assert.ok(isSensitive("/repo/.env", p));
	assert.ok(isSensitive("/repo/.env.local", p));
	assert.ok(isSensitive("/repo/certs/server.pem", p));
	assert.ok(isSensitive("/repo/.git/config", p));
	assert.equal(isSensitive("/repo/src/env.ts", p), undefined);
	assert.equal(isSensitive("/repo/.gitignore", p), undefined);
});

test("applyEdits", () => {
	const src = "a\nb\nc\n";
	assert.equal(applyEdits(src, [{ oldText: "b", newText: "B" }]), "a\nB\nc\n");
	assert.equal(applyEdits(src, [{ oldText: "a", newText: "A" }, { oldText: "c", newText: "C" }]), "A\nb\nC\n");
	assert.equal(applyEdits(src, [{ oldText: "z", newText: "" }]), undefined);
	assert.equal(applyEdits("x x", [{ oldText: "x", newText: "y" }]), undefined);
	assert.equal(applyEdits("a\r\nb\r\n", [{ oldText: "a\nb", newText: "c" }]), "c\n");
});

test("config persistence and project scoping", () => {
	const dir = mkdtempSync(join(tmpdir(), "guardrails-"));
	const file = join(dir, "guardrails.json");
	addAllowRule("bash", "git status", undefined, file);
	addAllowRule("bash", "npm run test", "/work/proj", file);
	addAllowRule("bash", "npm run test", "/work/proj", file);
	const raw = JSON.parse(readFileSync(file, "utf8"));
	assert.deepEqual(raw.projects["/work/proj"].allow.bash, ["npm run test"]);
	const cfg = loadConfig(file);
	assert.deepEqual(effectiveAllow(cfg, "/work/proj/sub").bash, ["git status", "npm run test"]);
	assert.deepEqual(effectiveAllow(cfg, "/work/project").bash, ["git status"]);
	assert.ok(cfg.deny.bash!.includes("rm -rf /"));
});
