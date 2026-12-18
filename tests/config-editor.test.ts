import { afterEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import {
	matchesManualSkillPattern,
	readManualSkillsFromConfig,
	setSkillsManualInConfig,
	updateManualSkillsInConfig,
} from "../extensions/lib/config-editor.ts";

const tmpDirs: string[] = [];

function makeTmpDir(): string {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "omp-skill-doctor-cfg-"));
	tmpDirs.push(dir);
	return dir;
}

afterEach(() => {
	while (tmpDirs.length > 0) {
		const dir = tmpDirs.pop()!;
		fs.rmSync(dir, { recursive: true, force: true });
	}
});

describe("config-editor", () => {
	test("creates skills.manualSkills while preserving existing config and comments", () => {
		const dir = makeTmpDir();
		const cfg = path.join(dir, "config.yml");
		fs.writeFileSync(
			cfg,
			[
				"# User OMP settings",
				"setupVersion: 3",
				"defaultThinkingLevel: auto",
				"autolearn:",
				"  enabled: true",
				"",
			].join("\n"),
			"utf8",
		);

		const res = setSkillsManualInConfig(cfg, ["adhd", "agents/caveman"], true);
		expect(res.changed).toBe(true);
		expect(res.patterns).toEqual(["adhd", "agents/caveman"]);

		const raw = fs.readFileSync(cfg, "utf8");
		expect(raw).toContain("# User OMP settings");
		expect(raw).toContain("defaultThinkingLevel: auto");
		expect(readManualSkillsFromConfig(cfg)).toEqual(["adhd", "agents/caveman"]);

		// Remove one
		const res2 = setSkillsManualInConfig(cfg, ["adhd"], false);
		expect(res2.changed).toBe(true);
		expect(readManualSkillsFromConfig(cfg)).toEqual(["agents/caveman"]);
	});

	test("updates existing skills block without clobbering sibling keys", () => {
		const dir = makeTmpDir();
		const cfg = path.join(dir, "config.yml");
		fs.writeFileSync(
			cfg,
			[
				"setupVersion: 3",
				"skills:",
				"  enableClaudeUser: true",
				"  manualSkills:",
				"    - legacy-skill",
				"  ignoredSkills:",
				"    - noisy-skill",
				"retry:",
				"  maxRetries: 2",
				"",
			].join("\n"),
			"utf8",
		);

		setSkillsManualInConfig(cfg, ["new-skill"], true);
		const parsed = Bun.YAML.parse(fs.readFileSync(cfg, "utf8")) as any;
		expect(parsed.skills.enableClaudeUser).toBe(true);
		expect(parsed.skills.ignoredSkills).toEqual(["noisy-skill"]);
		expect(parsed.skills.manualSkills).toEqual(["legacy-skill", "new-skill"]);
		expect(parsed.retry.maxRetries).toBe(2);

		// Clearing all manualSkills writes empty array cleanly
		updateManualSkillsInConfig(cfg, []);
		const parsedEmpty = Bun.YAML.parse(fs.readFileSync(cfg, "utf8")) as any;
		expect(parsedEmpty.skills.manualSkills).toEqual([]);
		expect(parsedEmpty.skills.ignoredSkills).toEqual(["noisy-skill"]);
	});

	test("rejects unsafe skill names to prevent YAML/shell injection", () => {
		const dir = makeTmpDir();
		const cfg = path.join(dir, "config.yml");
		expect(() => updateManualSkillsInConfig(cfg, ['bad"name'])).toThrow();
		expect(() => updateManualSkillsInConfig(cfg, ["bad\nname"])).toThrow();
		expect(() => updateManualSkillsInConfig(cfg, ["$(whoami)"])).toThrow();
	});

	test("matches exact names, namespaced basenames, and globs", () => {
		expect(matchesManualSkillPattern("adhd", ["adhd"])).toBe(true);
		expect(matchesManualSkillPattern("agents/caveman", ["agents/caveman"])).toBe(true);
		expect(matchesManualSkillPattern("agents/caveman", ["caveman"])).toBe(true);
		expect(matchesManualSkillPattern("sap-cap-helper", ["sap-*"])).toBe(true);
		expect(matchesManualSkillPattern("humanizer", ["sap-*"])).toBe(false);
	});
});
