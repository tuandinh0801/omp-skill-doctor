import { afterEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import {
	buildSkillLookupIndex,
	extractEventsFromJsonlChunk,
	resolveSkillNameFromReadPath,
	syncSessionsIntoStore,
} from "../extensions/lib/session-scanner.ts";
import type { SkillDescriptor } from "../extensions/lib/types.ts";
import {
	aggregateUsage,
	createEmptyUsageStore,
	loadUsageStore,
	recordLiveSkillEvent,
	saveUsageStore,
} from "../extensions/lib/usage-store.ts";

const tmpDirs: string[] = [];

function makeTmpDir(): string {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "omp-skill-doctor-scan-"));
	tmpDirs.push(dir);
	return dir;
}

afterEach(() => {
	while (tmpDirs.length > 0) {
		const dir = tmpDirs.pop()!;
		fs.rmSync(dir, { recursive: true, force: true });
	}
});

const SAMPLE_SKILLS: SkillDescriptor[] = [
	{
		name: "caveman",
		description: "Plugin caveman",
		filePath: "/Users/test/.omp/plugins/node_modules/caveman/skills/caveman/SKILL.md",
		baseDir: "/Users/test/.omp/plugins/node_modules/caveman/skills/caveman",
		source: "omp-plugins:user",
	},
	{
		name: "agents/caveman",
		description: "User agents caveman",
		filePath: "/Users/test/.agents/skills/caveman/SKILL.md",
		baseDir: "/Users/test/.agents/skills/caveman",
		source: "agents:user",
	},
	{
		name: "humanizer",
		description: "Remove AI slop",
		filePath: "/Users/test/.agents/skills/humanizer/SKILL.md",
		baseDir: "/Users/test/.agents/skills/humanizer",
		source: "agents:user",
	},
];

