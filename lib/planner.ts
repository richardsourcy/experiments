import { generateText, Output, stepCountIs, type ModelMessage } from "ai";
import { DEFAULT_MODEL, MAX_ATTEMPTS, UPLOAD_BUCKET } from "./config";
import { aiModel, hasLiveWebResearch, webResearchTool } from "./ai-provider";
import { ELIGIBILITY_PLAYBOOK, PLANNER_SYSTEM_PROMPT, RESEARCH_SYSTEM_PROMPT, SOURCING_PLAYBOOK, TURN_SYSTEM_PROMPT } from "./planner-prompts";
import { combinedResearchOutputSchema, planOutputSchema, turnOutputSchema, type PlanOutput, type TurnOutput } from "./planner-schemas";
import { adminSupabase } from "./supabase";
import type { ModelKey, Override, PlanRequirement, ResearchFinding, RequirementStatus, SourcingFact, SourcingPlan, StudyMessage } from "./types";

type PlannerTimings = { plannerLatencyMs: number; researchLatencyMs: number };
type TurnResult = {
  text: string;
  model: ModelKey;
  durationMs: number;
  attempts: number;
  plan: SourcingPlan;
  requirementId: string | null;
  proposedStatus: RequirementStatus;
  appliedStatus: RequirementStatus;
  decisionReason: string;
  needsReplan: boolean;
  replanReason: string | null;
  factUpdates: SourcingFact[];
  contextSnapshot: Record<string, unknown>;
  writerSystemPrompt: string;
  timings: PlannerTimings;
};

const streamInstructions: Record<ResearchFinding["stream"], string> = {
  quote_requirements: "Find the concrete specifications and buyer inputs manufacturers or suppliers need to prepare a useful quotation for this product.",
  product_edge_cases: "Find product variants, engineering choices, performance conditions, and easy-to-miss details that materially change feasibility, construction, price, MOQ, or lead time.",
  compliance: "Find destination- and use-case-relevant certifications, safety rules, testing, labeling, or import constraints. Prefer primary official sources and avoid claiming a requirement when destination or use is unknown.",
  commercial_feasibility: "Find indicative MOQ, customization, tooling, order-split, and lead-time constraints. Treat these only as market guidance, never as confirmed buyer requirements.",
};

const sleep = (milliseconds: number) => new Promise((resolve) => setTimeout(resolve, milliseconds));

function cleanId(value: string, fallback: string) {
  const cleaned = value.toLowerCase().trim().replace(/[^a-z0-9]+/g, "_").replace(/^_+|_+$/g, "").slice(0, 64);
  return cleaned || fallback;
}

function sourceMatch(candidate: string | null, actualUrls: string[]) {
  if (!candidate) return null;
  try {
    const wanted = new URL(candidate);
    const samePage = actualUrls.find((url) => {
      const actual = new URL(url);
      return actual.hostname.replace(/^www\./, "") === wanted.hostname.replace(/^www\./, "")
        && actual.pathname.replace(/\/$/, "") === wanted.pathname.replace(/\/$/, "");
    });
    if (samePage) return samePage;
    return actualUrls.find((url) => new URL(url).hostname.replace(/^www\./, "") === wanted.hostname.replace(/^www\./, "")) || null;
  } catch { return null; }
}

async function signedImageUrl(path: string): Promise<string> {
  const { data, error } = await adminSupabase().storage.from(UPLOAD_BUCKET).createSignedUrl(path, 60 * 30);
  if (error || !data?.signedUrl) throw new Error("A conversation image could not be retrieved.");
  return data.signedUrl;
}

async function modelMessages(messages: StudyMessage[]): Promise<ModelMessage[]> {
  return Promise.all(messages.map(async (message): Promise<ModelMessage> => {
    if (message.role === "assistant") return { role: "assistant", content: message.content };
    const content: Array<{ type: "text"; text: string } | { type: "image"; image: URL; mediaType?: string }> = [];
    if (message.content) content.push({ type: "text", text: message.content });
    if (message.image_object_path) content.push({ type: "image", image: new URL(await signedImageUrl(message.image_object_path)), mediaType: message.image_mime_type || undefined });
    if (!content.length) content.push({ type: "text", text: "[The user sent an empty message.]" });
    return { role: "user", content };
  }));
}

