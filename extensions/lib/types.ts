/**
 * Core domain types for omp-skill-doctor.
 */

export interface SkillDescriptor {
	name: string;
	description: string;
	filePath: string;
	baseDir: string;
	source: string;
	hide?: boolean;
}

export interface PerFileSkillCount {
	autoCount: number;
	manualCount: number;
	lastUsedAt: number;
	lastAutoAt?: number;
	lastManualAt?: number;
}

export interface ScannedSessionFile {
	/** Byte offset scanned up to in this file. */
	offset: number;
	/** Last observed mtimeMs when scanned. */
	mtimeMs: number;
	/** Last observed file size in bytes when scanned. */
	size: number;
	/** Per-skill usage counts extracted from this session transcript. */
	skills: Record<string, PerFileSkillCount>;
}

export interface LivePendingEvent {
	/** Absolute session transcript path, or "ephemeral" if no transcript file exists. */
	sessionKey: string;
	skillName: string;
	kind: "auto" | "manual";
	timestamp: number;
}

export interface SkillUsageStoreData {
	version: 1;
	updatedAt: number;
	/** Incremental per-session-file usage index (prevents double counting). */
	files: Record<string, ScannedSessionFile>;
	/** Permanent counts from ephemeral (--no-session) runs. */
	ephemeral: Record<string, PerFileSkillCount>;
	/** Recently observed live events awaiting JSONL flush confirmation. */
	pendingLive: LivePendingEvent[];
}

export interface AggregatedSkillUsage {
	skillName: string;
	autoCount: number;
	manualCount: number;
	totalCount: number;
	sessionCount: number;
	lastUsedAt: number | null;
	lastAutoAt: number | null;
	lastManualAt: number | null;
}

export type SkillHealthStatus =
	| "manual"
	| "unused"
	| "manual-only-used"
	| "stale"
	| "active";

export type DisableMechanism = "manualSkills" | "frontmatter" | "hide-frontmatter" | "session-hidden";

export interface FrontmatterDiagnostic {
	ok: boolean;
	hasFrontmatter: boolean;
	hasDisableModelInvocation: boolean;
	hasHideFlag: boolean;
	descriptionLength: number;
	fileBytes: number;
	/** True if this skill lives in a user-owned editable directory (not plugin cache / node_modules). */
	userEditable: boolean;
	/** True if the skill comes from an Agent Plugins / Claude Plugins package susceptible to #17568. */
	strictPluginPackage: boolean;
	issues: string[];
}

export interface SkillAuditRow {
	skill: SkillDescriptor;
	/** Effective hidden status (from manualSkills, frontmatter disable-model-invocation/hide, or session hideSkill). */
	hidden: boolean;
	/** All mechanisms currently hiding this skill from the <skills> system prompt listing. */
	hiddenBy: DisableMechanism[];
	/** Whether an exact or glob entry in config.yml skills.manualSkills matches this skill. */
	inManualSkillsConfig: boolean;
	/** Usage counts across all scanned sessions + live/ephemeral events. */
	usage: AggregatedSkillUsage;
	/** Estimated tokens consumed EVERY turn in <skills> listing (0 when hidden). */
	everyTurnTokensEst: number;
	/** Listing characters contributed every turn (0 when hidden). */
	everyTurnChars: number;
	/** Estimated tokens if the full SKILL.md body is read when invoked. */
	whenInvokedTokensEst: number;
	/** Days since last used, or null if never used. */
	daysSinceLastUse: number | null;
	/** Classification driving cleanup recommendations. */
	status: SkillHealthStatus;
	/** Whether bulk recommended cleanup should disable auto-invocation for this skill. */
	recommendedDisable: boolean;
	/** One-line plain-language rationale. */
	reason: string;
	/** Static SKILL.md frontmatter inspection result. */
	frontmatter: FrontmatterDiagnostic;
}

export interface AuditSummary {
	totalSkills: number;
	listedSkills: number;
	hiddenSkills: number;
	unusedSkills: number;
	manualOnlyUsedSkills: number;
	staleSkills: number;
	activeSkills: number;
	frontmatterIssueSkills: number;
	totalEveryTurnTokensEst: number;
	recommendedDisableCount: number;
	recommendedSavingsTokensEst: number;
	staleSavingsTokensEst: number;
	scannedSessionFiles: number;
}

export interface AuditReport {
	generatedAt: number;
	staleDays: number;
	configPath: string;
	sessionsDir: string;
	rows: SkillAuditRow[];
	summary: AuditSummary;
}

export interface ScanStats {
	filesTotal: number;
	filesScanned: number;
	filesSkipped: number;
	eventsExtracted: number;
	durationMs: number;
}

/**
 * Minimal runtime surface from OMP ExtensionContext (compatible with v19.3+ and v19.8+).
 */
export interface SkillDoctorHostContext {
	cwd: string;
	hasUI: boolean;
	ui?: {
		notify?: (message: string, type?: "info" | "warning" | "error") => void;
		confirm?: (title: string, message: string) => Promise<boolean>;
		custom?: <T>(
			factory: (
				tui: { requestRender: () => void; size?: () => { rows: number; cols: number } },
				theme: unknown,
				keybindings: unknown,
				done: (result: T) => void,
			) => {
				render: (width: number) => string[];
				handleInput: (data: string) => void;
				invalidate: () => void;
				dispose?: () => void;
			},
			options?: { overlay?: boolean },
		) => Promise<T>;
	};
	sessionManager?: {
		getSessionFile?: () => string | undefined;
	};
	/** Present in OMP v19.8+. */
	readonly skills?: readonly Readonly<SkillDescriptor>[];
	/** Present in OMP v19.8+. */
	hideSkill?: (name: string) => Promise<void>;
	/** Present in OMP v19.8+. */
	unhideSkill?: (name: string) => Promise<void>;
}
