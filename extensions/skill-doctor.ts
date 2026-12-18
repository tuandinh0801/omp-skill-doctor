// omp-skill-doctor: Skill usage auditor, context-cost inspector, and safe auto-invoke cleanup for Oh My Pi.
// Entry point registered via package.json -> "omp": { "extensions": ["./extensions/skill-doctor.ts"] }.

import {
	auditSkills,
	formatPlainTextReport,
	formatTokenCount,
} from "./lib/auditor.ts";
import {
	readManualSkillsFromConfig,
	setSkillsManualInConfig,
} from "./lib/config-editor.ts";
import { setSkillFrontmatterDisableModelInvocation } from "./lib/frontmatter.ts";
import { isSafeSkillName, resolveOmpPaths, type OmpPaths } from "./lib/paths.ts";
import {
	buildSkillLookupIndex,
	resolveSkillNameFromReadPath,
	resolveSkillNamesFromSkillPrompt,
	syncSessionsIntoStore,
} from "./lib/session-scanner.ts";
import type {
	AuditReport,
	SkillAuditRow,
	SkillDescriptor,
	SkillDoctorHostContext,
} from "./lib/types.ts";
import { openSkillDoctorOverlay } from "./lib/ui.ts";
import {
	aggregateUsage,
	loadUsageStore,
	recordLiveSkillEvent,
	saveUsageStore,
} from "./lib/usage-store.ts";

const DEFAULT_STALE_DAYS = 30;
const SKILL_SLASH_RE = /(?:^|\s)\/skill:([^\s]+)/g;

export interface SkillDoctorExtensionOptions {
	paths?: Partial<OmpPaths>;
	/** Override skill discovery in tests or non-v19.8 hosts. */
	discoverSkillsFallback?: (cwd: string) => SkillDescriptor[];
}

function discoverSkillsViaCli(cwd: string): SkillDescriptor[] {
	try {
		const proc = Bun.spawnSync(["omp", "skill", "list", "--json"], {
			cwd,
			stdout: "pipe",
			stderr: "ignore",
		});
		if (proc.exitCode !== 0) return [];
		const text = new TextDecoder().decode(proc.stdout);
		const parsed = JSON.parse(text) as { skills?: SkillDescriptor[] };
		return Array.isArray(parsed.skills) ? parsed.skills : [];
	} catch {
		return [];
	}
}

function getLiveSkills(
	ctx: SkillDoctorHostContext,
	fallback: (cwd: string) => SkillDescriptor[],
): SkillDescriptor[] {
	if (Array.isArray(ctx.skills)) {
		return ctx.skills.map(s => ({
			name: s.name,
			description: s.description,
			filePath: s.filePath,
			baseDir: s.baseDir,
			source: s.source,
			hide: s.hide,
		}));
	}
	return fallback(ctx.cwd);
}

function parseApplyFlags(args: string[]): {
	staleDays: number;
	includeStale: boolean;
	frontmatter: boolean;
	dryRun: boolean;
} {
	let staleDays = DEFAULT_STALE_DAYS;
	let includeStale = false;
	let frontmatter = false;
	let dryRun = false;

	for (const arg of args) {
		if (arg === "--include-stale") includeStale = true;
		else if (arg === "--frontmatter") frontmatter = true;
		else if (arg === "--dry-run") dryRun = true;
		else if (arg.startsWith("--stale-days=")) {
			const parsed = Number.parseInt(arg.slice("--stale-days=".length), 10);
			if (Number.isFinite(parsed) && parsed > 0) staleDays = parsed;
		}
	}
	return { staleDays, includeStale, frontmatter, dryRun };
}

function formatHelp(): string {
	return [
		"Skill Doctor — audit skill usage, context cost, and disable auto-invocation safely",
		"",
		"Commands:",
		"  /skill-doctor                         Open interactive Skill Doctor TUI overlay",
		"  /skill-doctor report                  Print summary report without opening TUI",
		"  /skill-doctor rescan                  Force full rescan of ~/.omp/agent/sessions",
		"  /skill-doctor apply [flags]           Mark unused/manual-only skills as manualSkills",
		"      --include-stale                   Also include stale skills (>=30d idle)",
		"      --stale-days=<N>                  Custom idle threshold in days (default: 30)",
		"      --frontmatter                     Edit user-owned SKILL.md (falls back to config for plugins)",
		"      --dry-run                         Preview without writing config or files",
		"  /skill-doctor disable <name>          Mark a skill manual-only (skills.manualSkills + hideSkill)",
		"  /skill-doctor enable <name>           Remove a skill from skills.manualSkills + unhideSkill",
	].join("\n");
}