async function structuredCall<T>(run: () => Promise<T>): Promise<{ value: T; durationMs: number; attempts: number }> {
  const started = performance.now();
  let lastError: unknown;
  for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt += 1) {
    try {
      return { value: await run(), durationMs: Math.round(performance.now() - started), attempts: attempt };
    } catch (error) {
      lastError = error;
      if (attempt < MAX_ATTEMPTS) await sleep(250 * 2 ** (attempt - 1));
    }
  }
  throw lastError instanceof Error ? lastError : new Error("The model could not complete this request.");
}

async function runResearch(messages: StudyMessage[]) {
  const started = performance.now();
  const streamBrief = Object.entries(streamInstructions).map(([stream, instruction]) => `${stream}: ${instruction}`).join("\n");
  const system = `${RESEARCH_SYSTEM_PROMPT}\n\nResearch all four streams in one coordinated pass and tag every finding with its stream:\n${streamBrief}\n\n${SOURCING_PLAYBOOK}\n\nReturn only findings that could change the quote or prevent a supplier from quoting accurately. Maximum six findings per stream. ${hasLiveWebResearch() ? "Use web search and cite the strongest source for every finding." : "Live web search is unavailable. Return only cautious model-knowledge findings, with null source URLs and sourceType model_knowledge."}`;
  const webSearch = webResearchTool();
  const call = async () => {
    const common = {
      model: aiModel("terra"),
      system,
      messages: await modelMessages(messages),
      output: Output.object({ schema: combinedResearchOutputSchema }),
      maxRetries: 0,
    } as const;
    const result = webSearch
      ? await generateText({ ...common, tools: { web_search: webSearch }, stopWhen: stepCountIs(5) })
      : await generateText(common);
    const sourceUrls = (result.sources || []).flatMap((source) => source.sourceType === "url" ? [source.url] : []);
    return result.output.findings.map((finding) => {
      if (!hasLiveWebResearch()) return { ...finding, sourceUrl: null, sourceType: "model_knowledge" as const };
      const verifiedUrl = sourceMatch(finding.sourceUrl, sourceUrls);
      if (verifiedUrl) return { ...finding, sourceUrl: verifiedUrl };
      return { ...finding, sourceUrl: null, sourceType: "model_knowledge" as const, confidence: finding.confidence === "high" ? "medium" as const : finding.confidence };
    });
  };
  try {
    const { value } = await structuredCall(call);
    const counts = new Map<ResearchFinding["stream"], number>();
    const findings = value.map((finding): ResearchFinding => {
      const count = (counts.get(finding.stream) || 0) + 1;
      counts.set(finding.stream, count);
      return { ...finding, id: `${finding.stream}_${count}` };
    });
    return { findings, durationMs: Math.round(performance.now() - started), systemPrompt: system };
  } catch (error) {
    console.warn("[planner-v3] Research pass failed:", error instanceof Error ? error.message : "Unknown research error");
    return { findings: [], durationMs: Math.round(performance.now() - started), systemPrompt: system };
  }
}

