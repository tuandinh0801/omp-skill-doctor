import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { ScanStats, SkillDescriptor, SkillUsageStoreData } from "./types.ts";
import { bumpSkillCount } from "./usage-store.ts";

export interface ExtractedSkillEvent {
	skillName: string;
	kind: "auto" | "manual";
	timestamp: number;
}

export interface SkillLookupIndex {
	byPath: Map<string, string>;
	namesByLengthDesc: string[];
	exactNames: Set<string>;
}

function normalizePath(p: string): string {
	let expanded = p.trim();
	if (expanded === "~") {
		expanded = os.homedir();
	} else if (expanded.startsWith("~/")) {
		expanded = path.join(os.homedir(), expanded.slice(2));
	}
	return path.resolve(expanded);
}

export function buildSkillLookupIndex(knownSkills: readonly SkillDescriptor[]): SkillLookupIndex {
	const byPath = new Map<string, string>();
	const exactNames = new Set<string>();
	for (const skill of knownSkills) {
		exactNames.add(skill.name);
		if (skill.filePath) {
			byPath.set(normalizePath(skill.filePath), skill.name);
		}
	}
	const namesByLengthDesc = [...exactNames].sort((a, b) => b.length - a.length);
	return { byPath, namesByLengthDesc, exactNames };
}

/**
 * Resolve a skill name from a `read` tool path argument (`skill://<name>[/...]` or direct `.../SKILL.md`).
 */
