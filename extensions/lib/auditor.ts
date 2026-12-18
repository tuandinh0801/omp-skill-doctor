import { matchesManualSkillPattern } from "./config-editor.ts";
import { inspectSkillFrontmatter } from "./frontmatter.ts";
import type {
	AggregatedSkillUsage,
	AuditReport,
	AuditSummary,
	DisableMechanism,
	SkillAuditRow,
	SkillDescriptor,
	SkillHealthStatus,
} from "./types.ts";

const MS_PER_DAY = 86_400_000;

export function estimateTokens(chars: number): number {
	if (chars <= 0) return 0;
	return Math.ceil(chars / 4);
}

/**
 * Mirror OMP's `<skills>` system prompt listing format (`- <name>: <collapsed description>\n`).
 */
export function computeEveryTurnListingChars(skill: Pick<SkillDescriptor, "name" | "description">): number {
	const collapsed = skill.description.replace(/\s+/g, " ").trim();
	return `- ${skill.name}: ${collapsed}\n`.length;
}

export interface AuditSkillsOptions {
	skills: readonly SkillDescriptor[];
	usageMap: ReadonlyMap<string, AggregatedSkillUsage>;
	manualSkillsPatterns: readonly string[];
	staleDays?: number;
	nowMs?: number;
	configPath: string;
	sessionsDir: string;
	scannedSessionFiles: number;
}

function emptyUsage(skillName: string): AggregatedSkillUsage {
	return {
		skillName,
		autoCount: 0,
		manualCount: 0,
		totalCount: 0,
		sessionCount: 0,
		lastUsedAt: null,
		lastAutoAt: null,
		lastManualAt: null,
	};
}

export function auditSkills(options: AuditSkillsOptions): AuditReport {
	const staleDays = Math.max(1, options.staleDays ?? 30);
	const nowMs = options.nowMs ?? Date.now();
	const rows: SkillAuditRow[] = [];

	for (const skill of options.skills) {
		const usage = options.usageMap.get(skill.name) ?? emptyUsage(skill.name);
		const inManualSkillsConfig = matchesManualSkillPattern(skill.name, options.manualSkillsPatterns);
		const frontmatter = inspectSkillFrontmatter(skill);

		const hiddenBy: DisableMechanism[] = [];
		if (inManualSkillsConfig) hiddenBy.push("manualSkills");
		if (frontmatter.hasDisableModelInvocation) hiddenBy.push("frontmatter");
		if (frontmatter.hasHideFlag) hiddenBy.push("hide-frontmatter");
		if (skill.hide === true && hiddenBy.length === 0) hiddenBy.push("session-hidden");

		const hidden = hiddenBy.length > 0 || skill.hide === true;
		const rawListingChars = computeEveryTurnListingChars(skill);
		const everyTurnChars = hidden ? 0 : rawListingChars;
		const everyTurnTokensEst = hidden ? 0 : estimateTokens(rawListingChars);
		const whenInvokedTokensEst = estimateTokens(frontmatter.fileBytes);

		const daysSinceLastUse =
			usage.lastUsedAt !== null ? Math.max(0, Math.floor((nowMs - usage.lastUsedAt) / MS_PER_DAY)) : null;

		let status: SkillHealthStatus;
		let recommendedDisable = false;
		let reason: string;

		if (hidden) {
			status = "manual";
			reason = `Manual-only via ${hiddenBy.join(", ")} (0 est. tok/turn)`;
		} else if (usage.totalCount === 0) {
			status = "unused";
			recommendedDisable = true;
			reason = `Never used across ${options.scannedSessionFiles} scanned sessions — disable auto-invoke (~${everyTurnTokensEst} est. tok/turn)`;
		} else if (usage.autoCount === 0 && usage.manualCount > 0) {
			status = "manual-only-used";
			recommendedDisable = true;
			reason = `Only invoked manually via /skill: (${usage.manualCount}x), never auto-loaded — disable auto-invoke (~${everyTurnTokensEst} est. tok/turn)`;
		} else if (daysSinceLastUse !== null && daysSinceLastUse >= staleDays) {
			status = "stale";
			reason = `Idle for ${daysSinceLastUse}d (${usage.autoCount} auto, ${usage.manualCount} manual) — candidate to disable`;
		} else {
			status = "active";
			reason = `Active (${usage.autoCount} auto, ${usage.manualCount} manual${daysSinceLastUse !== null ? `, ${daysSinceLastUse}d ago` : ""})`;
		}

		rows.push({
			skill,
			hidden,
			hiddenBy,
			inManualSkillsConfig,
			usage,
			everyTurnTokensEst,
			everyTurnChars,
			whenInvokedTokensEst,
			daysSinceLastUse,
			status,
			recommendedDisable,
			reason,
			frontmatter,
		});
	}

	// Default sort: recommended disables first, then highest every-turn token cost, then alphabetical
	rows.sort((a, b) => {
		if (a.recommendedDisable !== b.recommendedDisable) {
			return a.recommendedDisable ? -1 : 1;
		}
		if (a.everyTurnTokensEst !== b.everyTurnTokensEst) {
			return b.everyTurnTokensEst - a.everyTurnTokensEst;
		}
		return a.skill.name.localeCompare(b.skill.name);
	});

	const summary: AuditSummary = {
		totalSkills: rows.length,
		listedSkills: rows.filter(r => !r.hidden).length,
		hiddenSkills: rows.filter(r => r.hidden).length,
		unusedSkills: rows.filter(r => r.status === "unused").length,
		manualOnlyUsedSkills: rows.filter(r => r.status === "manual-only-used").length,
		staleSkills: rows.filter(r => r.status === "stale").length,
		activeSkills: rows.filter(r => r.status === "active").length,
		frontmatterIssueSkills: rows.filter(r => !r.frontmatter.ok).length,
		totalEveryTurnTokensEst: rows.reduce((acc, r) => acc + r.everyTurnTokensEst, 0),
		recommendedDisableCount: rows.filter(r => r.recommendedDisable).length,
		recommendedSavingsTokensEst: rows
			.filter(r => r.recommendedDisable)
			.reduce((acc, r) => acc + r.everyTurnTokensEst, 0),
		staleSavingsTokensEst: rows
			.filter(r => r.status === "stale")
			.reduce((acc, r) => acc + r.everyTurnTokensEst, 0),
		scannedSessionFiles: options.scannedSessionFiles,
	};

	return {
		generatedAt: nowMs,
		staleDays,
		configPath: options.configPath,
		sessionsDir: options.sessionsDir,
		rows,
		summary,
	};
}