function normalizePlanOutput(output: PlanOutput, findings: ResearchFinding[], sessionId: string, version: number, reason: string | null): Omit<SourcingPlan, "id"> {
  const now = new Date().toISOString();
  const usedIds = new Set<string>();
  const requirements = output.requirements.map((requirement, index): PlanRequirement => {
    let id = cleanId(requirement.id, `requirement_${index + 1}`);
    if (usedIds.has(id)) id = `${id}_${index + 1}`;
    usedIds.add(id);
    return {
      ...requirement,
      id,
      requiredFactKeys: requirement.requiredFactKeys.map((key) => cleanId(key, "fact")),
      optionalFactKeys: requirement.optionalFactKeys.map((key) => cleanId(key, "fact")),
      dependencies: requirement.dependencies.map((dependency) => cleanId(dependency, dependency)),
      researchFindingIds: requirement.researchFindingIds.filter((id) => findings.some((finding) => finding.id === id)),
    };
  });
  const facts = output.facts.map((fact): SourcingFact => ({ ...fact, key: cleanId(fact.key, "fact"), sourceMessageId: null, updatedAt: now }));
  const usableFacts = new Set(facts.filter((fact) => fact.value.trim() && (fact.status === "confirmed" || fact.status === "unknown")).map((fact) => fact.key));
  for (const requirement of requirements) {
    if (requirement.status === "completed" && requirement.requiredFactKeys.some((key) => !usableFacts.has(key))) requirement.status = "not_started";
  }
  const requestedCurrent = output.currentRequirementId ? cleanId(output.currentRequirementId, "") : null;
  const current = requirements.find((requirement) => requirement.id === requestedCurrent && !["completed", "not_applicable", "user_does_not_know"].includes(requirement.status))
    || requirements.find((requirement) => ["not_started", "in_progress", "invalidated"].includes(requirement.status))
    || null;
  if (current && current.status !== "in_progress") current.status = "in_progress";
  return {
    sessionId,
    version,
    productSummary: output.productSummary,
    eligibility: output.eligibility,
    facts,
    requirements,
    research: findings,
    currentRequirementId: output.eligibility.allowed ? current?.id || null : null,
    replanReason: reason,
    createdAt: now,
    updatedAt: now,
  };
}

function fallbackPlan(sessionId: string, version: number, reason: string | null, findings: ResearchFinding[]): Omit<SourcingPlan, "id"> {
  const now = new Date().toISOString();
  const requirement = (id: string, label: string, supplierReason: string, requiredFactKeys: string[], suggestedQuestion: string, ownerModel: ModelKey = "luna"): PlanRequirement => ({
    id,
    label,
    rationale: supplierReason,
    supplierReason,
    priority: "essential",
    requiredFactKeys,
    optionalFactKeys: [],
    completionRule: `The user confirms ${label.toLowerCase()}, says they do not know, or indicates that it should remain open for suppliers.`,
    dependencies: [],
    suggestedQuestion,
    ownerModel,
    researchFindingIds: [],
    status: "not_started",
  });
  const requirements = [
    requirement("product_identity", "Product", "A supplier cannot quote without knowing the product.", ["product_type"], "What product would you like to source?", "terra"),
    requirement("use_case", "Use case", "Intended use can change construction, quality, and compliance requirements.", ["use_case"], "What will the product be used for?"),
    requirement("product_specification", "Product specification", "Material, variant, dimensions, or performance specifications determine what the supplier must make.", ["product_specification"], "What material, variant, or key specification do you need?", "terra"),
    requirement("customization", "Customization", "Artwork, logos, colors, and custom construction affect setup and pricing.", ["customization"], "Do you need any customization, artwork, logo, or specific colors?"),
    requirement("target_price", "Target price", "A target helps suppliers recommend feasible construction and quote options.", ["target_price"], "Do you have a target unit price or budget?"),
    requirement("quantity", "Quantity", "Total quantity and variant splits directly affect MOQ and unit pricing.", ["quantity"], "What total quantity do you need, including any split across variants?", "terra"),
    requirement("timeline", "Timeline", "Required delivery timing determines production and shipping feasibility.", ["timeline"], "When do you need the order delivered?"),
    requirement("destination", "Destination", "Country and postcode are needed for compliance and shipping estimates.", ["destination_country", "destination_postcode"], "Which country and postcode or city should the order ship to?"),
    requirement("compliance", "Certifications and compliance", "Product use and destination may require testing or certification.", ["compliance_preference"], "Do you have required certifications, or should suppliers follow the relevant standards for the product and destination?", "terra"),
  ];
  requirements[0].status = "in_progress";
  return {
    sessionId,
    version,
    productSummary: "Product not yet established",
    eligibility: { allowed: true, reason: null },
    facts: [],
    research: findings,
    requirements,
    currentRequirementId: "product_identity",
    replanReason: reason,
    createdAt: now,
    updatedAt: now,
  };
}

