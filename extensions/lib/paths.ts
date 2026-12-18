import * as os from "node:os";
import * as path from "node:path";

export interface OmpPaths {
	agentDir: string;
	configPath: string;
	sessionsDir: string;
	usageStorePath: string;
}

/**
 * Resolve OMP's agent data directory, honoring OMP_AGENT_DIR / PI_CODING_AGENT_DIR overrides
 * used by OMP and tests, defaulting to ~/.omp/agent.
 */
export function resolveOmpPaths(overrides?: Partial<OmpPaths>): OmpPaths {
	const envAgentDir =
		process.env.OMP_AGENT_DIR?.trim() ||
		process.env.PI_CODING_AGENT_DIR?.trim();
	const agentDir = overrides?.agentDir
		? path.resolve(overrides.agentDir)
		: envAgentDir
			? path.resolve(envAgentDir)
			: path.join(os.homedir(), ".omp", "agent");

	return {
		agentDir,
		configPath: overrides?.configPath ?? path.join(agentDir, "config.yml"),
		sessionsDir: overrides?.sessionsDir ?? path.join(agentDir, "sessions"),
		usageStorePath: overrides?.usageStorePath ?? path.join(agentDir, "skill-usage.json"),
	};
}

/**
 * Validate a skill name before writing it to YAML config or SKILL.md frontmatter.
 * Rejects control chars, quotes, backslashes, and YAML/shell-injection metacharacters.
 */
export function isSafeSkillName(name: string): boolean {
	if (!name || name.length > 200) return false;
	if (name.trim() !== name) return false;
	// Disallow ASCII control characters, quotes, backslashes, brackets, braces, newlines, colon+space
	if (/[\x00-\x1f\x7f"'\\`[\]{}$<>|;&\r\n]/.test(name)) return false;
	if (name.includes(": ")) return false;
	if (name.startsWith("-") || name.startsWith("#")) return false;
	return true;
}
