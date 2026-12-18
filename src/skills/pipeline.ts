import type { SkillPipelineResult, SkillMode } from "./types.ts";
import { skillRegistry } from "./registry.ts";
import { skillOrchestrator } from "./orchestrator.ts";

/**
 * Executes enabled skills sequentially with the 6-stage Math Pipeline and safe orchestration.
 * 
 * Supports AUTO DETECT, SMART MANUAL, and ALL ON modes.
 */
export function executeSkillPipeline(
  text: string,
  enabledSkillIds?: string[],
  mode?: SkillMode
): SkillPipelineResult {
  if (!text) {
    return {
      text: "",
      executedSkillIds: [],
      appliedTransformations: [],
      mode: mode || skillOrchestrator.getMode(),
    };
  }

  const effectiveMode = mode || skillOrchestrator.getMode();

  // If manual mode is active, pass the enabled skill IDs
  if (effectiveMode === "manual") {
    const ids = enabledSkillIds && enabledSkillIds.length > 0
      ? enabledSkillIds
      : skillRegistry.getEnabledSkillIds();
    const { result } = skillOrchestrator.orchestrate(text, {
      mode: "manual",
      skillIds: ids,
    });
    return result;
  }

  // If ALL ON mode is active, orchestrate all 12 skills
  if (effectiveMode === "all_on") {
    const { result } = skillOrchestrator.orchestrate(text, {
      mode: "all_on",
    });
    return result;
  }

  // Default: AUTO DETECT mode
  const { result } = skillOrchestrator.orchestrate(text, {
    mode: "auto",
  });
  return result;
}