async function compilePlan(sessionId: string, version: number, messages: StudyMessage[], findings: ResearchFinding[], previousPlan: SourcingPlan | null, reason: string | null, plannerModel: ModelKey = "terra") {
  const previousPlanForPrompt = previousPlan ? { ...previousPlan, debug: undefined } : null;
  const system = `${PLANNER_SYSTEM_PROMPT}\n\n${SOURCING_PLAYBOOK}\n\n${ELIGIBILITY_PLAYBOOK}\n\nResearch findings (IDs are stable and may be referenced by requirements):\n${JSON.stringify(findings)}\n\nPrevious plan and confirmed state, if this is a replan:\n${previousPlanForPrompt ? JSON.stringify(previousPlanForPrompt) : "None"}\n\nCreate the shortest quote-ready plan. Preserve confirmed facts from the previous plan unless the conversation corrects them. A user declining or not knowing an answer can resolve a requirement. Essential requirements come first; optional requirements should normally be omitted. Use research finding IDs exactly as supplied.`;
  const started = performance.now();
  try {
    const { value, durationMs } = await structuredCall(async () => {
      const result = await generateText({
        model: aiModel(plannerModel),
        system,
        messages: await modelMessages(messages),
        output: Output.object({ schema: planOutputSchema }),
        maxRetries: 0,
      });
      return result.output;
    });
    return { draft: normalizePlanOutput(value, findings, sessionId, version, reason), durationMs, systemPrompt: system };
  } catch (error) {
    console.warn("[planner-v3] Plan compilation fell back:", error instanceof Error ? error.message : "Unknown planner error");
    return { draft: fallbackPlan(sessionId, version, reason, findings), durationMs: Math.round(performance.now() - started), systemPrompt: system };
  }
}

async function saveFacts(plan: SourcingPlan, sourceMessageId: string | null = null) {
  if (!plan.facts.length) return;
  const rows = plan.facts.map((fact) => ({
    session_id: plan.sessionId,
    plan_version: plan.version,
    fact_key: fact.key,
    label: fact.label,
    value: fact.value,
    status: fact.status,
    source: fact.source,
    source_message_id: fact.sourceMessageId || sourceMessageId,
    updated_at: fact.updatedAt,
  }));
  const { error } = await adminSupabase().from("study_facts").upsert(rows, { onConflict: "session_id,fact_key" });
  if (error) throw new Error(error.message);
}

async function saveResearch(plan: SourcingPlan) {
  if (!plan.research.length) return;
  const rows = plan.research.map((finding) => ({
    session_id: plan.sessionId,
    plan_version: plan.version,
    finding_id: finding.id,
    stream: finding.stream,
    title: finding.title,
    detail: finding.detail,
    why_it_matters: finding.whyItMatters,
    priority: finding.priority,
    source_label: finding.sourceLabel,
    source_url: finding.sourceUrl,
    source_type: finding.sourceType,
    confidence: finding.confidence,
  }));
  const { error } = await adminSupabase().from("study_research_findings").insert(rows);
  if (error) throw new Error(error.message);
}

export async function loadPlan(sessionId: string): Promise<SourcingPlan | null> {
  const { data, error } = await adminSupabase().from("study_plans").select("plan").eq("session_id", sessionId).order("version", { ascending: false }).limit(1).maybeSingle();
  if (error) throw new Error(error.message);
  return data?.plan as SourcingPlan | null;
}

export async function createPlan(sessionId: string, messages: StudyMessage[], previousPlan: SourcingPlan | null = null, reason: string | null = null, options: { deferResearch?: boolean; researchFindings?: ResearchFinding[]; researchLatencyMs?: number; researchSystemPrompt?: string | null; plannerModel?: ModelKey; touchSessionActivity?: boolean } = {}): Promise<{ plan: SourcingPlan; timings: PlannerTimings }> {
  const version = (previousPlan?.version || 0) + 1;
  const research = options.researchFindings
      ? { findings: options.researchFindings, durationMs: options.researchLatencyMs || 0, systemPrompt: options.researchSystemPrompt || null }
      : options.deferResearch
      ? { findings: [], durationMs: 0, systemPrompt: null }
      : await runResearch(messages);
  const compiled = await compilePlan(sessionId, version, messages, research.findings, previousPlan, reason, options.plannerModel || "terra");
  const id = crypto.randomUUID();
  const plannerModel = options.plannerModel || "terra";
  const plan: SourcingPlan = { ...compiled.draft, id, debug: { plannerModel, plannerSystemPrompt: compiled.systemPrompt, researchSystemPrompt: research.systemPrompt } };
  const supabase = adminSupabase();
  if (previousPlan) await supabase.from("study_plans").update({ status: "superseded", updated_at: new Date().toISOString() }).eq("id", previousPlan.id);
  const status = plan.eligibility.allowed ? "active" : "rejected";
  const { error } = await supabase.from("study_plans").insert({
    id,
    session_id: sessionId,
    version,
    status,
    product_summary: plan.productSummary,
    eligibility: plan.eligibility,
    plan,
    current_requirement_id: plan.currentRequirementId,
    replan_reason: reason,
  });
  if (error) throw new Error(error.message);
  await Promise.all([saveFacts(plan), saveResearch(plan)]);
  const sessionUpdate: Record<string, unknown> = { current_plan_id: id, plan_version: version, active_requirement_id: plan.currentRequirementId };
  if (options.touchSessionActivity !== false) sessionUpdate.updated_at = new Date().toISOString();
  const { error: sessionError } = await supabase.from("study_sessions").update(sessionUpdate).eq("id", sessionId);
  if (sessionError) throw new Error(sessionError.message);
  return { plan, timings: { plannerLatencyMs: compiled.durationMs, researchLatencyMs: research.durationMs } };
}

