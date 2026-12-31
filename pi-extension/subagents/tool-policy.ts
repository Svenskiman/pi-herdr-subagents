import { readFileSync, writeFileSync } from "node:fs";

const VERSION = 2;

export interface PiToolPolicy {
  denyTools: string[];
  toolAllowlist: string | null;
  /** Named agent the session was spawned as; restored on resume. Optional for older records. */
  agent?: string;
  globalContext?: boolean;
  inheritSkills?: boolean;
  /** Skills explicitly supplied to the original launch, when inheritance was disabled. */
  skills?: string;
  /** System prompt file written for the original launch, when one was used. */
  systemPromptPath?: string;
  systemPromptMode?: "replace" | "append";
  model?: string;
  thinking?: string;
  /** Working directory used by the original child process. */
  cwd?: string;
}

function validToolName(value: unknown): value is string {
  return typeof value === "string" && value.length > 0 && value.trim() === value && !value.includes(",");
}

export function piDenyToolsAssignment(
  denyTools: Iterable<string>,
  shellQuote: (value: string) => string,
): string {
  return `PI_DENY_TOOLS=${shellQuote([...denyTools].join(","))}`;
}

export function writePiToolPolicy(sessionPath: string, policy: PiToolPolicy): void {
  const recordPath = `${sessionPath}.tool-policy.json`;
  const body = JSON.stringify({ version: VERSION, sessionPath, ...policy });
  try {
    writeFileSync(recordPath, body, { encoding: "utf8", mode: 0o600, flag: "wx" });
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    throw new Error(`Could not save the Pi tool policy for ${sessionPath}: ${detail}`);
  }
}

export function readPiToolPolicy(sessionPath: string): PiToolPolicy {
  const recordPath = `${sessionPath}.tool-policy.json`;
  let record: {
    version?: unknown;
    sessionPath?: unknown;
    denyTools?: unknown;
    toolAllowlist?: unknown;
    agent?: unknown;
    globalContext?: unknown;
    inheritSkills?: unknown;
    skills?: unknown;
    systemPromptPath?: unknown;
    systemPromptMode?: unknown;
    model?: unknown;
    thinking?: unknown;
    cwd?: unknown;
  } | null;
  try {
    record = JSON.parse(readFileSync(recordPath, "utf8"));
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT") {
      throw new Error(`No saved tool policy for ${sessionPath}. Spawn a new helper with the intended restrictions.`);
    }
    const detail = error instanceof Error ? error.message : String(error);
    throw new Error(`Could not read the Pi tool policy ${recordPath}: ${detail}`);
  }
  const denyTools = record?.denyTools;
  const toolAllowlist = record?.toolAllowlist;
  if (record?.version !== VERSION || record.sessionPath !== sessionPath
    || !Array.isArray(denyTools) || !denyTools.every(validToolName)
    || (toolAllowlist !== null && (typeof toolAllowlist !== "string" || !toolAllowlist.split(",").every(validToolName)))
    || (record.globalContext !== undefined && typeof record.globalContext !== "boolean")
    || (record.inheritSkills !== undefined && typeof record.inheritSkills !== "boolean")
    || (record.skills !== undefined && typeof record.skills !== "string")
    || (record.systemPromptPath !== undefined && typeof record.systemPromptPath !== "string")
    || (record.systemPromptMode !== undefined && record.systemPromptMode !== "replace" && record.systemPromptMode !== "append")
    || (record.model !== undefined && typeof record.model !== "string")
    || (record.thinking !== undefined && typeof record.thinking !== "string")
    || (record.cwd !== undefined && typeof record.cwd !== "string")) {
    throw new Error(`Invalid or unsupported Pi tool policy for ${sessionPath}. Spawn a new helper with the intended restrictions.`);
  }
  const agent = typeof record.agent === "string" && record.agent.trim() ? record.agent.trim() : undefined;
  return {
    denyTools,
    toolAllowlist,
    ...(agent ? { agent } : {}),
    ...(typeof record.globalContext === "boolean" ? { globalContext: record.globalContext } : {}),
    ...(typeof record.inheritSkills === "boolean" ? { inheritSkills: record.inheritSkills } : {}),
    ...(typeof record.skills === "string" ? { skills: record.skills } : {}),
    ...(typeof record.systemPromptPath === "string" ? { systemPromptPath: record.systemPromptPath } : {}),
    ...(record.systemPromptMode === "replace" || record.systemPromptMode === "append"
      ? { systemPromptMode: record.systemPromptMode }
      : {}),
    ...(typeof record.model === "string" ? { model: record.model } : {}),
    ...(typeof record.thinking === "string" ? { thinking: record.thinking } : {}),
    ...(typeof record.cwd === "string" ? { cwd: record.cwd } : {}),
  };
}
