import * as fs from "node:fs";
import * as path from "node:path";
import type { FrontmatterDiagnostic, SkillDescriptor } from "./types.ts";

export interface FrontmatterBlock {
	rawYaml: string;
	body: string;
	eol: "\n" | "\r\n";
	/** Byte/char offset right after opening "---<eol>". */
	yamlStart: number;
	/** Byte/char offset right before closing "---". */
	yamlEnd: number;
}

const FRONTMATTER_OPEN_RE = /^---[ \t]*(\r?\n)/;

export function extractFrontmatterBlock(content: string): FrontmatterBlock | null {
	const openMatch = content.match(FRONTMATTER_OPEN_RE);
	if (!openMatch) return null;
	const eol = openMatch[1] === "\r\n" ? "\r\n" : "\n";
	const yamlStart = openMatch[0].length;
	const rest = content.slice(yamlStart);

	// Find closing delimiter on its own line
	const closeRe = /(?:^|\r?\n)---[ \t]*(?=\r?\n|$)/;
	const closeMatch = rest.match(closeRe);
	if (!closeMatch || closeMatch.index === undefined) return null;

	const leadingNewlineLen = closeMatch[0].startsWith("\r\n")
		? 2
		: closeMatch[0].startsWith("\n")
			? 1
			: 0;
	const yamlEnd = yamlStart + closeMatch.index + leadingNewlineLen;
	const rawYaml = content.slice(yamlStart, yamlEnd);
	const afterClose = yamlStart + closeMatch.index + closeMatch[0].length;
	const body = content.slice(afterClose).replace(/^\r?\n/, "");

	return { rawYaml, body, eol, yamlStart, yamlEnd };
}

export function isUserEditableSkill(skill: Pick<SkillDescriptor, "filePath" | "source">): boolean {
	const normalized = skill.filePath.replace(/\\/g, "/");
	if (
		normalized.includes("/node_modules/") ||
		normalized.includes("/.omp/plugins/") ||
		normalized.includes("/plugins/cache/")
	) {
		return false;
	}
	const src = skill.source.toLowerCase();
	if (src.startsWith("omp-plugins") || src.startsWith("claude-plugins") || src.startsWith("agent-plugins")) {
		return false;
	}
	return true;
}

export function isStrictPluginPackageSkill(skill: Pick<SkillDescriptor, "filePath" | "source">): boolean {
	const src = skill.source.toLowerCase();
	if (src.startsWith("agent-plugins") || src.startsWith("claude-plugins")) {
		return true;
	}
	const normalized = skill.filePath.replace(/\\/g, "/");
	return normalized.includes("/.omp/plugins/cache/");
}

/**
 * Inspect a skill's SKILL.md YAML frontmatter for parse errors, disable flags,
 * description bloat, and Agent Plugins validator compatibility (#17568).
 */
export function inspectSkillFrontmatter(skill: SkillDescriptor): FrontmatterDiagnostic {
	const userEditable = isUserEditableSkill(skill);
	const strictPluginPackage = isStrictPluginPackageSkill(skill);
	const issues: string[] = [];

	let content = "";
	let fileBytes = 0;
	try {
		const stat = fs.statSync(skill.filePath);
		fileBytes = stat.size;
		content = fs.readFileSync(skill.filePath, "utf8");
	} catch {
		return {
			ok: false,
			hasFrontmatter: false,
			hasDisableModelInvocation: false,
			hasHideFlag: false,
			descriptionLength: skill.description.length,
			fileBytes: 0,
			userEditable,
			strictPluginPackage,
			issues: ["SKILL.md could not be read from disk"],
		};
	}

	const block = extractFrontmatterBlock(content);
	if (!block) {
		if (content.startsWith("---")) {
			issues.push("Unclosed YAML frontmatter block (missing closing ---)");
		} else {
			issues.push("Missing YAML frontmatter block");
		}
		return {
			ok: issues.length === 0,
			hasFrontmatter: false,
			hasDisableModelInvocation: false,
			hasHideFlag: false,
			descriptionLength: skill.description.length,
			fileBytes,
			userEditable,
			strictPluginPackage,
			issues,
		};
	}

	let parsed: unknown;
	try {
		parsed = Bun.YAML.parse(block.rawYaml);
	} catch (err) {
		const msg = err instanceof Error ? err.message : String(err);
		issues.push(`Malformed YAML frontmatter (fields silently dropped): ${msg.split("\n")[0]}`);
		return {
			ok: false,
			hasFrontmatter: true,
			hasDisableModelInvocation: false,
			hasHideFlag: false,
			descriptionLength: skill.description.length,
			fileBytes,
			userEditable,
			strictPluginPackage,
			issues,
		};
	}

	const obj =
		parsed && typeof parsed === "object" && !Array.isArray(parsed)
			? (parsed as Record<string, unknown>)
			: {};

	const hasDisableModelInvocation =
		obj["disable-model-invocation"] === true || obj["disableModelInvocation"] === true;
	const hasHideFlag = obj["hide"] === true;
	const desc = typeof obj["description"] === "string" ? obj["description"] : skill.description;
	const descriptionLength = desc.trim().length;

	if (descriptionLength === 0) {
		issues.push("Empty description in frontmatter");
	} else if (descriptionLength > 600) {
		issues.push(`Very long description (${descriptionLength} chars, ~${Math.ceil(descriptionLength / 4)} est. tok/turn)`);
	}

	return {
		ok: issues.length === 0,
		hasFrontmatter: true,
		hasDisableModelInvocation,
		hasHideFlag,
		descriptionLength,
		fileBytes,
		userEditable,
		strictPluginPackage,
		issues,
	};
}

