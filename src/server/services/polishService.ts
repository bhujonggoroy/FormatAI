import { cleanNotebookLMTreeArtifacts } from "../docxService.ts";
import { NO_IMPROVEMENT_MESSAGE, computeDocumentDiff } from "../../utils/diffUtils.ts";
import { parseDocumentBlocks } from "../../utils/blockIntegrity.ts";
import {
  createDocumentChunks,
  reassembleDocumentChunks,
} from "../../utils/documentChunker.ts";
import { aiRequestManager } from "../ai/AIRequestManager.ts";
import {
  validateAIPolishOutput,
  formatValidationFeedback,
  type AIErrorCategory,
} from "../../utils/aiValidation.ts";
import { classifyErrorDetails } from "../../utils/aiStatusClassifier.ts";
import { resolveAIEngineMode, type AISkippedReason } from "../ai/types.ts";

export interface PolishNotesResult {
  polishedMarkdown: string;
  originalMarkdown: string;
  hasChanges: boolean;
  message: string;
  providerId: string;
  providerName: string;
  model: string;
  validationFailed: boolean;
  validationErrors: string[];
  validationScore: number;
  discardedAiOutput: boolean;
  discardReason?: string;
  errorCategory?: AIErrorCategory;
  fallbackCount: number;
  fallbackChain: any[];
  engineUsed: "formatai" | "ai";
  aiSkippedReason: AISkippedReason | null;
}

/**
 * SEPARATE AI POLISH FUNCTION:
 * DOES NOT run the format pipeline (no skill pipeline, no table extraction, no structure re-generation).
 * Focuses purely on: Grammar, Clarity, Terminology, and Repetition.
 * Keeps Equations, Tables, Headings, and Lists 100% INTACT.
 * Strictly validates candidate with Phase 1 validation (validateAIPolishOutput).
 * Computes diff and returns "কোনো উন্নতি পাওয়া যায়নি" if no changes exist.
 */