export function resolveSkillNameFromReadPath(
	rawPath: unknown,
	index: SkillLookupIndex,
): string | null {
	if (typeof rawPath !== "string") return null;
	const trimmed = rawPath.trim();
	if (!trimmed) return null;

	if (trimmed.startsWith("skill://")) {
		const rest = trimmed.slice("skill://".length).replace(/^\/+/, "");
		if (!rest) return null;
		// Strip optional query/fragment or line suffixes
		const clean = rest.split(/[?#]/)[0] ?? "";
		if (!clean) return null;

		// Longest known skill name match first (handles collision-namespaced skills like "agents/caveman")
		for (const knownName of index.namesByLengthDesc) {
			if (clean === knownName || clean.startsWith(`${knownName}/`)) {
				return knownName;
			}
		}

		// Fallback: first path segment
		const firstSeg = clean.split("/")[0]?.trim();
		return firstSeg || null;
	}

	// Direct read of a SKILL.md file path
	if (trimmed.endsWith("/SKILL.md") || trimmed.endsWith("\\SKILL.md") || trimmed === "SKILL.md") {
		try {
			const normalized = normalizePath(trimmed);
			const matched = index.byPath.get(normalized);
			if (matched) return matched;
			const parentDir = path.basename(path.dirname(normalized));
			if (parentDir && parentDir !== "." && parentDir !== "/") {
				return parentDir;
			}
		} catch {
			return null;
		}
	}

	return null;
}

/**
 * Extract canonical skill name(s) from a `skill-prompt` custom_message entry.
 */
export function resolveSkillNamesFromSkillPrompt(
	details: unknown,
	index: SkillLookupIndex,
): string[] {
	if (!details || typeof details !== "object") return [];
	const d = details as {
		name?: unknown;
		path?: unknown;
		richText?: unknown;
	};
	const found = new Set<string>();

	const resolveOne = (name: unknown, filePath: unknown) => {
		if (typeof filePath === "string" && filePath.trim()) {
			try {
				const mapped = index.byPath.get(normalizePath(filePath));
				if (mapped) {
					found.add(mapped);
					return;
				}
			} catch {
				// Fall back to name below
			}
		}
		if (typeof name === "string" && name.trim()) {
			found.add(name.trim());
		}
	};

	if (Array.isArray(d.richText)) {
		for (const item of d.richText) {
			if (item && typeof item === "object" && (item as { type?: unknown }).type === "skill") {
				const s = item as { name?: unknown; path?: unknown };
				resolveOne(s.name, s.path);
			}
		}
	}

	if (found.size === 0) {
		resolveOne(d.name, d.path);
	}

	return [...found];
}

function parseTimestamp(value: unknown, fallbackMs: number): number {
	if (typeof value === "number" && Number.isFinite(value) && value > 0) {
		return value;
	}
	if (typeof value === "string" && value.trim()) {
		const ms = Date.parse(value);
		if (Number.isFinite(ms) && ms > 0) return ms;
	}
	return fallbackMs;
}

/**
 * Parse a newline-delimited JSONL chunk and extract auto (`read` of `skill://` or `SKILL.md`)
 * and manual (`skill-prompt`) skill invocation events.
 * Uses fast substring pre-filtering so non-skill lines skip JSON.parse completely.
 */
export function extractEventsFromJsonlChunk(
	chunk: string,
	index: SkillLookupIndex,
	fallbackTimestampMs: number,
): ExtractedSkillEvent[] {
	const events: ExtractedSkillEvent[] = [];
	if (!chunk) return events;

	const lines = chunk.split("\n");
	for (const line of lines) {
		if (!line) continue;
		const hasSkillUri = line.includes("skill://");
		const hasSkillPrompt = line.includes("skill-prompt");
		const hasSkillMd = line.includes("SKILL.md");
		if (!hasSkillUri && !hasSkillPrompt && !hasSkillMd) continue;

		let entry: Record<string, unknown>;
		try {
			entry = JSON.parse(line) as Record<string, unknown>;
		} catch {
			continue;
		}
		if (!entry || typeof entry !== "object") continue;

		const ts = parseTimestamp(entry.timestamp, fallbackTimestampMs);

		// 1. Manual user invocation: /skill:<name>
		if (entry.type === "custom_message" && entry.customType === "skill-prompt") {
			const names = resolveSkillNamesFromSkillPrompt(entry.details, index);
			for (const skillName of names) {
				events.push({ skillName, kind: "manual", timestamp: ts });
			}
			continue;
		}

		// 2. Model auto-invocation: assistant message toolCall to `read`
		if (entry.type === "message" && entry.message && typeof entry.message === "object") {
			const msg = entry.message as { role?: unknown; content?: unknown; timestamp?: unknown };
			if (msg.role === "assistant" && Array.isArray(msg.content)) {
				const msgTs = parseTimestamp(msg.timestamp, ts);
				for (const block of msg.content) {
					if (!block || typeof block !== "object") continue;
					const b = block as { type?: unknown; name?: unknown; arguments?: Record<string, unknown> };
					if (b.type === "toolCall" && b.name === "read" && b.arguments && typeof b.arguments === "object") {
						const rawPath = b.arguments.path ?? b.arguments.file_path;
						const skillName = resolveSkillNameFromReadPath(rawPath, index);
						if (skillName) {
							events.push({ skillName, kind: "auto", timestamp: msgTs });
						}
					}
				}
			}
		}
	}

	return events;
}

function collectJsonlFiles(dir: string, out: string[]): void {
	let entries: fs.Dirent[];
	try {
		entries = fs.readdirSync(dir, { withFileTypes: true });
	} catch {
		return;
	}
	for (const entry of entries) {
		const full = path.join(dir, entry.name);
		if (entry.isDirectory()) {
			collectJsonlFiles(full, out);
		} else if (entry.isFile() && entry.name.endsWith(".jsonl")) {
			out.push(full);
		}
	}
}

function readCompleteLinesSlice(filePath: string, startOffset: number, fileSize: number): {
	text: string;
	nextOffset: number;
} {
	const toRead = fileSize - startOffset;
	if (toRead <= 0) return { text: "", nextOffset: startOffset };

	const fd = fs.openSync(filePath, "r");
	try {
		const buf = Buffer.allocUnsafe(toRead);
		const bytesRead = fs.readSync(fd, buf, 0, toRead, startOffset);
		if (bytesRead <= 0) return { text: "", nextOffset: startOffset };

		const slice = buf.subarray(0, bytesRead);
		const lastNewline = slice.lastIndexOf(0x0a); // '\n'
		if (lastNewline === -1) {
			// If entire file has no trailing newline (small or single-line complete file), parse only if it looks like complete JSON
			const candidate = slice.toString("utf8").trim();
			if (candidate.startsWith("{") && candidate.endsWith("}")) {
				return { text: candidate, nextOffset: startOffset + bytesRead };
			}
			return { text: "", nextOffset: startOffset };
		}

		const completeBytes = lastNewline + 1;
		return {
			text: slice.subarray(0, completeBytes).toString("utf8"),
			nextOffset: startOffset + completeBytes,
		};
	} finally {
		fs.closeSync(fd);
	}
}

export interface SyncSessionsOptions {
	sessionsDir: string;
	store: SkillUsageStoreData;
	knownSkills: readonly SkillDescriptor[];
	fullRescan?: boolean;
}

/**
 * Incrementally scan `~/.omp/agent/sessions/**\/*.jsonl` into `store` with byte-offset tracking.
 */
export function syncSessionsIntoStore(options: SyncSessionsOptions): ScanStats {
	const startedAt = Date.now();
	const { sessionsDir, store, knownSkills, fullRescan = false } = options;

	if (fullRescan) {
		store.files = {};
	}

	const allFiles: string[] = [];
	if (fs.existsSync(sessionsDir)) {
		collectJsonlFiles(sessionsDir, allFiles);
	}

	const existingFileSet = new Set(allFiles);
	// Prune deleted files from index
	for (const indexedPath of Object.keys(store.files)) {
		if (!existingFileSet.has(indexedPath)) {
			delete store.files[indexedPath];
		}
	}

	const index = buildSkillLookupIndex(knownSkills);
	let filesScanned = 0;
	let filesSkipped = 0;
	let eventsExtracted = 0;

	for (const filePath of allFiles) {
		let stat: fs.Stats;
		try {
			stat = fs.statSync(filePath);
		} catch {
			filesSkipped += 1;
			continue;
		}

		const prev = store.files[filePath];
		if (!fullRescan && prev && prev.size === stat.size && prev.mtimeMs === stat.mtimeMs) {
			filesSkipped += 1;
			continue;
		}

		const reset = !prev || stat.size < prev.offset || fullRescan;
		const startOffset = reset ? 0 : prev.offset;
		const skillsBucket = reset ? {} : { ...prev.skills };

		try {
			const { text, nextOffset } = readCompleteLinesSlice(filePath, startOffset, stat.size);
			if (text) {
				const events = extractEventsFromJsonlChunk(text, index, stat.mtimeMs);
				for (const ev of events) {
					bumpSkillCount(skillsBucket, ev.skillName, ev.kind, ev.timestamp);
					eventsExtracted += 1;
				}
			}

			store.files[filePath] = {
				offset: nextOffset,
				mtimeMs: stat.mtimeMs,
				size: stat.size,
				skills: skillsBucket,
			};
			filesScanned += 1;
		} catch {
			filesSkipped += 1;
		}
	}

	// Clean out pendingLive entries now superseded by scanned JSONL files
	if (store.pendingLive.length > 0) {
		store.pendingLive = store.pendingLive.filter(ev => {
			const scanned = store.files[ev.sessionKey];
			return !(scanned && scanned.mtimeMs >= ev.timestamp);
		});
	}

	return {
		filesTotal: allFiles.length,
		filesScanned,
		filesSkipped,
		eventsExtracted,
		durationMs: Date.now() - startedAt,
	};
}
