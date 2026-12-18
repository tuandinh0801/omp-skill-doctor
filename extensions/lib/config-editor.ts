import * as fs from "node:fs";
import * as path from "node:path";
import { isSafeSkillName } from "./paths.ts";

/**
 * Read `skills.manualSkills` string array from OMP's YAML config file.
 */
export function readManualSkillsFromConfig(configPath: string): string[] {
	try {
		if (!fs.existsSync(configPath)) return [];
		const raw = fs.readFileSync(configPath, "utf8");
		if (!raw.trim()) return [];
		const parsed = Bun.YAML.parse(raw) as Record<string, unknown> | null;
		const skills = parsed?.skills;
		if (!skills || typeof skills !== "object" || Array.isArray(skills)) return [];
		const manual = (skills as Record<string, unknown>).manualSkills;
		if (!Array.isArray(manual)) return [];
		return manual.filter((item): item is string => typeof item === "string" && item.trim().length > 0);
	} catch {
		return [];
	}
}

/**
 * Match a skill name against `skills.manualSkills` Bun.Glob patterns
 * (matches both exact/namespaced skill name and bare segment after `/`, matching OMP behavior).
 */
export function matchesManualSkillPattern(
	skillName: string,
	patterns: readonly string[],
): boolean {
	if (patterns.length === 0) return false;
	const slashIdx = skillName.lastIndexOf("/");
	const bareName = slashIdx >= 0 ? skillName.slice(slashIdx + 1) : null;

	for (const pattern of patterns) {
		if (pattern === skillName) return true;
		try {
			const glob = new Bun.Glob(pattern);
			if (glob.match(skillName)) return true;
			if (bareName && glob.match(bareName)) return true;
		} catch {
			// Ignore malformed glob pattern
		}
	}
	return false;
}

function formatYamlScalar(value: string): string {
	// Quote if string contains characters that YAML treats specially (globs, colons, spaces, etc.)
	if (/^[a-zA-Z0-9._/@-]+$/.test(value) && !["true", "false", "null", "yes", "no"].includes(value.toLowerCase())) {
		return value;
	}
	return JSON.stringify(value);
}

function renderManualSkillsLines(patterns: readonly string[], indent: string): string[] {
	if (patterns.length === 0) {
		return [`${indent}manualSkills: []`];
	}
	const itemIndent = `${indent}  `;
	return [
		`${indent}manualSkills:`,
		...patterns.map(p => `${itemIndent}- ${formatYamlScalar(p)}`),
	];
}

function getIndentWidth(line: string): number {
	let n = 0;
	while (n < line.length && line[n] === " ") n++;
	return n;
}

/**
 * Surgically splice `skills.manualSkills` into raw YAML while preserving comments and other keys.
 */
function spliceManualSkillsYaml(raw: string, patterns: readonly string[]): string {
	const eol = raw.includes("\r\n") ? "\r\n" : "\n";
	if (!raw.trim()) {
		if (patterns.length === 0) return "";
		return ["skills:", ...renderManualSkillsLines(patterns, "  "), ""].join(eol);
	}

	const lines = raw.split(/\r?\n/);
	const hasTrailingEmpty = lines.length > 0 && lines[lines.length - 1] === "";
	if (hasTrailingEmpty) lines.pop();

	// Find top-level `skills:` key (indent 0)
	let skillsLineIdx = -1;
	for (let i = 0; i < lines.length; i++) {
		const line = lines[i]!;
		if (/^skills\s*:(?:\s*#.*)?$/.test(line) || /^skills\s*:\s*\{\s*\}\s*(?:#.*)?$/.test(line)) {
			skillsLineIdx = i;
			break;
		}
	}

	if (skillsLineIdx === -1) {
		const out = [...lines];
		if (out.length > 0 && out[out.length - 1]!.trim() !== "") {
			out.push("");
		}
		out.push("skills:", ...renderManualSkillsLines(patterns, "  "));
		return out.join(eol) + eol;
	}

	// If `skills: {}` inline empty object, normalize to `skills:`
	if (/^skills\s*:\s*\{\s*\}/.test(lines[skillsLineIdx]!)) {
		lines[skillsLineIdx] = "skills:";
	}

	// Find extent of the `skills:` block (all subsequent lines with indent > 0 or blank/comment lines before next indent-0 key)
	let blockEnd = lines.length;
	let childIndent = "  ";
	for (let i = skillsLineIdx + 1; i < lines.length; i++) {
		const line = lines[i]!;
		const trimmed = line.trim();
		if (trimmed === "" || trimmed.startsWith("#")) continue;
		const ind = getIndentWidth(line);
		if (ind === 0) {
			blockEnd = i;
			break;
		}
		if (childIndent === "  " && ind > 0) {
			childIndent = " ".repeat(ind);
		}
	}

	// Trim trailing blank lines out of blockEnd so insertion sits cleanly inside `skills:`
	let insertPos = blockEnd;
	while (insertPos > skillsLineIdx + 1 && lines[insertPos - 1]!.trim() === "") {
		insertPos--;
	}

	// Search for existing `manualSkills:` inside [skillsLineIdx + 1, blockEnd)
	let manualLineIdx = -1;
	let manualIndentWidth = 2;
	for (let i = skillsLineIdx + 1; i < blockEnd; i++) {
		const line = lines[i]!;
		const m = line.match(/^(\s+)manualSkills\s*:/);
		if (m) {
			manualLineIdx = i;
			manualIndentWidth = m[1]!.length;
			break;
		}
	}

	if (manualLineIdx !== -1) {
		// Find extent of `manualSkills:` value lines (list items at indent >= manualIndentWidth starting with `- ` or deeper)
		let manualEnd = manualLineIdx + 1;
		for (let i = manualLineIdx + 1; i < blockEnd; i++) {
			const line = lines[i]!;
			const trimmed = line.trim();
			if (trimmed === "" || trimmed.startsWith("#")) {
				// Stop before trailing comments/blanks belonging to sibling keys
				break;
			}
			const ind = getIndentWidth(line);
			if (ind > manualIndentWidth || (ind === manualIndentWidth && trimmed.startsWith("-"))) {
				manualEnd = i + 1;
			} else {
				break;
			}
		}

		const replacement = renderManualSkillsLines(patterns, " ".repeat(manualIndentWidth));
		const nextLines = [...lines.slice(0, manualLineIdx), ...replacement, ...lines.slice(manualEnd)];
		return nextLines.join(eol) + eol;
	}

	// Insert `manualSkills` at the end of the `skills:` block
	const replacement = renderManualSkillsLines(patterns, childIndent);
	const nextLines = [...lines.slice(0, insertPos), ...replacement, ...lines.slice(insertPos)];
	return nextLines.join(eol) + eol;
}

function validatePatternList(patterns: readonly string[]): string[] {
	const seen = new Set<string>();
	const clean: string[] = [];
	for (const raw of patterns) {
		const p = raw.trim();
		if (!p) continue;
		if (!isSafeSkillName(p)) {
			throw new Error(`Refusing to write unsafe skill name/pattern to config.yml: ${JSON.stringify(p)}`);
		}
		if (!seen.has(p)) {
			seen.add(p);
			clean.push(p);
		}
	}
	return clean;
}

function arraysEqual(a: readonly string[], b: readonly string[]): boolean {
	return a.length === b.length && a.every((val, i) => val === b[i]);
}

function verifyRoundTrip(
	candidateYaml: string,
	expectedManualSkills: readonly string[],
	previousTopLevelKeys: readonly string[],
): boolean {
	try {
		const parsed = Bun.YAML.parse(candidateYaml) as Record<string, unknown> | null;
		if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
			return expectedManualSkills.length === 0 && previousTopLevelKeys.length === 0;
		}
		for (const key of previousTopLevelKeys) {
			if (!(key in parsed)) return false;
		}
		const skills = parsed.skills as Record<string, unknown> | undefined;
		const actual = Array.isArray(skills?.manualSkills) ? skills.manualSkills : [];
		return arraysEqual(
			actual.map(v => String(v)),
			expectedManualSkills,
		);
	} catch {
		return false;
	}
}

