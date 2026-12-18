import { describe, expect, test } from "bun:test";
import type { AuditReport, SkillAuditRow } from "../extensions/lib/types.ts";
import { createSkillDoctorOverlay, stripAnsi } from "../extensions/lib/ui.ts";

function makeRow(name: string, status: SkillAuditRow["status"], tokens: number, auto = 0): SkillAuditRow {
	return {
		skill: {
			name,
			description: `Description for ${name}`,
			filePath: `/tmp/${name}/SKILL.md`,
			baseDir: `/tmp/${name}`,
			source: "agents:user",
			hide: status === "manual",
		},
		hidden: status === "manual",
		hiddenBy: status === "manual" ? ["manualSkills"] : [],
		inManualSkillsConfig: status === "manual",
		usage: {
			skillName: name,
			autoCount: auto,
			manualCount: 0,
			totalCount: auto,
			sessionCount: auto > 0 ? 1 : 0,
			lastUsedAt: auto > 0 ? Date.now() - 86_400_000 : null,
			lastAutoAt: auto > 0 ? Date.now() - 86_400_000 : null,
			lastManualAt: null,
		},
		everyTurnTokensEst: status === "manual" ? 0 : tokens,
		everyTurnChars: status === "manual" ? 0 : tokens * 4,
		whenInvokedTokensEst: 400,
		daysSinceLastUse: auto > 0 ? 1 : null,
		status,
		recommendedDisable: status === "unused" || status === "manual-only-used",
		reason: `Status is ${status}`,
		frontmatter: {
			ok: true,
			hasFrontmatter: true,
			hasDisableModelInvocation: false,
			hasHideFlag: false,
			descriptionLength: 24,
			fileBytes: 1600,
			userEditable: true,
			strictPluginPackage: false,
			issues: [],
		},
	};
}

function makeReport(): AuditReport {
	const rows = [
		makeRow("alpha-unused", "unused", 120, 0),
		makeRow("beta-active", "active", 60, 5),
		makeRow("gamma-manual", "manual", 0, 0),
	];
	return {
		generatedAt: Date.now(),
		staleDays: 30,
		configPath: "/tmp/config.yml",
		sessionsDir: "/tmp/sessions",
		rows,
		summary: {
			totalSkills: 3,
			listedSkills: 2,
			hiddenSkills: 1,
			unusedSkills: 1,
			manualOnlyUsedSkills: 0,
			staleSkills: 0,
			activeSkills: 1,
			frontmatterIssueSkills: 0,
			totalEveryTurnTokensEst: 180,
			recommendedDisableCount: 1,
			recommendedSavingsTokensEst: 120,
			staleSavingsTokensEst: 0,
			scannedSessionFiles: 10,
		},
	};
}

describe("ui overlay", () => {
	test("renders bounded width lines, filters, searches, and confirms bulk cleanup", async () => {
		let renders = 0;
		let closed = false;
		let bulkCalledWith = null as boolean | null;
		let toggledSkill = null as string | null;
		const report = makeReport();

		const overlay = createSkillDoctorOverlay({
			getReport: () => report,
			onToggleManual: async row => {
				toggledSkill = row.skill.name;
				return `Toggled ${row.skill.name}`;
			},
			onToggleFrontmatter: async () => "fm",
			onApplyRecommended: async includeStale => {
				bulkCalledWith = includeStale;
				return "Applied bulk";
			},
			onRescan: async () => "Rescanned",
			requestRender: () => {
				renders++;
			},
			done: () => {
				closed = true;
			},
			maxRows: 22,
		});

		const lines = overlay.render(96);
		expect(lines.length).toBeGreaterThan(10);
		for (const line of lines) {
			expect(stripAnsi(line).length).toBeLessThanOrEqual(96);
		}
		expect(stripAnsi(lines.join("\n"))).toContain("alpha-unused");

		// Space toggles selected row (alpha-unused)
		overlay.handleInput(" ");
		await Bun.sleep(10);
		expect(toggledSkill).toBe("alpha-unused");

		// Tab cycles filter to Recommended
		overlay.handleInput("\t");
		expect(overlay.getState().filter).toBe("recommended");

		// Search mode filters list
		overlay.handleInput("/");
		overlay.handleInput("a");
		overlay.handleInput("l");
		overlay.handleInput("\r");
		expect(overlay.getState().searchQuery).toBe("al");
		expect(overlay.getState().searching).toBe(false);

		// Bulk cleanup confirm gate (`a` then `y`)
		overlay.handleInput("a");
		expect(overlay.getState().confirmingBulk).toBe(true);
		const confirmLines = stripAnsi(overlay.render(96).join("\n"));
		expect(confirmLines).toContain("Apply recommended");
		overlay.handleInput("y");
		await Bun.sleep(10);
		expect(bulkCalledWith).toBe(false);

		// Quit closes overlay
		overlay.handleInput("q");
		expect(closed).toBe(true);
		expect(renders).toBeGreaterThan(0);
	});
});
