import * as fs from "node:fs";
import * as path from "node:path";
import type {
	AggregatedSkillUsage,
	LivePendingEvent,
	PerFileSkillCount,
	SkillUsageStoreData,
} from "./types.ts";

export function createEmptyUsageStore(): SkillUsageStoreData {
	return {
		version: 1,
		updatedAt: Date.now(),
		files: {},
		ephemeral: {},
		pendingLive: [],
	};
}

export function loadUsageStore(storePath: string): SkillUsageStoreData {
	try {
		if (!fs.existsSync(storePath)) return createEmptyUsageStore();
		const raw = fs.readFileSync(storePath, "utf8");
		const parsed = JSON.parse(raw) as Partial<SkillUsageStoreData>;
		if (parsed && parsed.version === 1 && typeof parsed.files === "object" && parsed.files !== null) {
			return {
				version: 1,
				updatedAt: typeof parsed.updatedAt === "number" ? parsed.updatedAt : Date.now(),
				files: parsed.files,
				ephemeral:
					typeof parsed.ephemeral === "object" && parsed.ephemeral !== null ? parsed.ephemeral : {},
				pendingLive: Array.isArray(parsed.pendingLive) ? parsed.pendingLive : [],
			};
		}
	} catch {
		// Corrupted or unreadable store; rebuild cleanly on next sync.
	}
	return createEmptyUsageStore();
}

export function saveUsageStore(storePath: string, data: SkillUsageStoreData): void {
	const dir = path.dirname(storePath);
	fs.mkdirSync(dir, { recursive: true });
	const tmpPath = path.join(
		dir,
		`.${path.basename(storePath)}.${process.pid}.${Date.now()}.tmp`,
	);
	data.updatedAt = Date.now();
	fs.writeFileSync(tmpPath, JSON.stringify(data), "utf8");
	fs.renameSync(tmpPath, storePath);
}

export function bumpSkillCount(
	bucket: Record<string, PerFileSkillCount>,
	skillName: string,
	kind: "auto" | "manual",
	timestamp: number,
): void {
	const existing = bucket[skillName];
	if (!existing) {
		bucket[skillName] = {
			autoCount: kind === "auto" ? 1 : 0,
			manualCount: kind === "manual" ? 1 : 0,
			lastUsedAt: timestamp,
			lastAutoAt: kind === "auto" ? timestamp : undefined,
			lastManualAt: kind === "manual" ? timestamp : undefined,
		};
		return;
	}
	if (kind === "auto") {
		existing.autoCount += 1;
		existing.lastAutoAt = Math.max(existing.lastAutoAt ?? 0, timestamp);
	} else {
		existing.manualCount += 1;
		existing.lastManualAt = Math.max(existing.lastManualAt ?? 0, timestamp);
	}
	existing.lastUsedAt = Math.max(existing.lastUsedAt, timestamp);
}

export function recordLiveSkillEvent(
	store: SkillUsageStoreData,
	event: LivePendingEvent,
): void {
	if (!event.skillName) return;
	if (!event.sessionKey || event.sessionKey === "ephemeral") {
		bumpSkillCount(store.ephemeral, event.skillName, event.kind, event.timestamp);
		return;
	}
	store.pendingLive.push(event);
	// Cap pending queue to prevent unbounded growth if sessionsDir is unavailable
	if (store.pendingLive.length > 2000) {
		store.pendingLive = store.pendingLive.slice(-2000);
	}
}

export function aggregateUsage(store: SkillUsageStoreData): Map<string, AggregatedSkillUsage> {
	const out = new Map<string, AggregatedSkillUsage>();

	const ensure = (skillName: string): AggregatedSkillUsage => {
		let entry = out.get(skillName);
		if (!entry) {
			entry = {
				skillName,
				autoCount: 0,
				manualCount: 0,
				totalCount: 0,
				sessionCount: 0,
				lastUsedAt: null,
				lastAutoAt: null,
				lastManualAt: null,
			};
			out.set(skillName, entry);
		}
		return entry;
	};

	const mergeCounts = (
		skillName: string,
		counts: PerFileSkillCount,
		incrementSession: boolean,
	) => {
		const agg = ensure(skillName);
		agg.autoCount += counts.autoCount;
		agg.manualCount += counts.manualCount;
		agg.totalCount += counts.autoCount + counts.manualCount;
		if (incrementSession && counts.autoCount + counts.manualCount > 0) {
			agg.sessionCount += 1;
		}
		if (counts.lastUsedAt > 0) {
			agg.lastUsedAt = agg.lastUsedAt === null ? counts.lastUsedAt : Math.max(agg.lastUsedAt, counts.lastUsedAt);
		}
		if (counts.lastAutoAt && counts.lastAutoAt > 0) {
			agg.lastAutoAt = agg.lastAutoAt === null ? counts.lastAutoAt : Math.max(agg.lastAutoAt, counts.lastAutoAt);
		}
		if (counts.lastManualAt && counts.lastManualAt > 0) {
			agg.lastManualAt =
				agg.lastManualAt === null ? counts.lastManualAt : Math.max(agg.lastManualAt, counts.lastManualAt);
		}
	};

	for (const fileRecord of Object.values(store.files)) {
		if (!fileRecord?.skills) continue;
		for (const [skillName, counts] of Object.entries(fileRecord.skills)) {
			mergeCounts(skillName, counts, true);
		}
	}

	for (const [skillName, counts] of Object.entries(store.ephemeral)) {
		mergeCounts(skillName, counts, true);
	}

	// Overlay un-flushed live events that have not yet been absorbed into scanned files
	const pendingSessionSeen = new Set<string>();
	for (const ev of store.pendingLive) {
		const scanned = store.files[ev.sessionKey];
		if (scanned && scanned.mtimeMs >= ev.timestamp) {
			continue;
		}
		const sessionPairKey = `${ev.sessionKey}\0${ev.skillName}`;
		const isNewInSession = !pendingSessionSeen.has(sessionPairKey) && !(scanned?.skills?.[ev.skillName]);
		pendingSessionSeen.add(sessionPairKey);
		mergeCounts(
			ev.skillName,
			{
				autoCount: ev.kind === "auto" ? 1 : 0,
				manualCount: ev.kind === "manual" ? 1 : 0,
				lastUsedAt: ev.timestamp,
				lastAutoAt: ev.kind === "auto" ? ev.timestamp : undefined,
				lastManualAt: ev.kind === "manual" ? ev.timestamp : undefined,
			},
			isNewInSession,
		);
	}

	return out;
}