export function formatTokenCount(tokens: number): string {
	if (tokens >= 1000) {
		return `~${(tokens / 1000).toFixed(1)}k`;
	}
	return `~${tokens}`;
}

export function formatLastUsed(daysSinceLastUse: number | null): string {
	if (daysSinceLastUse === null) return "never";
	if (daysSinceLastUse === 0) return "today";
	if (daysSinceLastUse === 1) return "1d ago";
	return `${daysSinceLastUse}d ago`;
}

/**
 * Format a concise plain-text report suitable for headless/print mode or `/skill-doctor report`.
 */
export function formatPlainTextReport(report: AuditReport, maxRows = 25): string {
	const s = report.summary;
	const lines: string[] = [
		`Skill Doctor (${s.totalSkills} skills: ${s.listedSkills} listed, ${s.hiddenSkills} manual-only | ${s.scannedSessionFiles} sessions scanned)`,
		`Current prompt overhead: ${formatTokenCount(s.totalEveryTurnTokensEst)} est. tok/turn`,
		`Cleanup candidates: ${s.recommendedDisableCount} recommended (${s.unusedSkills} never used, ${s.manualOnlyUsedSkills} manual-only used) — saves ${formatTokenCount(s.recommendedSavingsTokensEst)} est. tok/turn`,
	];

	if (s.staleSkills > 0) {
		lines.push(
			`Stale (>=${report.staleDays}d idle): ${s.staleSkills} skills (~${s.staleSavingsTokensEst} est. tok/turn)`,
		);
	}
	if (s.frontmatterIssueSkills > 0) {
		lines.push(`Frontmatter issues: ${s.frontmatterIssueSkills} skills`);
	}

	const candidates = report.rows.filter(r => r.recommendedDisable);
	if (candidates.length > 0) {
		lines.push("", "Top recommended skills to mark manual-only (/skill:<name> still works):");
		for (const row of candidates.slice(0, maxRows)) {
			const tag = row.status === "unused" ? "unused" : `manual ${row.usage.manualCount}x`;
			lines.push(
				`  - ${row.skill.name} (${row.skill.source}) | ${tag} | ~${row.everyTurnTokensEst} est. tok/turn`,
			);
		}
		if (candidates.length > maxRows) {
			lines.push(`  ... and ${candidates.length - maxRows} more`);
		}
		lines.push(
			"",
			`Run /skill-doctor to review interactively, or /skill-doctor apply to add them to skills.manualSkills in ${report.configPath}.`,
		);
	} else {
		lines.push("", "All listed skills have active auto-invocation history.");
	}

	return lines.join("\n");
}
