import { existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { homedir } from "node:os";
import type {
  HarnessDriver,
  SubagentLaunchContext,
  BuiltHarnessCommand,
} from "../types.ts";
import type { ResolvedRuntimePlan } from "../../runtime-routing.ts";
import { piDenyToolsAssignment } from "../../tool-policy.ts";
import { getSubagentActivityFile } from "../../activity.ts";

const SUBAGENT_CONTROL_TOOLS = ["caller_ping", "subagent_done"] as const;
const PROJECT_CONTEXT_FILES = ["AGENTS.override.md", "AGENTS.md", "CLAUDE.md"] as const;

function canonicalPath(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    return resolve(path);
  }
}

export function buildPiProjectContextArgs(params: {
  id: string;
  cwd: string;
  artifactDir: string;
  agentDir?: string;
  shellQuote: (s: string) => string;
}): string[] {
  const agentDir = canonicalPath(
    params.agentDir ?? process.env.PI_CODING_AGENT_DIR ?? join(homedir(), ".pi", "agent"),
  );
  const files: Array<{ path: string; content: string }> = [];
  let directory = resolve(params.cwd);

  while (true) {
    // Skip only the agent directory itself; project directories below it still count.
    if (canonicalPath(directory) !== agentDir) {
      for (const name of PROJECT_CONTEXT_FILES) {
        const path = join(directory, name);
        if (existsSync(path)) {
          files.push({ path, content: readFileSync(path, "utf8") });
          break;
        }
      }
    }

    const parent = dirname(directory);
    if (parent === directory) break;
    directory = parent;
  }

  if (files.length === 0) return [];
  files.reverse();
  const contextPath = join(params.artifactDir, "context", `${params.id}-project-context.md`);
  mkdirSync(dirname(contextPath), { recursive: true });
  const content = files
    .map(({ path, content }) => `## ${path}\n\n${content}`)
    .join("\n\n");
  writeFileSync(contextPath, content, "utf8");
  return ["--append-system-prompt", params.shellQuote(contextPath)];
}

export function buildSubagentToolAllowlist(effectiveTools?: string): string | null {
  const requested = (effectiveTools ?? "")
    .split(",")
    .map((tool) => tool.trim())
    .filter(Boolean);

  if (requested.length === 0) return null;

  const allow = new Set(requested);
  for (const tool of SUBAGENT_CONTROL_TOOLS) {
    allow.add(tool);
  }

  return [...allow].join(",");
}

