import { afterEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { auditSkills, formatPlainTextReport } from "../extensions/lib/auditor.ts";
import type { AggregatedSkillUsage, SkillDescriptor } from "../extensions/lib/types.ts";

const tmpDirs: string[] = [];

function makeSkillFile(dir: string, name: string, desc: string, extraYaml = ""): SkillDescriptor {
	const skillDir = path.join(dir, name);
	fs.mkdirSync(skillDir, { recursive: true });
	const filePath = path.join(skillDir, "SKILL.md");
	fs.writeFileSync(
		filePath,
		`---\nname: ${name}\ndescription: ${desc}\n${extraYaml}---\n\nBody of ${name}\n`,
		"utf8",
	);
	return {
		name,
		description: desc,
		filePath,
		baseDir: skillDir,
		source: "agents:user",
		hide: extraYaml.includes("disable-model-invocation: true"),
	};
}

afterEach(() => {
	while (tmpDirs.length > 0) {
		fs.rmSync(tmpDirs.pop()!, { recursive: true, force: true });
	}
});

describe("auditor", () => {
	test("classifies unused, manual-only-used, stale, active, and already-manual skills", () => {
		const dir = fs.mkdtempSync(path.join(os.tmpdir(), "omp-skill-doctor-audit-"));
		tmpDirs.push(dir);
		const now = Date.parse("2026-12-18T00:00:00.000Z");

		const skills = [
			makeSkillFile(dir, "never-used", "A skill with a decently long description that sits in context every turn."),
			makeSkillFile(dir, "manual-only-used", "Only ever invoked via slash command by the user."),
			makeSkillFile(dir, "stale-skill", "Was used 45 days ago."),
			makeSkillFile(dir, "active-skill", "Used yesterday automatically."),
			makeSkillFile(dir, "already-hidden", "Already disabled via frontmatter.", "disable-model-invocation: true\n"),
		];

		const usageMap = new Map<string, AggregatedSkillUsage>([
			[
				"manual-only-used",
				{
					skillName: "manual-only-used",
					autoCount: 0,
					manualCount: 4,
					totalCount: 4,
					sessionCount: 3,
					lastUsedAt: now - 2 * 86_400_000,
					lastAutoAt: null,
					lastManualAt: now - 2 * 86_400_000,
				},
			],
			[
				"stale-skill",
				{
					skillName: "stale-skill",
					autoCount: 2,
					manualCount: 0,
					totalCount: 2,
					sessionCount: 2,
					lastUsedAt: now - 45 * 86_400_000,
					lastAutoAt: now - 45 * 86_400_000,
					lastManualAt: null,
				},
			],
			[
				"active-skill",
				{
					skillName: "active-skill",
					autoCount: 5,
					manualCount: 1,
					totalCount: 6,
					sessionCount: 4,
					lastUsedAt: now - 1 * 86_400_000,
					lastAutoAt: now - 1 * 86_400_000,
					lastManualAt: now - 3 * 86_400_000,
				},
			],
		]);

		const report = auditSkills({
			skills,
			usageMap,
			manualSkillsPatterns: [],
			staleDays: 30,
			nowMs: now,
			configPath: path.join(dir, "config.yml"),
			sessionsDir: path.join(dir, "sessions"),
			scannedSessionFiles: 42,
		});

		const byName = new Map(report.rows.map(r => [r.skill.name, r]));
		expect(byName.get("never-used")?.status).toBe("unused");
		expect(byName.get("never-used")?.recommendedDisable).toBe(true);
		expect(byName.get("manual-only-used")?.status).toBe("manual-only-used");
		expect(byName.get("manual-only-used")?.recommendedDisable).toBe(true);
		expect(byName.get("stale-skill")?.status).toBe("stale");
		expect(byName.get("stale-skill")?.recommendedDisable).toBe(false);
		expect(byName.get("active-skill")?.status).toBe("active");
		expect(byName.get("already-hidden")?.status).toBe("manual");
		expect(byName.get("already-hidden")?.everyTurnTokensEst).toBe(0);

		expect(report.summary.recommendedDisableCount).toBe(2);
		expect(report.summary.hiddenSkills).toBe(1);
		expect(report.summary.listedSkills).toBe(4);

		const text = formatPlainTextReport(report);
		expect(text).toContain("Cleanup candidates: 2 recommended");
		expect(text).toContain("never-used");
	});
});