export async function researchAndReplan(sessionId: string) {
  const startingPlan = await loadPlan(sessionId);
  if (!startingPlan || !startingPlan.eligibility.allowed) return;
  const supabase = adminSupabase();
  const { data: initialRows, error: initialError } = await supabase.from("study_messages").select("*").eq("session_id", sessionId).order("ordinal");
  if (initialError) throw new Error(initialError.message);
  const research = await runResearch((initialRows || []) as StudyMessage[]);
  if (!research.findings.length) return;
  const latestPlan = await loadPlan(sessionId);
  if (!latestPlan || latestPlan.version !== startingPlan.version) return;
  const { data: latestRows, error: latestError } = await supabase.from("study_messages").select("*").eq("session_id", sessionId).order("ordinal");
  if (latestError) throw new Error(latestError.message);
  const replanned = await createPlan(sessionId, (latestRows || []) as StudyMessage[], latestPlan, "Background supplier research", { researchFindings: research.findings, researchLatencyMs: research.durationMs, researchSystemPrompt: research.systemPrompt, touchSessionActivity: false });
  await supabase.from("study_events").insert({
    kind: "plan_research",
    session_id: sessionId,
    model_key: "terra",
    topic_id: replanned.plan.currentRequirementId,
    routing_reason: "planner_v3_background_research",
    router_latency_ms: research.durationMs + replanned.timings.plannerLatencyMs,
    duration_ms: 0,
    attempts: 1,
    success: true,
  });
}

function relevantContext(plan: SourcingPlan, current: PlanRequirement | null, next: PlanRequirement | null) {
  const keys = new Set([...(current?.requiredFactKeys || []), ...(current?.optionalFactKeys || []), ...(next?.requiredFactKeys || [])]);
  const facts = plan.facts.filter((fact) => keys.has(fact.key) || fact.status === "confirmed");
  const findingIds = new Set([...(current?.researchFindingIds || []), ...(next?.researchFindingIds || [])]);
  const research = plan.research.filter((finding) => findingIds.has(finding.id));
  const remainingRequirements = plan.requirements.filter((requirement) => ["not_started", "in_progress", "invalidated"].includes(requirement.status)).map((requirement) => ({ id: requirement.id, label: requirement.label, requiredFactKeys: requirement.requiredFactKeys, suggestedQuestion: requirement.suggestedQuestion }));
  return { productSummary: plan.productSummary, eligibility: plan.eligibility, currentRequirement: current, nextRequirement: next, remainingRequirements, facts, research, planVersion: plan.version };
}

function mergeFacts(existing: SourcingFact[], updates: SourcingFact[]) {
  const merged = new Map(existing.map((fact) => [fact.key, fact]));
  for (const fact of updates) merged.set(fact.key, fact);
  return [...merged.values()];
}