describe("session-scanner", () => {
	test("resolves skill:// URIs including collision-namespaced skills and subpaths", () => {
		const index = buildSkillLookupIndex(SAMPLE_SKILLS);
		expect(resolveSkillNameFromReadPath("skill://humanizer", index)).toBe("humanizer");
		expect(resolveSkillNameFromReadPath("skill://humanizer/references/guide.md", index)).toBe("humanizer");
		expect(resolveSkillNameFromReadPath("skill://agents/caveman", index)).toBe("agents/caveman");
		expect(resolveSkillNameFromReadPath("skill://agents/caveman/ref.md", index)).toBe("agents/caveman");
		expect(resolveSkillNameFromReadPath("skill://unknown-skill/sub.md", index)).toBe("unknown-skill");
		expect(resolveSkillNameFromReadPath("/Users/test/.agents/skills/caveman/SKILL.md", index)).toBe(
			"agents/caveman",
		);
		expect(resolveSkillNameFromReadPath("/Users/test/project/src/index.ts", index)).toBeNull();
	});

	test("extracts auto toolCall reads and manual skill-prompt entries", () => {
		const index = buildSkillLookupIndex(SAMPLE_SKILLS);
		const lines = [
			JSON.stringify({ type: "session", id: "s1", timestamp: "2026-12-01T10:00:00.000Z" }),
			JSON.stringify({
				type: "custom_message",
				customType: "skill-prompt",
				timestamp: "2026-12-10T12:00:00.000Z",
				details: {
					name: "humanizer",
					path: "/Users/test/.agents/skills/humanizer/SKILL.md",
					richText: [
						"use ",
						{ type: "skill", name: "humanizer", path: "/Users/test/.agents/skills/humanizer/SKILL.md" },
						" and ",
						{ type: "skill", name: "caveman", path: "/Users/test/.agents/skills/caveman/SKILL.md" },
					],
				},
			}),
			JSON.stringify({
				type: "message",
				timestamp: "2026-12-12T15:00:00.000Z",
				message: {
					role: "assistant",
					content: [
						{ type: "text", text: "Reading skill" },
						{ type: "toolCall", name: "read", arguments: { path: "skill://caveman" } },
						{ type: "toolCall", name: "read", arguments: { path: "/tmp/unrelated.txt" } },
					],
				},
			}),
		].join("\n");

		const events = extractEventsFromJsonlChunk(lines, index, 1000);
		expect(events.length).toBe(3);
		expect(events.find(e => e.skillName === "humanizer" && e.kind === "manual")).toBeTruthy();
		expect(events.find(e => e.skillName === "agents/caveman" && e.kind === "manual")).toBeTruthy();
		expect(events.find(e => e.skillName === "caveman" && e.kind === "auto")).toBeTruthy();
	});

	test("incrementally scans appended JSONL without double counting and supersedes pendingLive", () => {
		const dir = makeTmpDir();
		const sessionsDir = path.join(dir, "sessions", "proj-a");
		fs.mkdirSync(sessionsDir, { recursive: true });
		const sessionFile = path.join(sessionsDir, "2026-12-15.jsonl");

		const line1 =
			JSON.stringify({
				type: "message",
				timestamp: "2026-12-15T10:00:00.000Z",
				message: {
					role: "assistant",
					content: [{ type: "toolCall", name: "read", arguments: { path: "skill://humanizer" } }],
				},
			}) + "\n";
		fs.writeFileSync(sessionFile, line1, "utf8");

		const store = createEmptyUsageStore();
		// Record a live event for the same file before scan
		recordLiveSkillEvent(store, {
			sessionKey: sessionFile,
			skillName: "humanizer",
			kind: "auto",
			timestamp: Date.parse("2026-12-15T10:00:00.000Z"),
		});
		// And an ephemeral event that should remain permanent
		recordLiveSkillEvent(store, {
			sessionKey: "ephemeral",
			skillName: "caveman",
			kind: "manual",
			timestamp: Date.parse("2026-12-15T11:00:00.000Z"),
		});

		const stats1 = syncSessionsIntoStore({
			sessionsDir: path.join(dir, "sessions"),
			store,
			knownSkills: SAMPLE_SKILLS,
		});
		expect(stats1.filesScanned).toBe(1);
		expect(stats1.eventsExtracted).toBe(1);

		let agg = aggregateUsage(store);
		expect(agg.get("humanizer")?.autoCount).toBe(1);
		expect(agg.get("humanizer")?.sessionCount).toBe(1);
		expect(agg.get("caveman")?.manualCount).toBe(1);
		expect(store.pendingLive.length).toBe(0);

		// Second scan with no file changes skips file completely
		const stats2 = syncSessionsIntoStore({
			sessionsDir: path.join(dir, "sessions"),
			store,
			knownSkills: SAMPLE_SKILLS,
		});
		expect(stats2.filesScanned).toBe(0);
		expect(stats2.filesSkipped).toBe(1);

		// Append a second line to the same session file
		const line2 =
			JSON.stringify({
				type: "custom_message",
				customType: "skill-prompt",
				timestamp: "2026-12-15T12:00:00.000Z",
				details: { name: "humanizer" },
			}) + "\n";
		fs.appendFileSync(sessionFile, line2, "utf8");

		const stats3 = syncSessionsIntoStore({
			sessionsDir: path.join(dir, "sessions"),
			store,
			knownSkills: SAMPLE_SKILLS,
		});
		expect(stats3.filesScanned).toBe(1);
		expect(stats3.eventsExtracted).toBe(1);

		// Persist & reload store round-trip
		const storePath = path.join(dir, "skill-usage.json");
		saveUsageStore(storePath, store);
		const reloaded = loadUsageStore(storePath);
		agg = aggregateUsage(reloaded);
		expect(agg.get("humanizer")?.autoCount).toBe(1);
		expect(agg.get("humanizer")?.manualCount).toBe(1);
		expect(agg.get("humanizer")?.totalCount).toBe(2);
		expect(agg.get("humanizer")?.sessionCount).toBe(1);
	});
});