export function buildPiPromptArgs(params: {
  effectiveSkills?: string;
  taskDelivery: "direct" | "artifact";
  taskArg: string;
}): string[] {
  const skillPrompts = (params.effectiveSkills ?? "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean)
    .map((skill) => `/skill:${skill}`);

  const needsSeparator = params.taskDelivery === "artifact" && skillPrompts.length > 0;

  return [
    ...(needsSeparator ? [""] : []),
    ...skillPrompts,
    params.taskArg,
  ];
}

export function buildPiSessionArgs(
  sessionPath: string,
  subagentsDir: string,
  toolAllowlist: string | null,
  shellQuote: (s: string) => string,
): string[] {
  const parts = ["pi", "--session", shellQuote(sessionPath), "-e", shellQuote(join(subagentsDir, "subagent-done.ts"))];
  if (toolAllowlist !== null) parts.push("--tools", shellQuote(toolAllowlist));
  return parts;
}

export class PiHarnessDriver implements HarnessDriver {
  readonly id = "pi";
  readonly name = "Pi";
  readonly hasActivitySnapshots = true;
  readonly supportsTurnInterrupt = true;

  formatModel(runtimePlan: Pick<ResolvedRuntimePlan, "model" | "modelId" | "provider">): string {
    return runtimePlan.model;
  }

  buildCommand(context: SubagentLaunchContext): BuiltHarnessCommand {
    const {
      params,
      agentDefs,
      runtimePlan,
      effectiveModel,
      effectiveThinking,
      artifactDir,
      subagentSessionFile,
      parentSessionId,
      childCwd,
      effectiveCwd,
      localAgentDir,
      effectiveAutoExit,
      taskDelivery,
      denySet,
      identity,
      identityInSystemPrompt,
      systemPromptMode,
      roleBlock,
      modeHint,
      summaryInstruction,
      subagentsDir,
      shellQuote,
    } = context;

    const toolAllowlist = buildSubagentToolAllowlist(params.tools ?? agentDefs?.tools);
    const effectiveSkills = params.skills ?? agentDefs?.skills;
    const parts = buildPiSessionArgs(subagentSessionFile, subagentsDir, toolAllowlist, shellQuote);
    parts.push("--name", shellQuote(params.name.trim() || "subagent"));

    if (effectiveModel) {
      parts.push("--model", shellQuote(effectiveModel));
    }
    if (effectiveThinking) {
      parts.push("--thinking", shellQuote(effectiveThinking));
    }

    if (agentDefs?.globalContext === false) {
      parts.push("--no-context-files");
      parts.push(...buildPiProjectContextArgs({
        id: params.id,
        cwd: childCwd ?? effectiveCwd ?? process.cwd(),
        artifactDir,
        agentDir: localAgentDir && existsSync(localAgentDir) ? localAgentDir : undefined,
        shellQuote,
      }));
    }
    if (agentDefs?.inheritSkills === false && !effectiveSkills?.trim()) {
      parts.push("--no-skills");
    }

    const directPrompt = taskDelivery === "direct" && params.systemPrompt?.trim();
    let writtenSystemPrompt: { path: string; mode: "replace" | "append" } | undefined;
    if (identity && (identityInSystemPrompt || directPrompt)) {
      const mode = systemPromptMode === "replace" ? "replace" : "append";
      const flag = mode === "replace" ? "--system-prompt" : "--append-system-prompt";
      const spTimestamp = new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19);
      const spSafeName = params.name
        .toLowerCase()
        .replace(/[^a-z0-9\s-]/g, "")
        .replace(/\s+/g, "-")
        .replace(/-+/g, "-")
        .replace(/^-|-$/g, "");
      const syspromptPath = join(artifactDir, `context/${spSafeName || "subagent"}-sysprompt-${spTimestamp}-${params.id}.md`);
      mkdirSync(dirname(syspromptPath), { recursive: true });
      writeFileSync(syspromptPath, identity, "utf8");
      writtenSystemPrompt = { path: syspromptPath, mode };
      parts.push(flag, shellQuote(syspromptPath));
    }

    const envParts: string[] = [];
    if (localAgentDir && existsSync(localAgentDir)) {
      envParts.push(`PI_CODING_AGENT_DIR=${shellQuote(localAgentDir)}`);
    } else if (process.env.PI_CODING_AGENT_DIR) {
      envParts.push(`PI_CODING_AGENT_DIR=${shellQuote(process.env.PI_CODING_AGENT_DIR)}`);
    }

    envParts.push(piDenyToolsAssignment(denySet ?? [], shellQuote));
    if (parentSessionId) {
      envParts.push(`PI_SUBAGENT_PARENT_SESSION=${shellQuote(parentSessionId)}`);
    }
    envParts.push(`PI_SUBAGENT_NAME=${shellQuote(params.name)}`);
    if (params.agent) {
      envParts.push(`PI_SUBAGENT_AGENT=${shellQuote(params.agent)}`);
    }
    if (effectiveAutoExit) {
      envParts.push("PI_SUBAGENT_AUTO_EXIT=1");
    }
    envParts.push(`PI_SUBAGENT_SESSION=${shellQuote(subagentSessionFile)}`);
    envParts.push(`PI_SUBAGENT_ID=${shellQuote(params.id)}`);
    // Must match the path the parent watches, or lifecycle never sees activity.
    const activityFile = getSubagentActivityFile(artifactDir, params.id);
    envParts.push(`PI_SUBAGENT_ACTIVITY_FILE=${shellQuote(activityFile)}`);

    const fullTask = taskDelivery === "direct"
      ? params.task
      : `${roleBlock ?? ""}\n\n${modeHint ?? ""}\n\n${params.task}\n\n${summaryInstruction ?? ""}`;

    let taskArg: string;
    if (taskDelivery === "direct") {
      taskArg = fullTask;
    } else {
      const timestamp = new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19);
      const safeName = params.name
        .toLowerCase()
        .replace(/[^a-z0-9\s-]/g, "")
        .replace(/\s+/g, "-")
        .replace(/-+/g, "-")
        .replace(/^-|-$/g, "");
      const artifactName = `context/${safeName || "subagent"}-${timestamp}.md`;
      const artifactPath = join(artifactDir, artifactName);
      mkdirSync(dirname(artifactPath), { recursive: true });
      writeFileSync(artifactPath, fullTask, "utf8");
      taskArg = `@${artifactPath}`;
    }

    const promptArgs = buildPiPromptArgs({
      effectiveSkills,
      taskDelivery,
      taskArg,
    });
    for (const promptArg of promptArgs) {
      parts.push(shellQuote(promptArg));
    }

    const envPrefix = envParts.length > 0 ? `${envParts.join(" ")} ` : "";
    const cdPrefix = effectiveCwd ? `cd ${shellQuote(effectiveCwd)} && ` : "";
    const command = `${cdPrefix}${envPrefix}${parts.join(" ")}; echo '__SUBAGENT_DONE_'$?'__'`;

    return {
      command,
      piToolPolicy: {
        denyTools: [...(denySet ?? [])],
        toolAllowlist,
        ...(agentDefs?.globalContext === false ? { globalContext: false } : {}),
        ...(agentDefs?.inheritSkills === false ? { inheritSkills: false } : {}),
        ...(agentDefs?.inheritSkills === false && effectiveSkills != null ? { skills: effectiveSkills } : {}),
        ...(params.agent ? { agent: params.agent } : {}),
        ...(writtenSystemPrompt
          ? { systemPromptPath: writtenSystemPrompt.path, systemPromptMode: writtenSystemPrompt.mode }
          : {}),
        ...(effectiveModel ? { model: effectiveModel } : {}),
        ...(effectiveThinking ? { thinking: effectiveThinking } : {}),
        ...(childCwd || effectiveCwd ? { cwd: childCwd || effectiveCwd } : {}),
      },
      sessionFile: subagentSessionFile,
      cli: "pi",
      launchScriptPreamble: [
        `# Subagent launch script for ${params.name}`,
        `# Generated: ${new Date().toISOString()}`,
        `# Session: ${subagentSessionFile}`,
        `# Runtime: ${runtimePlan.model} (thinking: ${runtimePlan.thinking})`,
      ],
    };
  }
}
