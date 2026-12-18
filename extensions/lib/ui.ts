import { formatLastUsed, formatTokenCount } from "./auditor.ts";
import type { AuditReport, SkillAuditRow, SkillDoctorHostContext } from "./types.ts";

export type FilterMode =
	| "all"
	| "recommended"
	| "unused"
	| "stale"
	| "active"
	| "manual"
	| "issues";

export type SortMode = "savings" | "usage-asc" | "usage-desc" | "last-used" | "name";

const FILTER_ORDER: readonly FilterMode[] = [
	"all",
	"recommended",
	"unused",
	"stale",
	"active",
	"manual",
	"issues",
];

const SORT_ORDER: readonly SortMode[] = [
	"savings",
	"usage-asc",
	"usage-desc",
	"last-used",
	"name",
];

const FILTER_LABELS: Record<FilterMode, string> = {
	all: "All",
	recommended: "Recommended",
	unused: "Unused",
	stale: "Stale",
	active: "Active",
	manual: "Manual-Only",
	issues: "Issues",
};

const SORT_LABELS: Record<SortMode, string> = {
	savings: "Savings",
	"usage-asc": "Uses ↑",
	"usage-desc": "Uses ↓",
	"last-used": "Last Used",
	name: "Name",
};

const ANSI_RE = /\x1b\[[0-9;]*m/g;

export function stripAnsi(text: string): string {
	return text.replace(ANSI_RE, "");
}

export function visibleWidth(text: string): number {
	return stripAnsi(text).length;
}

export function truncatePlain(text: string, maxWidth: number): string {
	if (maxWidth <= 0) return "";
	if (text.length <= maxWidth) return text;
	if (maxWidth === 1) return "…";
	return `${text.slice(0, maxWidth - 1)}…`;
}

export function truncateAnsi(text: string, maxWidth: number): string {
	if (maxWidth <= 0) return "";
	if (visibleWidth(text) <= maxWidth) return text;
	let out = "";
	let vis = 0;
	let i = 0;
	let hadAnsi = false;
	const budget = Math.max(0, maxWidth - 1);
	while (i < text.length && vis < budget) {
		if (text[i] === "\x1b" && text[i + 1] === "[") {
			const end = text.indexOf("m", i);
			if (end !== -1) {
				out += text.slice(i, end + 1);
				hadAnsi = true;
				i = end + 1;
				continue;
			}
		}
		out += text[i];
		vis++;
		i++;
	}
	return `${out}…${hadAnsi ? "\x1b[0m" : ""}`;
}

export function padRight(text: string, width: number): string {
	const truncated = truncatePlain(text, width);
	return truncated.length < width ? truncated + " ".repeat(width - truncated.length) : truncated;
}

export function padLeft(text: string, width: number): string {
	const truncated = truncatePlain(text, width);
	return truncated.length < width ? " ".repeat(width - truncated.length) + truncated : truncated;
}

interface ThemeLike {
	fg?: (color: string, text: string) => string;
	bold?: (text: string) => string;
}

function paint(theme: unknown, color: string, text: string): string {
	const t = theme as ThemeLike | undefined;
	if (t && typeof t.fg === "function") {
		try {
			return t.fg(color, text);
		} catch {
			return text;
		}
	}
	return text;
}

function bold(theme: unknown, text: string): string {
	const t = theme as ThemeLike | undefined;
	if (t && typeof t.bold === "function") {
		try {
			return t.bold(text);
		} catch {
			return text;
		}
	}
	return text;
}

export function filterRows(
	rows: readonly SkillAuditRow[],
	filter: FilterMode,
	searchQuery: string,
): SkillAuditRow[] {
	const q = searchQuery.trim().toLowerCase();
	return rows.filter(row => {
		switch (filter) {
			case "recommended":
				if (!row.recommendedDisable) return false;
				break;
			case "unused":
				if (row.status !== "unused") return false;
				break;
			case "stale":
				if (row.status !== "stale") return false;
				break;
			case "active":
				if (row.status !== "active") return false;
				break;
			case "manual":
				if (row.status !== "manual") return false;
				break;
			case "issues":
				if (row.frontmatter.ok) return false;
				break;
			case "all":
				break;
		}
		if (q) {
			const hay = `${row.skill.name} ${row.skill.source} ${row.skill.filePath}`.toLowerCase();
			if (!hay.includes(q)) return false;
		}
		return true;
	});
}

export function sortRows(rows: readonly SkillAuditRow[], sort: SortMode): SkillAuditRow[] {
	const copy = [...rows];
	copy.sort((a, b) => {
		switch (sort) {
			case "savings":
				if (a.everyTurnTokensEst !== b.everyTurnTokensEst) {
					return b.everyTurnTokensEst - a.everyTurnTokensEst;
				}
				return a.skill.name.localeCompare(b.skill.name);
			case "usage-asc":
				if (a.usage.totalCount !== b.usage.totalCount) {
					return a.usage.totalCount - b.usage.totalCount;
				}
				return b.everyTurnTokensEst - a.everyTurnTokensEst;
			case "usage-desc":
				if (a.usage.totalCount !== b.usage.totalCount) {
					return b.usage.totalCount - a.usage.totalCount;
				}
				return a.skill.name.localeCompare(b.skill.name);
			case "last-used": {
				const aTs = a.usage.lastUsedAt ?? -1;
				const bTs = b.usage.lastUsedAt ?? -1;
				if (aTs !== bTs) return bTs - aTs;
				return a.skill.name.localeCompare(b.skill.name);
			}
			case "name":
				return a.skill.name.localeCompare(b.skill.name);
		}
	});
	return copy;
}

function statusBadge(row: SkillAuditRow, theme: unknown): string {
	const warn = row.frontmatter.ok ? "" : "!";
	switch (row.status) {
		case "unused":
			return paint(theme, "warning", `UNUSED${warn}`);
		case "manual-only-used":
			return paint(theme, "warning", `MAN-USE${warn}`);
		case "stale":
			return paint(theme, "muted", `STALE${warn}`);
		case "active":
			return paint(theme, "success", `ACTIVE${warn}`);
		case "manual":
			return paint(theme, "dim", `MANUAL${warn}`);
	}
}

function shortenSource(source: string): string {
	return source
		.replace("claude-plugins:", "cl-plug:")
		.replace("omp-plugins:", "omp-plug:")
		.replace("omp-managed:", "learned:")
		.replace("agent-plugins:", "ag-plug:");
}

export interface SkillDoctorOverlayOptions {
	getReport: () => AuditReport;
	onToggleManual: (row: SkillAuditRow) => Promise<string>;
	onToggleFrontmatter: (row: SkillAuditRow) => Promise<string>;
	onApplyRecommended: (includeStale: boolean) => Promise<string>;
	onRescan: () => Promise<string>;
	requestRender: () => void;
	done: () => void;
	maxRows: number;
	theme?: unknown;
}

export interface SkillDoctorOverlayController {
	render(width: number): string[];
	handleInput(data: string): void;
	invalidate(): void;
	dispose(): void;
	getState(): {
		filter: FilterMode;
		sort: SortMode;
		searchQuery: string;
		searching: boolean;
		confirmingBulk: boolean;
		selectedIndex: number;
		busy: boolean;
		statusNotice: string;
	};
}

export function createSkillDoctorOverlay(
	options: SkillDoctorOverlayOptions,
): SkillDoctorOverlayController {
	let filter: FilterMode = "all";
	let sort: SortMode = "savings";
	let searchQuery = "";
	let searching = false;
	let confirmingBulk = false;
	let selectedIndex = 0;
	let scrollTop = 0;
	let busy = false;
	let statusNotice = "";

	const getVisibleRows = (): SkillAuditRow[] => {
		const report = options.getReport();
		return sortRows(filterRows(report.rows, filter, searchQuery), sort);
	};

	const clampSelection = (count: number) => {
		if (count <= 0) {
			selectedIndex = 0;
			scrollTop = 0;
			return;
		}
		if (selectedIndex >= count) selectedIndex = count - 1;
		if (selectedIndex < 0) selectedIndex = 0;
	};

	const runAsync = (fn: () => Promise<string>) => {
		if (busy) return;
		busy = true;
		options.requestRender();
		void fn()
			.then(msg => {
				statusNotice = msg;
			})
			.catch(err => {
				statusNotice = `Error: ${err instanceof Error ? err.message : String(err)}`;
			})
			.finally(() => {
				busy = false;
				options.requestRender();
			});
	};

	return {
		render(width: number): string[] {
			const safeWidth = Math.max(48, width);
			const innerWidth = safeWidth - 4;
			const theme = options.theme;
			const report = options.getReport();
			const s = report.summary;
			const visible = getVisibleRows();
			clampSelection(visible.length);

			const lines: string[] = [];
			const hr = paint(theme, "dim", "─".repeat(safeWidth));

			// Header
			const title = bold(theme, "Skill Doctor");
			const headerStats =
				`${s.totalSkills} skills (${s.listedSkills} listed, ${s.hiddenSkills} manual) │ ` +
				`${formatTokenCount(s.totalEveryTurnTokensEst)} est. tok/turn │ ` +
				`Save ${formatTokenCount(s.recommendedSavingsTokensEst)} (${s.recommendedDisableCount} rec)`;
			lines.push(truncateAnsi(`${title}  ${paint(theme, "muted", headerStats)}`, safeWidth));
			lines.push(hr);

			// Filter + sort bar
			const counts: Record<FilterMode, number> = {
				all: s.totalSkills,
				recommended: s.recommendedDisableCount,
				unused: s.unusedSkills,
				stale: s.staleSkills,
				active: s.activeSkills,
				manual: s.hiddenSkills,
				issues: s.frontmatterIssueSkills,
			};
			const tabs = FILTER_ORDER.map(mode => {
				const text = `${FILTER_LABELS[mode]}(${counts[mode]})`;
				return mode === filter ? bold(theme, paint(theme, "accent", `[${text}]`)) : paint(theme, "dim", text);
			}).join(" ");
			const sortTag = paint(theme, "muted", `Sort:${SORT_LABELS[sort]}`);
			lines.push(truncateAnsi(`${tabs}  ${sortTag}`, safeWidth));

			if (searching || searchQuery) {
				const cursor = searching ? "█" : "";
				lines.push(
					truncateAnsi(
						`${paint(theme, "accent", "Search:")} ${searchQuery}${cursor}  ${paint(theme, "dim", "(Enter/Esc to finish)")}`,
						safeWidth,
					),
				);
			}

			lines.push(hr);

			// Column widths
			const fixedCols = 14 + 6 + 5 + 9 + 7 + 9 + 8; // source + auto + man + last + turn + status + spaces/cursor
			const nameColWidth = Math.max(16, Math.min(38, safeWidth - fixedCols));
			const headerRow =
				`  ${padRight("Skill", nameColWidth)} ${padRight("Source", 13)} ` +
				`${padLeft("Auto", 4)} ${padLeft("Man", 4)} ${padLeft("Last", 8)} ${padLeft("Turn", 6)} Status`;
			lines.push(truncateAnsi(paint(theme, "dim", headerRow), safeWidth));

			// Compute list height budget (header 5-6 + footer 6)
			const reservedLines = (searching || searchQuery ? 12 : 11);
			const listHeight = Math.max(4, options.maxRows - reservedLines);

			if (selectedIndex < scrollTop) scrollTop = selectedIndex;
			if (selectedIndex >= scrollTop + listHeight) scrollTop = selectedIndex - listHeight + 1;
			scrollTop = Math.max(0, Math.min(scrollTop, Math.max(0, visible.length - listHeight)));

			if (visible.length === 0) {
				lines.push(paint(theme, "dim", "  (No skills match the current filter)"));
				for (let i = 1; i < listHeight; i++) lines.push("");
			} else {
				const slice = visible.slice(scrollTop, scrollTop + listHeight);
				for (let i = 0; i < slice.length; i++) {
					const row = slice[i]!;
					const absIdx = scrollTop + i;
					const selected = absIdx === selectedIndex;
					const cursor = selected ? paint(theme, "accent", "▸") : " ";
					const turnStr = row.hidden ? "—" : `~${row.everyTurnTokensEst}`;
					const rawLine =
						`${padRight(row.skill.name, nameColWidth)} ` +
						`${padRight(shortenSource(row.skill.source), 13)} ` +
						`${padLeft(String(row.usage.autoCount), 4)} ` +
						`${padLeft(String(row.usage.manualCount), 4)} ` +
						`${padLeft(formatLastUsed(row.daysSinceLastUse), 8)} ` +
						`${padLeft(turnStr, 6)} `;
					const formattedMain = selected ? bold(theme, rawLine) : row.hidden ? paint(theme, "dim", rawLine) : rawLine;
					lines.push(truncateAnsi(`${cursor} ${formattedMain}${statusBadge(row, theme)}`, safeWidth));
				}
				for (let i = slice.length; i < listHeight; i++) lines.push("");
			}

			lines.push(hr);

			// Selected skill detail / bulk confirm area
			if (confirmingBulk) {
				const recCount = s.recommendedDisableCount;
				const recSave = formatTokenCount(s.recommendedSavingsTokensEst);
				const staleExtra =
					s.staleSkills > 0
						? `  [s] Also include ${s.staleSkills} stale (+${formatTokenCount(s.staleSavingsTokensEst)} tok)`
						: "";
				lines.push(
					truncateAnsi(
						bold(
							theme,
							paint(
								theme,
								"warning",
								`Mark ${recCount} unused/manual-only skills as manualSkills (saves ${recSave} est. tok/turn)?`,
							),
						),
						safeWidth,
					),
				);
				lines.push(
					truncateAnsi(
						`  [y] Apply recommended${staleExtra}  [n/Esc] Cancel  (Reversible in config.yml; /skill:<name> keeps working)`,
						safeWidth,
					),
				);
				lines.push("");
			} else {
				const current = visible[selectedIndex];
				if (current) {
					const mech = current.hidden
						? `hidden via ${current.hiddenBy.join(", ")}`
						: "listed in <skills> prompt";
					lines.push(
						truncateAnsi(
							`${bold(theme, current.skill.name)}  ${paint(theme, "dim", `(${mech} | when invoked ~${current.whenInvokedTokensEst} est. tok | ${current.usage.sessionCount} sessions)`)}`,
							safeWidth,
						),
					);
					const detailLine =
						!current.frontmatter.ok
							? paint(theme, "warning", `Issue: ${current.frontmatter.issues.join("; ")}`)
							: paint(theme, "muted", current.reason);
					lines.push(truncateAnsi(`  ${detailLine}`, safeWidth));
					lines.push(
						truncateAnsi(
							statusNotice
								? `  ${paint(theme, "accent", statusNotice)}`
								: `  ${paint(theme, "dim", truncatePlain(current.skill.filePath, Math.max(20, innerWidth)))}`,
							safeWidth,
						),
					);
				} else {
					lines.push(truncateAnsi(statusNotice ? paint(theme, "accent", statusNotice) : "", safeWidth));
					lines.push("");
					lines.push("");
				}
			}

			// Footer keybindings
			const busyTag = busy ? paint(theme, "warning", "[Working...] ") : "";
			const footer =
				`${busyTag}↑/↓ move  Space toggle manualSkills  a bulk cleanup  f frontmatter  Tab filter  s sort  / search  r rescan  q close`;
			lines.push(truncateAnsi(paint(theme, "dim", footer), safeWidth));

			return lines;
		},

		handleInput(data: string): void {
			if (busy) return;

			// Search mode input
			if (searching) {
				if (data === "\x1b" || data === "\r" || data === "\n") {
					searching = false;
					options.requestRender();
					return;
				}
				if (data === "\x7f" || data === "\b") {
					searchQuery = searchQuery.slice(0, -1);
					selectedIndex = 0;
					scrollTop = 0;
					options.requestRender();
					return;
				}
				if (data.length === 1 && data >= " " && data <= "~") {
					searchQuery += data;
					selectedIndex = 0;
					scrollTop = 0;
					options.requestRender();
					return;
				}
				return;
			}

			// Bulk cleanup confirmation gate
			if (confirmingBulk) {
				if (data === "y" || data === "Y" || data === "\r" || data === "\n") {
					confirmingBulk = false;
					runAsync(() => options.onApplyRecommended(false));
					return;
				}
				if (data === "s" || data === "S") {
					confirmingBulk = false;
					runAsync(() => options.onApplyRecommended(true));
					return;
				}
				if (data === "n" || data === "N" || data === "\x1b" || data === "q") {
					confirmingBulk = false;
					statusNotice = "Bulk cleanup cancelled.";
					options.requestRender();
					return;
				}
				return;
			}

			// Close
			if (data === "q" || data === "\x1b" || data === "\x03") {
				if (searchQuery && data === "\x1b") {
					searchQuery = "";
					selectedIndex = 0;
					scrollTop = 0;
					options.requestRender();
					return;
				}
				options.done();
				return;
			}

			const visible = getVisibleRows();
			if (data === "j" || data === "\x1b[B") {
				if (visible.length > 0) {
					selectedIndex = Math.min(visible.length - 1, selectedIndex + 1);
				}
				options.requestRender();
				return;
			}
			if (data === "k" || data === "\x1b[A") {
				selectedIndex = Math.max(0, selectedIndex - 1);
				options.requestRender();
				return;
			}
			if (data === "g") {
				selectedIndex = 0;
				scrollTop = 0;
				options.requestRender();
				return;
			}
			if (data === "G") {
				selectedIndex = Math.max(0, visible.length - 1);
				options.requestRender();
				return;
			}

			if (data === "\t") {
				const idx = FILTER_ORDER.indexOf(filter);
				filter = FILTER_ORDER[(idx + 1) % FILTER_ORDER.length]!;
				selectedIndex = 0;
				scrollTop = 0;
				options.requestRender();
				return;
			}
			if (data === "\x1b[Z") {
				// Shift+Tab
				const idx = FILTER_ORDER.indexOf(filter);
				filter = FILTER_ORDER[(idx - 1 + FILTER_ORDER.length) % FILTER_ORDER.length]!;
				selectedIndex = 0;
				scrollTop = 0;
				options.requestRender();
				return;
			}

			if (data === "s") {
				const idx = SORT_ORDER.indexOf(sort);
				sort = SORT_ORDER[(idx + 1) % SORT_ORDER.length]!;
				selectedIndex = 0;
				scrollTop = 0;
				options.requestRender();
				return;
			}

			if (data === "/") {
				searching = true;
				options.requestRender();
				return;
			}

			if (data === " " || data === "\r" || data === "\n") {
				const row = visible[selectedIndex];
				if (row) {
					runAsync(() => options.onToggleManual(row));
				}
				return;
			}

			if (data === "f") {
				const row = visible[selectedIndex];
				if (row) {
					runAsync(() => options.onToggleFrontmatter(row));
				}
				return;
			}

			if (data === "a") {
				const s = options.getReport().summary;
				if (s.recommendedDisableCount === 0 && s.staleSkills === 0) {
					statusNotice = "Nothing to clean up — all listed skills are active.";
					options.requestRender();
					return;
				}
				confirmingBulk = true;
				options.requestRender();
				return;
			}

			if (data === "r") {
				runAsync(() => options.onRescan());
				return;
			}
		},

		invalidate(): void {
			// Stateless line renderer
		},

		dispose(): void {
			// Nothing to tear down
		},

		getState() {
			return {
				filter,
				sort,
				searchQuery,
				searching,
				confirmingBulk,
				selectedIndex,
				busy,
				statusNotice,
			};
		},
	};
}

export async function openSkillDoctorOverlay(
	ctx: SkillDoctorHostContext,
	options: Omit<SkillDoctorOverlayOptions, "requestRender" | "done" | "maxRows" | "theme">,
): Promise<void> {
	if (!ctx.hasUI || !ctx.ui?.custom) return;

	await ctx.ui.custom<void>(
		(tui, theme, _kb, done) => {
			const termRows = typeof tui.size === "function" ? tui.size().rows : 28;
			const maxRows = Math.max(14, Math.min(36, termRows - 4));
			return createSkillDoctorOverlay({
				...options,
				requestRender: () => tui.requestRender(),
				done: () => done(undefined),
				maxRows,
				theme,
			});
		},
		{ overlay: true },
	);
}