export interface ConfigUpdateResult {
	changed: boolean;
	patterns: string[];
}

/**
 * Safely update `skills.manualSkills` in `~/.omp/agent/config.yml` using comment-preserving
 * splicing with full `Bun.YAML.parse` round-trip verification and atomic temp-file rename.
 */
export function updateManualSkillsInConfig(
	configPath: string,
	nextPatterns: readonly string[],
): ConfigUpdateResult {
	const cleanNext = validatePatternList(nextPatterns);
	const current = readManualSkillsFromConfig(configPath);
	if (arraysEqual(current, cleanNext)) {
		return { changed: false, patterns: current };
	}

	const exists = fs.existsSync(configPath);
	const raw = exists ? fs.readFileSync(configPath, "utf8") : "";
	let prevObj: Record<string, unknown> = {};
	if (raw.trim()) {
		const parsed = Bun.YAML.parse(raw);
		if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
			prevObj = parsed as Record<string, unknown>;
		}
	}
	const prevKeys = Object.keys(prevObj);

	let candidate = spliceManualSkillsYaml(raw, cleanNext);
	if (!verifyRoundTrip(candidate, cleanNext, prevKeys)) {
		// Safe fallback to canonical YAML stringify
		const nextObj: Record<string, unknown> = { ...prevObj };
		const prevSkills =
			prevObj.skills && typeof prevObj.skills === "object" && !Array.isArray(prevObj.skills)
				? ({ ...(prevObj.skills as Record<string, unknown>) })
				: {};
		prevSkills.manualSkills = cleanNext;
		nextObj.skills = prevSkills;
		candidate = Bun.YAML.stringify(nextObj, null, 2);
		if (!candidate.endsWith("\n")) candidate += "\n";
		if (!verifyRoundTrip(candidate, cleanNext, prevKeys)) {
			throw new Error("Failed YAML round-trip verification while updating skills.manualSkills");
		}
	}

	const dir = path.dirname(configPath);
	fs.mkdirSync(dir, { recursive: true });
	const tmpPath = path.join(dir, `.${path.basename(configPath)}.${process.pid}.${Date.now()}.tmp`);
	fs.writeFileSync(tmpPath, candidate, "utf8");
	fs.renameSync(tmpPath, configPath);

	return { changed: true, patterns: cleanNext };
}

/**
 * Add or remove one or more exact skill names in `skills.manualSkills`.
 */
export function setSkillsManualInConfig(
	configPath: string,
	skillNames: readonly string[],
	manual: boolean,
): ConfigUpdateResult {
	const current = readManualSkillsFromConfig(configPath);
	const targetSet = new Set(skillNames.map(s => s.trim()).filter(Boolean));
	const next = manual
		? [...current, ...targetSet]
		: current.filter(pattern => !targetSet.has(pattern));
	return updateManualSkillsInConfig(configPath, next);
}