function validateCompletion(requirement: PlanRequirement | null, proposed: TurnOutput["currentRequirementStatus"], facts: SourcingFact[]): { status: RequirementStatus; reason: string } {
  if (!requirement) return { status: "completed", reason: "No unresolved requirement remained." };
  if (proposed === "user_does_not_know" || proposed === "not_applicable") return { status: proposed, reason: `The requirement was explicitly resolved as ${proposed}.` };
  if (proposed !== "completed") return { status: "in_progress", reason: "The model determined that clarification is still needed." };
  const usable = new Set(facts.filter((fact) => fact.value.trim() && (fact.status === "confirmed" || fact.status === "unknown")).map((fact) => fact.key));
  const missing = requirement.requiredFactKeys.filter((key) => !usable.has(key));
  return missing.length
    ? { status: "in_progress", reason: `Completion was rejected because required facts are missing: ${missing.join(", ")}.` }
    : { status: "completed", reason: "All required facts are present." };
}

async function persistUpdatedPlan(plan: SourcingPlan) {
  const { error } = await adminSupabase().from("study_plans").update({ plan, current_requirement_id: plan.currentRequirementId, status: plan.currentRequirementId ? "active" : "complete", updated_at: plan.updatedAt }).eq("id", plan.id);
  if (error) throw new Error(error.message);
  const { error: sessionError } = await adminSupabase().from("study_sessions").update({ current_plan_id: plan.id, plan_version: plan.version, active_requirement_id: plan.currentRequirementId, updated_at: plan.updatedAt }).eq("id", plan.sessionId);
  if (sessionError) throw new Error(sessionError.message);
}