// Keep ExtensionAPI parameter loosely typed so the extension typechecks seamlessly
// against both OMP v19.3 and v19.8 without requiring local node_modules.
interface MinimalExtensionAPI {
	on: (event: string, handler: (event: any, ctx: any) => any) => void;
	registerCommand: (
		name: string,
		options: {
			description: string;
			getArgumentCompletions?: (prefix: string) => Array<{ value: string; label: string }>;
			handler: (args: string, ctx: any) => Promise<void> | void;
		},
	) => void;
}

export function createSkillDoctorExtension(extOptions: SkillDoctorExtensionOptions = {}) {
	const discoverFallback = extOptions.discoverSkillsFallback ?? discoverSkillsViaCli;

	return function ompSkillDoctor(pi: MinimalExtensionAPI) {
		const paths = resolveOmpPaths(extOptions.paths);
		let store = loadUsageStore(paths.usageStorePath);
		let cachedSkills: SkillDescriptor[] = [];
		const recentEventDedupe = new Map<string, number>();

		const recordEvent = (
			ctx: SkillDoctorHostContext,
			skillName: string,
			kind: "auto" | "manual",
		) => {
			const now = Date.now();
			const dedupeKey = `${kind}:${skillName}`;
			const lastTs = recentEventDedupe.get(dedupeKey);
			if (lastTs && now - lastTs < 1500) return;
			recentEventDedupe.set(dedupeKey, now);

			const sessionFile = ctx.sessionManager?.getSessionFile?.();
			recordLiveSkillEvent(store, {
				sessionKey: sessionFile || "ephemeral",
				skillName,
				kind,
				timestamp: now,
			});
			try {
				saveUsageStore(paths.usageStorePath, store);
			} catch {
				// Non-fatal: usage will still be recovered from JSONL transcripts on next sync
			}
		};

		const buildReport = (
			ctx: SkillDoctorHostContext,
			options: { fullRescan?: boolean; staleDays?: number } = {},
		): { report: AuditReport; scanSummary: string } => {
			cachedSkills = getLiveSkills(ctx, discoverFallback);
			// Reload store in case another OMP process updated it
			store = loadUsageStore(paths.usageStorePath);
			const stats = syncSessionsIntoStore({
				sessionsDir: paths.sessionsDir,
				store,
				knownSkills: cachedSkills,
				fullRescan: options.fullRescan,
			});
			try {
				saveUsageStore(paths.usageStorePath, store);
			} catch {
				// Non-fatal
			}

			const usageMap = aggregateUsage(store);
			const manualPatterns = readManualSkillsFromConfig(paths.configPath);
			const report = auditSkills({
				skills: cachedSkills,
				usageMap,
				manualSkillsPatterns: manualPatterns,
				staleDays: options.staleDays ?? DEFAULT_STALE_DAYS,
				configPath: paths.configPath,
				sessionsDir: paths.sessionsDir,
				scannedSessionFiles: stats.filesTotal,
			});
			const scanSummary =
				`Scanned ${stats.filesScanned}/${stats.filesTotal} sessions ` +
				`(${stats.eventsExtracted} events, ${stats.durationMs}ms)`;
			return { report, scanSummary };
		};

		const applyManualToggle = async (
			ctx: SkillDoctorHostContext,
			skillName: string,
			disable: boolean,
		): Promise<string> => {
			if (!isSafeSkillName(skillName)) {
				return `Refused unsafe skill name: ${JSON.stringify(skillName)}`;
			}
			const result = setSkillsManualInConfig(paths.configPath, [skillName], disable);
			if (disable) {
				await ctx.hideSkill?.(skillName);
				return result.changed
					? `Marked "${skillName}" manual-only in config.yml (and hidden in this session).`
					: `"${skillName}" is already in skills.manualSkills.`;
			}
			await ctx.unhideSkill?.(skillName);
			return result.changed
				? `Re-enabled auto-invoke for "${skillName}" in config.yml.`
				: `"${skillName}" was not listed in skills.manualSkills (check SKILL.md frontmatter or globs).`;
		};

		const applyBulkCleanup = async (
			ctx: SkillDoctorHostContext,
			report: AuditReport,
			options: { includeStale: boolean; frontmatter: boolean; dryRun: boolean },
		): Promise<string> => {
			const targets = report.rows.filter(
				r =>
					!r.hidden &&
					(r.recommendedDisable || (options.includeStale && r.status === "stale")),
			);
			if (targets.length === 0) {
				return "No unused skills to disable — your skill catalog is already clean.";
			}

			const estSavings = targets.reduce((acc, r) => acc + r.everyTurnTokensEst, 0);
			if (options.dryRun) {
				const preview = targets
					.slice(0, 15)
					.map(r => `  - ${r.skill.name} (~${r.everyTurnTokensEst} est. tok/turn)`)
					.join("\n");
				const more = targets.length > 15 ? `\n  ... and ${targets.length - 15} more` : "";
				return (
					`[Dry run] Would mark ${targets.length} skills manual-only ` +
					`(saves ${formatTokenCount(estSavings)} est. tok/turn):\n${preview}${more}`
				);
			}

			const configTargets: string[] = [];
			let frontmatterUpdated = 0;

			for (const row of targets) {
				if (!isSafeSkillName(row.skill.name)) continue;
				if (options.frontmatter && row.frontmatter.userEditable && !row.frontmatter.strictPluginPackage) {
					const fmRes = setSkillFrontmatterDisableModelInvocation(row.skill, true);
					if (fmRes.changed) {
						frontmatterUpdated += 1;
						await ctx.hideSkill?.(row.skill.name);
						continue;
					}
				}
				configTargets.push(row.skill.name);
			}

			let configUpdated = 0;
			if (configTargets.length > 0) {
				const res = setSkillsManualInConfig(paths.configPath, configTargets, true);
				if (res.changed) configUpdated = configTargets.length;
				for (const name of configTargets) {
					await ctx.hideSkill?.(name);
				}
			}

			const totalApplied = frontmatterUpdated + configUpdated;
			const parts: string[] = [];
			if (configUpdated > 0) parts.push(`${configUpdated} via skills.manualSkills`);
			if (frontmatterUpdated > 0) parts.push(`${frontmatterUpdated} via SKILL.md frontmatter`);
			return (
				`Disabled auto-invoke for ${totalApplied} skills (${parts.join(", ")}) — ` +
				`saves ${formatTokenCount(estSavings)} est. tok/turn. /skill:<name> still works.`
			);
		};

		// Live tracking: auto-invocations via `read` tool on `skill://...` or `SKILL.md`
		pi.on("tool_result", (event: any, ctx: SkillDoctorHostContext) => {
			if (!event || event.toolName !== "read" || event.isError) return;
			const rawPath = event.input?.path ?? event.input?.file_path;
			if (typeof rawPath !== "string") return;
			if (!rawPath.startsWith("skill://") && !rawPath.endsWith("SKILL.md")) return;

			if (cachedSkills.length === 0 && Array.isArray(ctx.skills)) {
				cachedSkills = getLiveSkills(ctx, discoverFallback);
			}
			const index = buildSkillLookupIndex(cachedSkills);
			const skillName = resolveSkillNameFromReadPath(rawPath, index);
			if (skillName) {
				recordEvent(ctx, skillName, "auto");
			}
		});

		// Live tracking: manual invocations via `/skill:<name>` (`skill-prompt` custom message)
		pi.on("message_end", (event: any, ctx: SkillDoctorHostContext) => {
			const msg = event?.message;
			if (!msg || msg.customType !== "skill-prompt") return;
			if (cachedSkills.length === 0 && Array.isArray(ctx.skills)) {
				cachedSkills = getLiveSkills(ctx, discoverFallback);
			}
			const index = buildSkillLookupIndex(cachedSkills);
			const names = resolveSkillNamesFromSkillPrompt(msg.details, index);
			for (const name of names) {
				recordEvent(ctx, name, "manual");
			}
		});

		// Fallback live tracking for `/skill:<name>` on user input (deduplicated with message_end)
		pi.on("input", (event: any, ctx: SkillDoctorHostContext) => {
			const text = typeof event?.text === "string" ? event.text : "";
			if (!text.includes("/skill:")) return;
			SKILL_SLASH_RE.lastIndex = 0;
			let match: RegExpExecArray | null;
			while ((match = SKILL_SLASH_RE.exec(text)) !== null) {
				const rawName = match[1]?.trim();
				if (rawName) {
					recordEvent(ctx, rawName, "manual");
				}
			}
		});

		pi.registerCommand("skill-doctor", {
			description: "Audit skill usage, context cost, and disable unused skills from auto-invocation",
			getArgumentCompletions: prefix => {
				const subs = [
					{ value: "report", label: "report — print plain-text audit summary" },
					{ value: "apply", label: "apply — mark unused skills as manualSkills" },
					{ value: "rescan", label: "rescan — full rescan of session transcripts" },
					{ value: "disable ", label: "disable <name> — mark a skill manual-only" },
					{ value: "enable ", label: "enable <name> — re-enable auto-invocation" },
					{ value: "help", label: "help — show command usage" },
				];
				const p = prefix.trim().toLowerCase();
				return p ? subs.filter(s => s.value.startsWith(p)) : subs;
			},
			handler: async (rawArgs: string, ctx: SkillDoctorHostContext) => {
				const tokens = rawArgs
					.trim()
					.split(/\s+/)
					.filter(Boolean);
				const sub = tokens[0]?.toLowerCase() ?? "";

				if (sub === "help" || sub === "--help" || sub === "-h") {
					ctx.ui?.notify?.(formatHelp(), "info");
					return;
				}

				if (sub === "disable" || sub === "enable") {
					const targetName = tokens[1];
					if (!targetName) {
						ctx.ui?.notify?.(`Usage: /skill-doctor ${sub} <skill-name>`, "warning");
						return;
					}
					const msg = await applyManualToggle(ctx, targetName, sub === "disable");
					ctx.ui?.notify?.(msg, "info");
					return;
				}

				if (sub === "rescan") {
					const { report, scanSummary } = buildReport(ctx, { fullRescan: true });
					ctx.ui?.notify?.(`${scanSummary}\n${formatPlainTextReport(report, 10)}`, "info");
					return;
				}

				if (sub === "report") {
					const { report } = buildReport(ctx);
					ctx.ui?.notify?.(formatPlainTextReport(report), "info");
					return;
				}

				if (sub === "apply") {
					const flags = parseApplyFlags(tokens.slice(1));
					const { report } = buildReport(ctx, { staleDays: flags.staleDays });
					const targets = report.rows.filter(
						r =>
							!r.hidden &&
							(r.recommendedDisable || (flags.includeStale && r.status === "stale")),
					);
					if (targets.length === 0) {
						ctx.ui?.notify?.("No unused skills to disable — all listed skills are active.", "info");
						return;
					}
					if (!flags.dryRun && ctx.hasUI && typeof ctx.ui?.confirm === "function") {
						const est = targets.reduce((acc, r) => acc + r.everyTurnTokensEst, 0);
						const ok = await ctx.ui.confirm(
							"Skill Doctor Cleanup",
							`Mark ${targets.length} skills as manual-only (saves ${formatTokenCount(est)} est. tok/turn)?\n/skill:<name> will keep working and changes are reversible in ${paths.configPath}.`,
						);
						if (!ok) {
							ctx.ui?.notify?.("Skill Doctor cleanup cancelled.", "info");
							return;
						}
					}
					const msg = await applyBulkCleanup(ctx, report, flags);
					ctx.ui?.notify?.(msg, "info");
					return;
				}

				// Default: interactive TUI overlay (or plain-text report if headless)
				let current = buildReport(ctx).report;
				if (!ctx.hasUI || !ctx.ui?.custom) {
					ctx.ui?.notify?.(formatPlainTextReport(current), "info");
					return;
				}

				await openSkillDoctorOverlay(ctx, {
					getReport: () => current,
					onToggleManual: async (row: SkillAuditRow) => {
						const disable = !row.inManualSkillsConfig;
						const msg = await applyManualToggle(ctx, row.skill.name, disable);
						current = buildReport(ctx).report;
						return msg;
					},
					onToggleFrontmatter: async (row: SkillAuditRow) => {
						const disable = !row.frontmatter.hasDisableModelInvocation;
						const res = setSkillFrontmatterDisableModelInvocation(row.skill, disable);
						if (!res.changed) {
							return res.skippedReason ?? `No frontmatter change needed for "${row.skill.name}".`;
						}
						if (disable) await ctx.hideSkill?.(row.skill.name);
						else await ctx.unhideSkill?.(row.skill.name);
						current = buildReport(ctx).report;
						return disable
							? `Added disable-model-invocation: true to ${row.skill.name}'s SKILL.md.`
							: `Removed disable-model-invocation from ${row.skill.name}'s SKILL.md.`;
					},
					onApplyRecommended: async (includeStale: boolean) => {
						const msg = await applyBulkCleanup(ctx, current, {
							includeStale,
							frontmatter: false,
							dryRun: false,
						});
						current = buildReport(ctx).report;
						return msg;
					},
					onRescan: async () => {
						const next = buildReport(ctx, { fullRescan: true });
						current = next.report;
						return next.scanSummary;
					},
				});
			},
		});
	};
}

const defaultExtension = createSkillDoctorExtension();
export default defaultExtension;