export interface FrontmatterUpdateResult {
	changed: boolean;
	skippedReason?: string;
}

/**
 * Insert or remove `disable-model-invocation: true` in a user-owned SKILL.md file's YAML frontmatter.
 * Refuses plugin-managed / strict Agent Plugins files unless `force: true` is passed
 * (use `skills.manualSkills` in config.yml for those to avoid updates overwriting edits and OMP #17568).
 */
export function setSkillFrontmatterDisableModelInvocation(
	skill: SkillDescriptor,
	disable: boolean,
	options?: { force?: boolean },
): FrontmatterUpdateResult {
	if (!options?.force) {
		if (isStrictPluginPackageSkill(skill)) {
			return {
				changed: false,
				skippedReason:
					"Plugin-managed skill (strict validator can reject disable-model-invocation, OMP #17568) — use skills.manualSkills instead.",
			};
		}
		if (!isUserEditableSkill(skill)) {
			return {
				changed: false,
				skippedReason:
					"Plugin/node_modules skill (edits would be overwritten on update) — use skills.manualSkills instead.",
			};
		}
	}

	let content: string;
	try {
		content = fs.readFileSync(skill.filePath, "utf8");
	} catch (err) {
		return {
			changed: false,
			skippedReason: `Failed to read SKILL.md: ${err instanceof Error ? err.message : String(err)}`,
		};
	}

	const block = extractFrontmatterBlock(content);
	if (!block) {
		if (!disable) return { changed: false };
		const eol = content.includes("\r\n") ? "\r\n" : "\n";
		const safeName = skill.name.includes(":") ? JSON.stringify(skill.name) : skill.name;
		const nextContent = `---${eol}name: ${safeName}${eol}disable-model-invocation: true${eol}---${eol}${eol}${content}`;
		writeFileAtomically(skill.filePath, nextContent);
		return { changed: true };
	}

	const eol = block.eol;
	const rawLines = block.rawYaml.length > 0 ? block.rawYaml.split(/\r?\n/) : [];
	// Remove trailing empty line caused by split if rawYaml ended with eol
	const hadTrailingNewline = block.rawYaml.endsWith("\n");
	if (hadTrailingNewline && rawLines.length > 0 && rawLines[rawLines.length - 1] === "") {
		rawLines.pop();
	}

	const keyRe = /^\s*(disable-model-invocation|disableModelInvocation)\s*:/;
	let foundIdx = -1;
	const nextLines: string[] = [];

	for (let i = 0; i < rawLines.length; i++) {
		const line = rawLines[i]!;
		if (keyRe.test(line)) {
			if (disable && foundIdx === -1) {
				foundIdx = nextLines.length;
				nextLines.push("disable-model-invocation: true");
			}
			// If !disable, drop the line; if duplicate key, drop duplicates
		} else {
			nextLines.push(line);
		}
	}

	if (disable && foundIdx === -1) {
		nextLines.push("disable-model-invocation: true");
	}

	const nextYaml = nextLines.join(eol) + (nextLines.length > 0 ? eol : "");
	if (nextYaml === block.rawYaml) {
		return { changed: false };
	}

	// Verify resulting YAML still parses cleanly before writing
	try {
		const parsed = Bun.YAML.parse(nextYaml) as Record<string, unknown> | null;
		const actual = parsed?.["disable-model-invocation"] === true;
		if (actual !== disable) {
			return { changed: false, skippedReason: "Frontmatter round-trip verification failed" };
		}
	} catch (err) {
		return {
			changed: false,
			skippedReason: `Frontmatter YAML validation failed: ${err instanceof Error ? err.message : String(err)}`,
		};
	}

	const nextContent = content.slice(0, block.yamlStart) + nextYaml + content.slice(block.yamlEnd);
	writeFileAtomically(skill.filePath, nextContent);
	return { changed: true };
}

function writeFileAtomically(targetPath: string, content: string): void {
	const dir = path.dirname(targetPath);
	const tmpPath = path.join(dir, `.${path.basename(targetPath)}.${process.pid}.${Date.now()}.tmp`);
	fs.writeFileSync(tmpPath, content, "utf8");
	fs.renameSync(tmpPath, targetPath);
}