export async function runPlannedTurn(args: { sessionId: string; messages: StudyMessage[]; plan: SourcingPlan; override: Override; baseSystemPrompt: string; latestUserMessageId: string; initialTimings?: PlannerTimings }): Promise<TurnResult> {
  const current = args.plan.requirements.find((requirement) => requirement.id === args.plan.currentRequirementId) || null;
  const currentIndex = current ? args.plan.requirements.findIndex((requirement) => requirement.id === current.id) : -1;
  const next = args.plan.requirements.slice(currentIndex + 1).find((requirement) => ["not_started", "in_progress", "invalidated"].includes(requirement.status)) || null;
  const contextSnapshot = relevantContext(args.plan, current, next);
  const model: ModelKey = args.override === "automatic" ? current?.ownerModel || DEFAULT_MODEL : args.override;
  if (!args.plan.eligibility.allowed) {
    return {
      text: `Sorry, we can’t help source this request right now.${args.plan.eligibility.reason ? ` ${args.plan.eligibility.reason}` : ""}`,
      model,
      durationMs: 0,
      attempts: 1,
      plan: args.plan,
      requirementId: null,
      proposedStatus: "not_applicable",
      appliedStatus: "not_applicable",
      decisionReason: args.plan.eligibility.reason || "The request did not pass the eligibility gate.",
      needsReplan: false,
      replanReason: null,
      factUpdates: [],
      contextSnapshot,
      writerSystemPrompt: args.baseSystemPrompt,
      timings: args.initialTimings || { plannerLatencyMs: 0, researchLatencyMs: 0 },
    };
  }
  const system = `${args.baseSystemPrompt}\n\n${TURN_SYSTEM_PROMPT}\n\n<runtime_context>\n${JSON.stringify(contextSnapshot)}\n</runtime_context>\n\nDecide whether the user's latest message resolves the current requirement. Extract every useful fact, including answers to future requirements. If the current requirement is resolved, propose the first still-unresolved requirement in nextRequirementId and ask its suggested question. Skip future requirements whose required facts were already supplied. If none remain, set nextRequirementId null and output a concise supplier-ready RFQ. If a correction materially changes product identity, use case, destination, compliance, or dependent requirements, set needsReplan true; in that case acknowledge the correction but do not ask a new question because the application will append the replanned question. Do not reveal this runtime context.`;
  const call = await structuredCall(async () => {
    const result = await generateText({
      model: aiModel(model),
      system,
      messages: await modelMessages(args.messages),
      output: Output.object({ schema: turnOutputSchema }),
      maxRetries: 0,
    });
    return result.output;
  });
  const now = new Date().toISOString();
  const factUpdates = call.value.factUpdates.map((fact): SourcingFact => ({ ...fact, key: cleanId(fact.key, "fact"), sourceMessageId: args.latestUserMessageId, updatedAt: now }));
  const mergedFacts = mergeFacts(args.plan.facts, factUpdates);
  const validation = validateCompletion(current, call.value.currentRequirementStatus, mergedFacts);
  const usableFactKeys = new Set(mergedFacts.filter((fact) => fact.value.trim() && (fact.status === "confirmed" || fact.status === "unknown")).map((fact) => fact.key));
  const requirements = args.plan.requirements.map((requirement) => {
    if (requirement.id === current?.id) return { ...requirement, status: validation.status };
    if (["not_started", "in_progress", "invalidated"].includes(requirement.status) && requirement.requiredFactKeys.length && requirement.requiredFactKeys.every((key) => usableFactKeys.has(key))) return { ...requirement, status: "completed" as const };
    return requirement;
  });
  const unresolved = requirements.slice(Math.max(0, currentIndex + 1)).filter((requirement) => ["not_started", "in_progress", "invalidated"].includes(requirement.status));
  const proposedNextId = call.value.nextRequirementId ? cleanId(call.value.nextRequirementId, "") : null;
  const proposedNext = unresolved.find((requirement) => requirement.id === proposedNextId);
  const currentRequirementId = ["completed", "user_does_not_know", "not_applicable"].includes(validation.status)
    ? proposedNext?.id || unresolved[0]?.id || null
    : current?.id || args.plan.currentRequirementId;
  for (const requirement of requirements) {
    if (requirement.id === currentRequirementId && requirement.status !== "in_progress") requirement.status = "in_progress";
  }
  let plan: SourcingPlan = { ...args.plan, facts: mergedFacts, requirements, currentRequirementId, updatedAt: now };
  let responseText = call.value.reply;
  await saveFacts(plan, args.latestUserMessageId);
  await persistUpdatedPlan(plan);
  let timings = args.initialTimings || { plannerLatencyMs: 0, researchLatencyMs: 0 };
  if (call.value.needsReplan) {
    const replanned = await createPlan(args.sessionId, args.messages, plan, call.value.replanReason || "Material conversation change", { deferResearch: true });
    plan = replanned.plan;
    timings = { plannerLatencyMs: timings.plannerLatencyMs + replanned.timings.plannerLatencyMs, researchLatencyMs: timings.researchLatencyMs + replanned.timings.researchLatencyMs };
    const replannedRequirement = plan.requirements.find((requirement) => requirement.id === plan.currentRequirementId);
    if (replannedRequirement) responseText = `${responseText.trim()}\n\n[${replannedRequirement.label}]\n${replannedRequirement.suggestedQuestion}`;
  }
  return {
    text: responseText,
    model,
    durationMs: call.durationMs,
    attempts: call.attempts,
    plan,
    requirementId: current?.id || null,
    proposedStatus: call.value.currentRequirementStatus,
    appliedStatus: validation.status,
    decisionReason: `${call.value.completionReason} ${validation.reason}`.trim(),
    needsReplan: call.value.needsReplan,
    replanReason: call.value.replanReason,
    factUpdates,
    contextSnapshot,
    writerSystemPrompt: system,
    timings,
  };
}

export async function recordTurnDecision(args: { sessionId: string; userMessageId: string; assistantMessageId: string; result: TurnResult }) {
  const { result } = args;
  const { error } = await adminSupabase().from("study_turn_decisions").insert({
    session_id: args.sessionId,
    user_message_id: args.userMessageId,
    assistant_message_id: args.assistantMessageId,
    plan_id: result.plan.id,
    plan_version: result.plan.version,
    requirement_id: result.requirementId,
    proposed_status: result.proposedStatus,
    applied_status: result.appliedStatus,
    model_key: result.model,
    decision_reason: result.decisionReason,
    needs_replan: result.needsReplan,
    replan_reason: result.replanReason,
    context_snapshot: { ...result.contextSnapshot, _debug: { writerSystemPrompt: result.writerSystemPrompt } },
    fact_updates: result.factUpdates,
    planner_latency_ms: result.timings.plannerLatencyMs,
    research_latency_ms: result.timings.researchLatencyMs,
    response_latency_ms: result.durationMs,
  });
  if (error) throw new Error(error.message);
}
