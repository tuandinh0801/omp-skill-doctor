import { afterEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { readManualSkillsFromConfig } from "../extensions/lib/config-editor.ts";
import type { SkillDescriptor } from "../extensions/lib/types.ts";
import { createSkillDoctorExtension } from "../extensions/skill-doctor.ts";

const tmpDirs: string[] = [];

function makeTmpDir(): string {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "omp-skill-doctor-e2e-"));
	tmpDirs.push(dir);
	return dir;
}

afterEach(() => {
	while (tmpDirs.length > 0) {
		fs.rmSync(tmpDirs.pop()!, { recursive: true, force: true });
	}
});

describe("skill-doctor extension entrypoint", () => {
	test("tracks live tool_result & message_end, reports usage, and applies skills.manualSkills + hideSkill", async () => {
		const dir = makeTmpDir();
		const agentDir = path.join(dir, "agent");
		const sessionsDir = path.join(agentDir, "sessions");
		const configPath = path.join(agentDir, "config.yml");
		fs.mkdirSync(sessionsDir, { recursive: true });
		fs.writeFileSync(configPath, "setupVersion: 3\n", "utf8");

		const makeSkill = (name: string): SkillDescriptor => {
			const sd = path.join(dir, "skills", name);
			fs.mkdirSync(sd, { recursive: true });
			const fp = path.join(sd, "SKILL.md");
			fs.writeFileSync(fp, `---\nname: ${name}\ndescription: Skill ${name} description text\n---\nBody\n`, "utf8");
			return { name, description: `Skill ${name} description text`, filePath: fp, baseDir: sd, source: "agents:user" };
		};

		const skills = [makeSkill("used-auto"), makeSkill("used-manual"), makeSkill("never-used")];

		const handlers = new Map<string, Array<(e: any, c: any) => any>>();
		let commandHandler: ((args: string, ctx: any) => Promise<void> | void) | null = null;

		const mockPi = {
			on(event: string, handler: (e: any, c: any) => any) {
				const list = handlers.get(event) ?? [];
				list.push(handler);
				handlers.set(event, list);
			},
			registerCommand(name: string, opts: { handler: (args: string, ctx: any) => Promise<void> | void }) {
				if (name === "skill-doctor") commandHandler = opts.handler;
			},
		};

		const ext = createSkillDoctorExtension({ paths: { agentDir, configPath, sessionsDir } });
		ext(mockPi);
		expect(commandHandler).toBeTruthy();

		const notifications: string[] = [];
		const hiddenCalled: string[] = [];
		const unhiddenCalled: string[] = [];
		const ctx = {
			cwd: dir,
			hasUI: false,
			skills,
			ui: {
				notify: (msg: string) => notifications.push(msg),
			},
			hideSkill: async (name: string) => {
				hiddenCalled.push(name);
			},
			unhideSkill: async (name: string) => {
				unhiddenCalled.push(name);
			},
		};

		// Simulate live auto read of `used-auto`
		for (const h of handlers.get("tool_result") ?? []) {
			h({ toolName: "read", isError: false, input: { path: "skill://used-auto" } }, ctx);
		}
		// Simulate live manual `/skill:used-manual`
		for (const h of handlers.get("message_end") ?? []) {
			h({ message: { customType: "skill-prompt", details: { name: "used-manual" } } }, ctx);
		}

		// Run `/skill-doctor report`
		await commandHandler!("report", ctx);
		expect(notifications.at(-1)).toContain("Cleanup candidates: 2 recommended (1 never used, 1 manual-only used)");

		// Run `/skill-doctor apply --dry-run` (does not modify config)
		await commandHandler!("apply --dry-run", ctx);
		expect(notifications.at(-1)).toContain("[Dry run] Would mark 2 skills manual-only");
		expect(readManualSkillsFromConfig(configPath)).toEqual([]);

		// Run `/skill-doctor apply`
		await commandHandler!("apply", ctx);
		expect(readManualSkillsFromConfig(configPath).sort()).toEqual(["never-used", "used-manual"]);
		expect(hiddenCalled.sort()).toEqual(["never-used", "used-manual"]);

		// Re-enable one skill
		await commandHandler!("enable used-manual", ctx);
		expect(readManualSkillsFromConfig(configPath)).toEqual(["never-used"]);
		expect(unhiddenCalled).toEqual(["used-manual"]);
	});
});
