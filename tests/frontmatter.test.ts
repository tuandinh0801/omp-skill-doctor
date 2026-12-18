import { afterEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import {
	inspectSkillFrontmatter,
	setSkillFrontmatterDisableModelInvocation,
} from "../extensions/lib/frontmatter.ts";
import type { SkillDescriptor } from "../extensions/lib/types.ts";

const tmpDirs: string[] = [];

function makeTmpDir(): string {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "omp-skill-doctor-fm-"));
	tmpDirs.push(dir);
	return dir;
}

afterEach(() => {
	while (tmpDirs.length > 0) {
		const dir = tmpDirs.pop()!;
		fs.rmSync(dir, { recursive: true, force: true });
	}
});

describe("frontmatter", () => {
	test("detects valid frontmatter and toggles disable-model-invocation on user-owned SKILL.md", () => {
		const dir = makeTmpDir();
		const filePath = path.join(dir, "SKILL.md");
		fs.writeFileSync(
			filePath,
			[
				"---",
				"name: demo-skill",
				"description: Helpful demo skill",
				"---",
				"",
				"# Body stays untouched",
				"",
			].join("\n"),
			"utf8",
		);

		const skill: SkillDescriptor = {
			name: "demo-skill",
			description: "Helpful demo skill",
			filePath,
			baseDir: dir,
			source: "agents:user",
		};

		const diag1 = inspectSkillFrontmatter(skill);
		expect(diag1.ok).toBe(true);
		expect(diag1.hasDisableModelInvocation).toBe(false);
		expect(diag1.userEditable).toBe(true);

		const addRes = setSkillFrontmatterDisableModelInvocation(skill, true);
		expect(addRes.changed).toBe(true);
		expect(fs.readFileSync(filePath, "utf8")).toContain("disable-model-invocation: true");
		expect(fs.readFileSync(filePath, "utf8")).toContain("# Body stays untouched");

		const diag2 = inspectSkillFrontmatter(skill);
		expect(diag2.ok).toBe(true);
		expect(diag2.hasDisableModelInvocation).toBe(true);

		const rmRes = setSkillFrontmatterDisableModelInvocation(skill, false);
		expect(rmRes.changed).toBe(true);
		expect(fs.readFileSync(filePath, "utf8")).not.toContain("disable-model-invocation");
	});

	test("flags malformed YAML frontmatter", () => {
		const dir = makeTmpDir();
		const filePath = path.join(dir, "SKILL.md");
		fs.writeFileSync(
			filePath,
			["---", "name: broken", "description: [unclosed", "---", "Body"].join("\n"),
			"utf8",
		);

		const diag = inspectSkillFrontmatter({
			name: "broken",
			description: "",
			filePath,
			baseDir: dir,
			source: "native:user",
		});
		expect(diag.ok).toBe(false);
		expect(diag.issues[0]).toContain("Malformed YAML frontmatter");
	});

	test("refuses editing plugin-managed / strict Agent Plugins SKILL.md by default (#17568 guard)", () => {
		const dir = makeTmpDir();
		const pluginSkillDir = path.join(dir, ".omp", "plugins", "cache", "plugins", "foo", "skills", "bar");
		fs.mkdirSync(pluginSkillDir, { recursive: true });
		const filePath = path.join(pluginSkillDir, "SKILL.md");
		fs.writeFileSync(filePath, "---\nname: bar\ndescription: Plugin skill\n---\nBody\n", "utf8");

		const skill: SkillDescriptor = {
			name: "bar",
			description: "Plugin skill",
			filePath,
			baseDir: pluginSkillDir,
			source: "claude-plugins:user",
		};

		const diag = inspectSkillFrontmatter(skill);
		expect(diag.userEditable).toBe(false);
		expect(diag.strictPluginPackage).toBe(true);

		const res = setSkillFrontmatterDisableModelInvocation(skill, true);
		expect(res.changed).toBe(false);
		expect(res.skippedReason).toContain("skills.manualSkills");
	});
});