export async function polishTextWithMultiProviderAI(
  textToPolish: string,
  aiConfig?: any,
  userProviders?: any[],
  customPrompt?: string
): Promise<PolishNotesResult> {
  const originalText = (textToPolish || "").trim();

  // 1. Direct No AI / Local / formatai_only check
  const engineMode = resolveAIEngineMode(aiConfig);
  if (engineMode === "formatai_only") {
    return {
      polishedMarkdown: originalText,
      originalMarkdown: originalText,
      hasChanges: false,
      message: NO_IMPROVEMENT_MESSAGE,
      providerId: "formatai",
      providerName: "FormatAI Academic Engine (No AI)",
      model: "deterministic-v2",
      validationFailed: false,
      validationErrors: [],
      validationScore: 100,
      discardedAiOutput: false,
      fallbackCount: 0,
      fallbackChain: [],
      engineUsed: "formatai",
      aiSkippedReason: "mode_formatai_only",
    };
  }

  // Helper: Strip markdown code fences from AI response
  const cleanAiText = (raw: string) => {
    let cleaned = (raw || "").trim();
    if (cleaned.startsWith("```markdown")) {
      cleaned = cleaned.slice(11).trim();
    } else if (cleaned.startsWith("```")) {
      cleaned = cleaned.slice(3).trim();
    }
    if (cleaned.endsWith("```")) {
      cleaned = cleaned.slice(0, -3).trim();
    }
    return cleanNotebookLMTreeArtifacts(cleaned);
  };

  const POLISH_SYSTEM_INSTRUCTION = `You are an expert academic copy-editor, mathematical proofreader, and publication typesetter.
Your role is EXCLUSIVELY the dedicated "Polish" function.
IMPORTANT: The document has ALREADY been formatted by the academic formatting pipeline. DO NOT re-run formatting, restructure sections, or reorganize content.

YOUR SOLE EDITORIAL MANDATE (ONLY FIX THESE 4 AREAS):
1. Grammar & Spelling:
   - Correct all grammatical errors, typos, spelling mistakes, subject-verb disagreements, and verb tense inconsistencies.
   - Standardize punctuation and capitalization according to formal academic publication style.

2. Clarity & Readability:
   - Enhance readability and academic sentence flow without altering technical meaning.
   - Smooth out awkward phrasing or clunky expressions into concise, scholarly language.

3. Academic Terminology:
   - Ensure consistent, standard academic, mathematical, and statistical terminology (e.g. population parameter, sample statistic, null hypothesis, degrees of freedom).
   - Maintain uniform notation terms throughout the text.

4. Repetition Elimination:
   - Remove redundant phrases, unnecessary wordiness, and duplicate or stuttered sentences.

STRICT INTACT REQUIREMENTS (NEVER ALTER THESE):
- EQUATIONS: Keep every single equation ($$...$$, \\(...\\), \\[...\\], $...) 100% INTACT. Do NOT re-typeset, simplify, solve, or alter any mathematical symbol or expression.
- TABLES: Keep every Markdown table (| ... |) 100% INTACT. Do NOT alter columns, rows, or tabular data.
- HEADINGS: Keep every heading (#, ##, ###) and its exact title and numbering 100% INTACT.
- LISTS: Keep all bullet points (-) and numbered lists (1.) 100% INTACT.
- CODE BLOCKS: Keep all code fences (\`\`\`...\`\`\`) 100% INTACT.
- NO NEW CONTENT: Do NOT add explanations, answer keys, or new factual claims.
- PRESERVE IF NO DEFECTS: If the text already has excellent grammar, clarity, terminology, and no repetition, return the text unchanged.

OUTPUT FORMAT:
- Return ONLY the polished Markdown directly.
- Absolutely NO conversational preface, no commentary, no markdown code fence wrappers (\`\`\`markdown).`;

  let combinedSystemPrompt = POLISH_SYSTEM_INSTRUCTION;
  if (customPrompt && typeof customPrompt === "string" && customPrompt.trim()) {
    combinedSystemPrompt += `\n\n## USER CUSTOM POLISH INSTRUCTIONS:\n${customPrompt.trim()}`;
  }

  const baselineBlocks = parseDocumentBlocks(originalText);
  const isLargeDoc = originalText.length > 3500 || baselineBlocks.length > 25;

  if (isLargeDoc) {
    console.log(`[POLISH] Large document detected (${originalText.length} chars, ${baselineBlocks.length} blocks). Chunking on atomic block boundaries...`);
    const chunks = createDocumentChunks(originalText, 3000, 20);
    const polishedChunkResults: Array<{ chunkIndex: number; text: string; expectedBlockIds: string[] }> = [];
    let hadChunkFailure = false;
    let chunkFailureReason: string | undefined;
    let chunkErrorCategory: AIErrorCategory | undefined;
    let chunkSkippedReason: AISkippedReason | null = null;
    let lastProviderId = "unknown";
    let lastProviderName = "AI Provider";
    let lastModel = "default";
    let totalFallbacks = 0;
    let aggregatedChain: any[] = [];

    const processSingleChunk = async (chunk: (typeof chunks)[0]) => {
      const chunkPrompt = `You are executing the dedicated AI Polish Layer (Processing Section ${chunk.chunkIndex + 1} of ${chunk.totalChunks}).
TASK: Fix ONLY grammar, clarity, terminology, and repetition.
PRESERVE INTACT: All equations ($$...$$, \\(...\\)), tables, headings, and lists must remain 100% unchanged.

Expected Block Identifiers in this section:
${chunk.expectedBlockIds.join(", ")}

---
## SECTION ${chunk.chunkIndex + 1} TEXT TO POLISH:
${chunk.rawText}

OUTPUT FORMAT: Return raw polished Markdown directly with NO conversational filler.`;

      let chunkCandidateText = chunk.rawText;
      let failed = false;
      let failureReason: string | undefined;
      let errorCategory: AIErrorCategory | undefined;
      let skippedReason: AISkippedReason | null = null;
      let isRateLimited = false;
      let providerId = "unknown";
      let providerName = "AI Provider";
      let model = "default";
      let chain: any[] = [];
      let fallbacks = 0;

      try {
        const chunkAiResult = await aiRequestManager.executeStructuredScoped(
          {
            prompt: chunkPrompt,
            systemPrompt: combinedSystemPrompt,
            temperature: 0.2,
            capabilities: ["text", "math", "long_context"],
          },
          aiConfig,
          userProviders
        );

        if (!chunkAiResult.success || !chunkAiResult.response) {
          failed = true;
          failureReason = chunkAiResult.errorMessage || "Chunk AI call failed";
          errorCategory = classifyErrorDetails(failureReason).errorCategory;
          chunkCandidateText = chunk.rawText;
          chain = chunkAiResult.fallbackChain || [];
          skippedReason = chunkAiResult.aiSkippedReason || "all_failed";
        } else {
          const chunkAiRes = chunkAiResult.response;
          providerId = chunkAiRes.providerId;
          providerName = chunkAiRes.providerName;
          model = chunkAiRes.model;
          if (chunkAiRes.fallbackChain) chain = chunkAiRes.fallbackChain;
          fallbacks = Math.max(0, chunkAiRes.fallbackChain.length - 1);

          let candidate = cleanAiText(chunkAiRes.text);
          let validation = validateAIPolishOutput(candidate, chunk.rawText, chunk.rawText, chunk.expectedBlockIds);

          if (!validation.isValid) {
            console.warn(`[POLISH] Chunk ${chunk.chunkIndex + 1}/${chunk.totalChunks} failed validation. Retrying 1 repair pass...`);
            try {
              const retryFeedback = formatValidationFeedback(validation);
              const retryResult = await aiRequestManager.executeStructuredScoped(
                {
                  prompt: `${chunkPrompt}\n\n---\n## CRITICAL REPAIR INSTRUCTION (RETRY 1 OF 1):\n${retryFeedback}`,
                  systemPrompt: combinedSystemPrompt,
                  temperature: 0.1,
                  capabilities: ["text", "math", "long_context"],
                },
                aiConfig,
                userProviders
              );
              if (retryResult.success && retryResult.response) {
                const retryCandidate = cleanAiText(retryResult.response.text);
                const retryVal = validateAIPolishOutput(retryCandidate, chunk.rawText, chunk.rawText, chunk.expectedBlockIds);

                if (retryVal.isValid) {
                  candidate = retryCandidate;
                  validation = retryVal;
                } else {
                  failed = true;
                  failureReason = retryVal.discardReason || "Section failed validation after repair retry.";
                  errorCategory = retryVal.errorCategory || "truncated";
                  candidate = chunk.rawText;
                }
              } else {
                failed = true;
                failureReason = retryResult.errorMessage || "Section retry failed.";
                errorCategory = classifyErrorDetails(failureReason).errorCategory;
                candidate = chunk.rawText;
              }
            } catch (retryErr: any) {
              failed = true;
              failureReason = retryErr.message;
              errorCategory = classifyErrorDetails(retryErr.message).errorCategory;
              if (errorCategory === "rate_limit") isRateLimited = true;
              candidate = chunk.rawText;
            }
          }

          chunkCandidateText = validation.isValid ? candidate : chunk.rawText;
        }
      } catch (chunkErr: any) {
        console.warn(`[POLISH] Chunk ${chunk.chunkIndex + 1} AI call failed, keeping original:`, chunkErr.message);
        failed = true;
        failureReason = chunkErr.message;
        errorCategory = classifyErrorDetails(chunkErr.message).errorCategory;
        if (errorCategory === "rate_limit") isRateLimited = true;
        chunkCandidateText = chunk.rawText;
      }

      return {
        chunkResult: {
          chunkIndex: chunk.chunkIndex,
          text: chunkCandidateText,
          expectedBlockIds: chunk.expectedBlockIds,
        },
        failed,
        failureReason,
        errorCategory,
        skippedReason,
        isRateLimited,
        providerId,
        providerName,
        model,
        chain,
        fallbacks,
      };
    };

    let forceSequential = false;
    for (let i = 0; i < chunks.length; ) {
      const concurrency = forceSequential ? 1 : Math.min(2, chunks.length - i);
      const chunkBatch = chunks.slice(i, i + concurrency);
      const batchResults = await Promise.all(chunkBatch.map(processSingleChunk));

      for (const res of batchResults) {
        if (res.isRateLimited) {
          forceSequential = true; // Fall back to sequential if a provider returns a rate-limit error
        }
        if (res.failed) {
          hadChunkFailure = true;
          if (res.failureReason) chunkFailureReason = res.failureReason;
          if (res.errorCategory) chunkErrorCategory = res.errorCategory;
          if (res.skippedReason) chunkSkippedReason = res.skippedReason;
        }
        if (res.providerId !== "unknown") lastProviderId = res.providerId;
        if (res.providerName !== "AI Provider") lastProviderName = res.providerName;
        if (res.model !== "default") lastModel = res.model;
        if (res.chain.length > 0) aggregatedChain = res.chain;
        totalFallbacks = Math.max(totalFallbacks, res.fallbacks);
        polishedChunkResults.push(res.chunkResult);
      }
      i += concurrency;
    }

    const reassembled = reassembleDocumentChunks(polishedChunkResults);
    const fullDocValidation = validateAIPolishOutput(reassembled, originalText, originalText);
    const diffResult = computeDocumentDiff(originalText, reassembled);

    if (hadChunkFailure || !fullDocValidation.isValid) {
      return {
        polishedMarkdown: originalText,
        originalMarkdown: originalText,
        hasChanges: false,
        message: NO_IMPROVEMENT_MESSAGE,
        providerId: lastProviderId,
        providerName: lastProviderName,
        model: lastModel,
        validationFailed: true,
        validationErrors: fullDocValidation.errors.length > 0 ? fullDocValidation.errors : [chunkFailureReason || "Safe local fallback preserved."],
        validationScore: fullDocValidation.score,
        discardedAiOutput: true,
        discardReason: chunkFailureReason || fullDocValidation.discardReason || "Polish output failed quality-gate validation.",
        errorCategory: chunkErrorCategory || fullDocValidation.errorCategory || "truncated",
        fallbackCount: totalFallbacks,
        fallbackChain: aggregatedChain,
        engineUsed: "formatai",
        aiSkippedReason: chunkSkippedReason || "all_failed",
      };
    }

    return {
      polishedMarkdown: reassembled,
      originalMarkdown: originalText,
      hasChanges: diffResult.hasChanges,
      message: diffResult.hasChanges ? diffResult.message : NO_IMPROVEMENT_MESSAGE,
      providerId: lastProviderId,
      providerName: lastProviderName,
      model: lastModel,
      validationFailed: false,
      validationErrors: [],
      validationScore: fullDocValidation.score,
      discardedAiOutput: false,
      errorCategory: undefined,
      fallbackCount: totalFallbacks,
      fallbackChain: aggregatedChain,
      engineUsed: "ai",
      aiSkippedReason: null,
    };
  }

  // Standard document processing (single atomic block)
  const polishPrompt = `You are executing the dedicated AI Polish Layer.
TASK: Polish ONLY grammar, clarity, terminology, and repetition.
DO NOT re-format, change layout, or alter equations, tables, headings, or lists.

---
## TEXT TO POLISH (PRESERVE EQUATIONS, TABLES, HEADINGS, AND LISTS INTACT):
${originalText}`;

  try {
    const aiResult = await aiRequestManager.executeStructuredScoped(
      {
        prompt: polishPrompt,
        systemPrompt: combinedSystemPrompt,
        temperature: 0.2,
        capabilities: ["text", "math", "long_context"],
      },
      aiConfig,
      userProviders
    );

    if (!aiResult.success || !aiResult.response) {
      const skippedReason = aiResult.aiSkippedReason || "all_failed";
      return {
        polishedMarkdown: originalText,
        originalMarkdown: originalText,
        hasChanges: false,
        message: NO_IMPROVEMENT_MESSAGE,
        providerId: "formatai",
        providerName: "FormatAI Native Proofreader",
        model: "safe-fallback",
        validationFailed: true,
        validationErrors: [aiResult.errorMessage || "AI polish service unavailable."],
        validationScore: 100,
        discardedAiOutput: true,
        discardReason: aiResult.errorMessage || "AI service connection failed.",
        errorCategory: classifyErrorDetails(aiResult.errorMessage || "").errorCategory,
        fallbackCount: 0,
        fallbackChain: aiResult.fallbackChain || [],
        engineUsed: "formatai",
        aiSkippedReason: skippedReason,
      };
    }

    const aiResponse = aiResult.response;
    const candidate = cleanAiText(aiResponse.text);
    let validation = validateAIPolishOutput(candidate, originalText, originalText);

    if (!validation.isValid) {
      console.warn("[POLISH] Candidate failed validation. Attempting 1 repair retry:", validation.errors);
      try {
        const retryFeedback = formatValidationFeedback(validation);
        const retryPrompt = `${polishPrompt}\n\n---\n## CRITICAL REPAIR INSTRUCTION (RETRY 1 OF 1):\n${retryFeedback}`;

        const retryResult = await aiRequestManager.executeStructuredScoped(
          {
            prompt: retryPrompt,
            systemPrompt: combinedSystemPrompt,
            temperature: 0.1,
            capabilities: ["text", "math", "long_context"],
          },
          aiConfig,
          userProviders
        );

        if (retryResult.success && retryResult.response) {
          const retryResponse = retryResult.response;
          const retryCandidate = cleanAiText(retryResponse.text);
          const retryValidation = validateAIPolishOutput(retryCandidate, originalText, originalText);

          if (retryValidation.isValid) {
            console.log("[POLISH] Repair retry succeeded!");
            const diffResult = computeDocumentDiff(originalText, retryCandidate);
            return {
              polishedMarkdown: retryCandidate,
              originalMarkdown: originalText,
              hasChanges: diffResult.hasChanges,
              message: diffResult.hasChanges ? diffResult.message : NO_IMPROVEMENT_MESSAGE,
              providerId: retryResponse.providerId,
              providerName: retryResponse.providerName,
              model: retryResponse.model,
              validationFailed: false,
              validationErrors: [],
              validationScore: retryValidation.score,
              discardedAiOutput: false,
              fallbackCount: Math.max(0, retryResponse.fallbackChain.length - 1),
              fallbackChain: retryResponse.fallbackChain,
              engineUsed: "ai",
              aiSkippedReason: null,
            };
          } else {
            validation = retryValidation;
          }
        }
      } catch (retryErr: any) {
        console.warn("[POLISH] Error in retry:", retryErr.message);
      }

      // Repair failed -> Discard AI output, preserve original text intact
      return {
        polishedMarkdown: originalText,
        originalMarkdown: originalText,
        hasChanges: false,
        message: NO_IMPROVEMENT_MESSAGE,
        providerId: aiResponse.providerId,
        providerName: aiResponse.providerName,
        model: aiResponse.model,
        validationFailed: true,
        validationErrors: validation.errors,
        validationScore: validation.score,
        discardedAiOutput: true,
        discardReason: validation.discardReason || "AI Polish output failed quality-gate validation.",
        errorCategory: validation.errorCategory || "malformed",
        fallbackCount: Math.max(0, aiResponse.fallbackChain.length - 1),
        fallbackChain: aiResponse.fallbackChain,
        engineUsed: "formatai",
        aiSkippedReason: "all_failed",
      };
    }

    const diffResult = computeDocumentDiff(originalText, candidate);
    return {
      polishedMarkdown: candidate,
      originalMarkdown: originalText,
      hasChanges: diffResult.hasChanges,
      message: diffResult.hasChanges ? diffResult.message : NO_IMPROVEMENT_MESSAGE,
      providerId: aiResponse.providerId,
      providerName: aiResponse.providerName,
      model: aiResponse.model,
      validationFailed: false,
      validationErrors: [],
      validationScore: validation.score,
      discardedAiOutput: false,
      fallbackCount: Math.max(0, aiResponse.fallbackChain.length - 1),
      fallbackChain: aiResponse.fallbackChain,
      engineUsed: "ai",
      aiSkippedReason: null,
    };
  } catch (err: any) {
    console.warn("[POLISH] AIRequestManager error, preserving original text:", err.message);
    const classified = classifyErrorDetails(err.message);
    return {
      polishedMarkdown: originalText,
      originalMarkdown: originalText,
      hasChanges: false,
      message: NO_IMPROVEMENT_MESSAGE,
      providerId: "local",
      providerName: "FormatAI Native Proofreader",
      model: "safe-fallback",
      validationFailed: true,
      validationErrors: [err.message || "AI polish service failed."],
      validationScore: 100,
      discardedAiOutput: true,
      discardReason: err.message || "AI service connection failed.",
      errorCategory: classified.errorCategory,
      fallbackCount: 0,
      fallbackChain: (err as any)?.fallbackChain || [],
      engineUsed: "formatai",
      aiSkippedReason: (err as any)?.aiSkippedReason || "all_failed",
    };
  }
}
