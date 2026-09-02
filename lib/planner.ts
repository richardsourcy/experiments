import { generateText, Output, stepCountIs, type ModelMessage } from "ai";
import { MAX_ATTEMPTS, UPLOAD_BUCKET } from "./config";
import { aiModel, hasLiveWebResearch, webResearchTool } from "./ai-provider";
import { ELIGIBILITY_PLAYBOOK, EVALUATOR_SYSTEM_PROMPT, PLANNER_SYSTEM_PROMPT, RESEARCH_SYSTEM_PROMPT, SOURCING_PLAYBOOK, TURN_SYSTEM_PROMPT } from "./planner-prompts";
import { combinedResearchOutputSchema, evaluatorOutputSchema, planOutputSchema, turnOutputSchema, type EvaluatorOutput, type PlanOutput, type TurnOutput } from "./planner-schemas";
import { adminSupabase } from "./supabase";
import type { FactsLedger, ModelKey, NextQuestionBrief, Override, PlanRequirement, ResearchFinding, RequirementStatus, SourcingFact, SourcingPlan, StudyMessage } from "./types";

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
  writerMessages: Array<{ id: string; role: StudyMessage["role"]; content: string; hasImage: boolean }>;
  contextTokenEstimate: number;
  evaluatorTrace: {
    ran: boolean;
    triggers: string[];
    model: "luna";
    durationMs: number;
    attempts: number;
    systemPrompt: string | null;
    output: EvaluatorOutput | null;
    error: string | null;
  };
  timings: PlannerTimings;
  backgroundPreparationLatencyMs: number;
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

function selectWriterMessages(messages: StudyMessage[]) {
  const selected = new Map(messages.slice(-4).map((message) => [message.id, message]));
  const latestImageMessage = [...messages].reverse().find((message) => message.image_object_path);
  if (latestImageMessage) selected.set(latestImageMessage.id, latestImageMessage);
  return [...selected.values()].sort((left, right) => left.ordinal - right.ordinal);
}

function messageTrace(messages: StudyMessage[]) {
  return messages.map((message) => ({ id: message.id, role: message.role, content: message.content, hasImage: Boolean(message.image_object_path) }));
}

function estimatedTokens(value: unknown) {
  return Math.ceil(JSON.stringify(value).length / 4);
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
      return {
        ...finding,
        id: `${finding.stream}_${count}`,
        decisionAxis: finding.decisionAxis.trim(),
        requiredFactKeys: [...new Set(finding.requiredFactKeys.map((key) => cleanId(key, "fact")))],
      };
    });
    return { findings, durationMs: Math.round(performance.now() - started), systemPrompt: system };
  } catch (error) {
    console.warn("[planner-v3] Research pass failed:", error instanceof Error ? error.message : "Unknown research error");
    return { findings: [], durationMs: Math.round(performance.now() - started), systemPrompt: system };
  }
}

function baselineRequirement(id: string, label: string, supplierReason: string, factKey: string, suggestedQuestion: string): PlanRequirement {
  return {
    id,
    label,
    rationale: supplierReason,
    supplierReason,
    priority: "essential",
    requiredFactKeys: [factKey],
    optionalFactKeys: [],
    completionRule: `The user provides ${label.toLowerCase()}, asks the supplier to recommend it, says they do not know, or it is marked not applicable.`,
    dependencies: [],
    suggestedQuestion,
    ownerModel: "terra",
    researchFindingIds: [],
    status: "not_started",
    clarificationAttempts: 0,
  };
}

function ensureBaselineCoverage(requirements: PlanRequirement[]) {
  const covered = (pattern: RegExp) => requirements.some((requirement) => pattern.test(`${requirement.id} ${requirement.label} ${requirement.requiredFactKeys.join(" ")}`));
  const additions: PlanRequirement[] = [];
  if (!covered(/use_case|intended_use|use case/i)) additions.push(baselineRequirement("use_case", "Use case", "Intended use changes construction, performance, and compliance requirements.", "use_case", "What will the product be used for?"));
  if (!covered(/specification|material|dimension|size|ply|quality|performance|format|capacity|grade|finish/i)) additions.push(baselineRequirement("product_specification", "Product specification", "A supplier needs the product's key construction or performance specification to quote accurately.", "product_specification", "What key product specification should suppliers follow, or should they recommend a standard option?"));
  if (!covered(/customization|customisation|branding|artwork|logo|print/i)) additions.push(baselineRequirement("customization", "Customization", "Customization and branding affect production method, setup, MOQ, and price.", "customization", "Do you need a standard product or any customization?"));
  if (!covered(/target_price|budget|target price/i)) additions.push(baselineRequirement("target_price", "Target price", "A target or open-budget status helps suppliers choose feasible options.", "target_price", "Do you have a target price or should suppliers quote their best available option?"));
  if (!covered(/quantity|order_volume|volume|moq/i)) additions.push(baselineRequirement("quantity", "Quantity", "Quantity and its unit determine MOQ and pricing.", "quantity", "What quantity do you need?"));
  if (!covered(/timeline|delivery_date|lead_time|deadline/i)) additions.push(baselineRequirement("timeline", "Timeline", "The required delivery date determines production and freight feasibility.", "timeline", "When do you need the order delivered?"));
  if (!covered(/destination|postcode|postal|ship_to|delivery_location/i)) additions.push(baselineRequirement("destination", "Destination", "Destination is needed for freight and destination-specific compliance.", "destination", "Where should the order be delivered?"));
  if (!covered(/compliance|certification|standard|testing/i)) additions.push(baselineRequirement("compliance", "Certifications and compliance", "Suppliers need to know whether specific certification or testing is required.", "compliance_preference", "Do you require specific certifications, or should suppliers recommend the relevant standards?"));
  return [...requirements, ...additions];
}

function ensureResearchCoverage(draft: Omit<SourcingPlan, "id">, findings: ResearchFinding[]) {
  const facts = new Set(draft.facts.filter((fact) => fact.value.trim()).map((fact) => fact.key));
  const planned = new Set(draft.requirements.flatMap((requirement) => requirement.requiredFactKeys));
  const usedIds = new Set(draft.requirements.map((requirement) => requirement.id));
  const additions: PlanRequirement[] = [];
  for (const finding of findings.filter((candidate) => candidate.priority === "essential")) {
    const requiredKeys = [...new Set((finding.requiredFactKeys || []).map((key) => cleanId(key, "fact")))];
    const missingKeys = requiredKeys.filter((key) => !facts.has(key) && !planned.has(key));
    if (!missingKeys.length) continue;
    let id = cleanId(finding.decisionAxis || finding.title, missingKeys[0]);
    let suffix = 2;
    while (usedIds.has(id)) id = `${cleanId(finding.decisionAxis || finding.title, missingKeys[0])}_${suffix++}`;
    usedIds.add(id);
    missingKeys.forEach((key) => planned.add(key));
    additions.push({
      id,
      label: finding.decisionAxis || finding.title,
      rationale: finding.whyItMatters,
      supplierReason: finding.whyItMatters,
      priority: "essential",
      requiredFactKeys: missingKeys,
      optionalFactKeys: [],
      completionRule: `The required facts (${missingKeys.join(", ")}) are confirmed, explicitly unknown, supplier-recommended, or not applicable.`,
      dependencies: [],
      suggestedQuestion: finding.suggestedQuestion,
      ownerModel: "terra",
      researchFindingIds: [finding.id],
      status: "not_started",
      clarificationAttempts: 0,
    });
  }
  if (!additions.length) return draft;
  const requirements = [...draft.requirements, ...additions];
  const currentRequirementId = draft.currentRequirementId || additions[0].id;
  const current = requirements.find((requirement) => requirement.id === currentRequirementId);
  if (current && current.status === "not_started") current.status = "in_progress";
  return { ...draft, requirements, currentRequirementId };
}

function normalizePlanOutput(output: PlanOutput, findings: ResearchFinding[], sessionId: string, version: number, reason: string | null): Omit<SourcingPlan, "id"> {
  const now = new Date().toISOString();
  const usedIds = new Set<string>();
  const requirements = ensureBaselineCoverage(output.requirements.map((requirement, index): PlanRequirement => {
    let id = cleanId(requirement.id, `requirement_${index + 1}`);
    if (usedIds.has(id)) id = `${id}_${index + 1}`;
    usedIds.add(id);
    return {
      ...requirement,
      id,
      ownerModel: "terra",
      clarificationAttempts: 0,
      requiredFactKeys: requirement.requiredFactKeys.map((key) => cleanId(key, "fact")),
      optionalFactKeys: requirement.optionalFactKeys.map((key) => cleanId(key, "fact")),
      dependencies: requirement.dependencies.map((dependency) => cleanId(dependency, dependency)),
      researchFindingIds: requirement.researchFindingIds.filter((id) => findings.some((finding) => finding.id === id)),
    };
  }));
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
  const requirement = (id: string, label: string, supplierReason: string, requiredFactKeys: string[], suggestedQuestion: string): PlanRequirement => ({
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
    ownerModel: "terra",
    researchFindingIds: [],
    status: "not_started",
    clarificationAttempts: 0,
  });
  const requirements = [
    requirement("product_identity", "Product", "A supplier cannot quote without knowing the product.", ["product_type"], "What product would you like to source?"),
    requirement("use_case", "Use case", "Intended use can change construction, quality, and compliance requirements.", ["use_case"], "What will the product be used for?"),
    requirement("product_specification", "Product specification", "Material, variant, dimensions, or performance specifications determine what the supplier must make.", ["product_specification"], "What material, variant, or key specification do you need?"),
    requirement("customization", "Customization", "Artwork, logos, colors, and custom construction affect setup and pricing.", ["customization"], "Do you need any customization, artwork, logo, or specific colors?"),
    requirement("target_price", "Target price", "A target helps suppliers recommend feasible construction and quote options.", ["target_price"], "Do you have a target unit price or budget?"),
    requirement("quantity", "Quantity", "Total quantity and variant splits directly affect MOQ and unit pricing.", ["quantity"], "What total quantity do you need, including any split across variants?"),
    requirement("timeline", "Timeline", "Required delivery timing determines production and shipping feasibility.", ["timeline"], "When do you need the order delivered?"),
    requirement("destination", "Destination", "Country and postcode are needed for compliance and shipping estimates.", ["destination_country", "destination_postcode"], "Which country and postcode or city should the order ship to?"),
    requirement("compliance", "Certifications and compliance", "Product use and destination may require testing or certification.", ["compliance_preference"], "Do you have required certifications, or should suppliers follow the relevant standards for the product and destination?"),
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
  const system = `${PLANNER_SYSTEM_PROMPT}\n\n${SOURCING_PLAYBOOK}\n\n${ELIGIBILITY_PLAYBOOK}\n\nResearch findings (IDs are stable and may be referenced by requirements):\n${JSON.stringify(findings)}\n\nPrevious plan and confirmed state, if this is a replan:\n${previousPlanForPrompt ? JSON.stringify(previousPlanForPrompt) : "None"}\n\nCreate a quote-ready plan made of short, low-cognitive-load steps. Do not reduce the number of requirements by combining independent decisions. Preserve confirmed facts from the previous plan unless the conversation corrects them. A user declining or not knowing an answer can resolve a requirement. Essential requirements come first; optional requirements should normally be omitted. Use research finding IDs exactly as supplied.`;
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
    return { draft: ensureResearchCoverage(normalizePlanOutput(value, findings, sessionId, version, reason), findings), durationMs, systemPrompt: system };
  } catch (error) {
    console.warn("[planner-v3] Plan compilation fell back:", error instanceof Error ? error.message : "Unknown planner error");
    return { draft: ensureResearchCoverage(fallbackPlan(sessionId, version, reason, findings), findings), durationMs: Math.round(performance.now() - started), systemPrompt: system };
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
  const { error } = await adminSupabase().from("study_research_findings").upsert(rows, { onConflict: "session_id,plan_version,finding_id" });
  if (error) throw new Error(error.message);
}

export async function loadPlan(sessionId: string): Promise<SourcingPlan | null> {
  const { data, error } = await adminSupabase().from("study_plans").select("plan").eq("session_id", sessionId).order("version", { ascending: false }).limit(1).maybeSingle();
  if (error) throw new Error(error.message);
  return data?.plan as SourcingPlan | null;
}

function stabilizeBackgroundHandoff(requirements: PlanRequirement[], previousPlan: SourcingPlan | null) {
  if (!previousPlan?.currentRequirementId) return { requirements, currentRequirementId: null as string | null };
  const previousCurrent = previousPlan.requirements.find((requirement) => requirement.id === previousPlan.currentRequirementId);
  if (!previousCurrent) return { requirements, currentRequirementId: null as string | null };
  const active = requirements.find((requirement) => requirement.id === previousCurrent.id)
    || requirements.find((requirement) => requirement.requiredFactKeys.some((key) => previousCurrent.requiredFactKeys.includes(key)));
  if (!active) return { requirements, currentRequirementId: null as string | null };
  const terminalStatuses = new Set<RequirementStatus>(["completed", "user_does_not_know", "not_applicable"]);
  if (terminalStatuses.has(active.status)) return {
    requirements,
    currentRequirementId: requirements.find((requirement) => requirement.status === "in_progress")?.id
      || requirements.find((requirement) => requirement.status === "not_started")?.id
      || null,
  };
  const previousById = new Map(previousPlan.requirements.map((requirement) => [requirement.id, requirement]));
  const preserved = requirements.map((requirement) => {
    const prior = previousById.get(requirement.id);
    return prior && terminalStatuses.has(prior.status) ? { ...requirement, status: prior.status } : requirement;
  });
  const activeRequirement = { ...(preserved.find((requirement) => requirement.id === active.id) || active), status: "in_progress" as const };
  const before = preserved.filter((requirement) => requirement.id !== active.id && terminalStatuses.has(requirement.status));
  const after = preserved.filter((requirement) => requirement.id !== active.id && !terminalStatuses.has(requirement.status));
  return { requirements: [...before, activeRequirement, ...after], currentRequirementId: activeRequirement.id };
}

export async function createPlan(sessionId: string, messages: StudyMessage[], previousPlan: SourcingPlan | null = null, reason: string | null = null, options: { deferResearch?: boolean; researchFindings?: ResearchFinding[]; researchLatencyMs?: number; researchSystemPrompt?: string | null; plannerModel?: ModelKey; touchSessionActivity?: boolean; backgroundStartedAtMs?: number; backgroundReason?: string; preserveVisibleRequirement?: boolean } = {}): Promise<{ plan: SourcingPlan; timings: PlannerTimings }> {
  const version = (previousPlan?.version || 0) + 1;
  const research = options.researchFindings
      ? { findings: options.researchFindings, durationMs: options.researchLatencyMs || 0, systemPrompt: options.researchSystemPrompt || null }
      : options.deferResearch
      ? { findings: [], durationMs: 0, systemPrompt: null }
      : await runResearch(messages);
  const compiled = await compilePlan(sessionId, version, messages, research.findings, previousPlan, reason, options.plannerModel || "terra");
  const id = crypto.randomUUID();
  const plannerModel = options.plannerModel || "terra";
  const previousRequirements = new Map(previousPlan?.requirements.map((requirement) => [requirement.id, requirement]) || []);
  const mergedPlanFacts = mergeFacts(previousPlan?.facts || [], compiled.draft.facts);
  const preparedRequirements = compiled.draft.requirements.map((requirement) => ({
    ...requirement,
    clarificationAttempts: previousRequirements.get(requirement.id)?.clarificationAttempts || 0,
  }));
  const handoff = options.preserveVisibleRequirement ? stabilizeBackgroundHandoff(preparedRequirements, previousPlan) : null;
  const backgroundPreparation = options.backgroundStartedAtMs ? {
    reason: options.backgroundReason || reason || "Background plan refresh",
    startedAt: new Date(options.backgroundStartedAtMs).toISOString(),
    completedAt: new Date().toISOString(),
    durationMs: Math.max(0, Date.now() - options.backgroundStartedAtMs),
  } : undefined;
  const plan: SourcingPlan = {
    ...compiled.draft,
    id,
    facts: mergedPlanFacts,
    requirements: handoff?.requirements || preparedRequirements,
    currentRequirementId: handoff?.currentRequirementId || compiled.draft.currentRequirementId,
    debug: { plannerModel, plannerSystemPrompt: compiled.systemPrompt, researchSystemPrompt: research.systemPrompt, backgroundPreparation },
  };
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

export async function researchAndReplan(sessionId: string, reason = "Background supplier research") {
  const backgroundStartedAtMs = Date.now();
  const startingPlan = await loadPlan(sessionId);
  if (!startingPlan || !startingPlan.eligibility.allowed) return;
  const supabase = adminSupabase();
  const { data: initialRows, error: initialError } = await supabase.from("study_messages").select("*").eq("session_id", sessionId).order("ordinal");
  if (initialError) throw new Error(initialError.message);
  const research = await runResearch((initialRows || []) as StudyMessage[]);
  if (!research.findings.length) return;
  const latestPlan = await loadPlan(sessionId);
  if (!latestPlan) return;
  if (latestPlan.version !== startingPlan.version && reason === "Initial sourcing plan research") return;
  const { data: latestRows, error: latestError } = await supabase.from("study_messages").select("*").eq("session_id", sessionId).order("ordinal");
  if (latestError) throw new Error(latestError.message);
  const requirementMatches = new Map<string, string[]>();
  const unmatchedEssential: ResearchFinding[] = [];
  const knownFactKeys = new Set(latestPlan.facts.filter((fact) => fact.value.trim()).map((fact) => fact.key));
  for (const finding of research.findings) {
    const requiredKeys = finding.requiredFactKeys || [];
    let best: { id: string; score: number } | null = null;
    for (const requirement of latestPlan.requirements) {
      const score = requiredKeys.filter((key) => requirement.requiredFactKeys.includes(key)).length;
      if (!best || score > best.score) best = { id: requirement.id, score };
    }
    if (best && best.score > 0) requirementMatches.set(best.id, [...(requirementMatches.get(best.id) || []), finding.id]);
    const covered = requiredKeys.length > 0 && requiredKeys.every((key) => knownFactKeys.has(key) || latestPlan.requirements.some((requirement) => requirement.requiredFactKeys.includes(key)));
    if (finding.priority === "essential" && !covered) unmatchedEssential.push(finding);
  }
  if (!unmatchedEssential.length) {
    const enrichedPlan: SourcingPlan = {
      ...latestPlan,
      research: research.findings,
      requirements: latestPlan.requirements.map((requirement) => ({ ...requirement, researchFindingIds: [...new Set([...requirement.researchFindingIds, ...(requirementMatches.get(requirement.id) || [])])] })),
      debug: latestPlan.debug ? { ...latestPlan.debug, researchSystemPrompt: research.systemPrompt } : latestPlan.debug,
      updatedAt: new Date().toISOString(),
    };
    await saveResearch(enrichedPlan);
    await persistUpdatedPlan(enrichedPlan, { touchSessionActivity: false });
    await supabase.from("study_events").insert({
      kind: "plan_research",
      session_id: sessionId,
      model_key: "terra",
      topic_id: enrichedPlan.currentRequirementId,
      routing_reason: "planner_v3_background_enrichment",
      router_latency_ms: research.durationMs,
      duration_ms: 0,
      attempts: 1,
      success: true,
    });
    return;
  }
  const replanReason = `${reason}: supplier research found ${unmatchedEssential.length} uncovered essential requirement${unmatchedEssential.length === 1 ? "" : "s"}`;
  const replanned = await createPlan(sessionId, (latestRows || []) as StudyMessage[], latestPlan, replanReason, {
    researchFindings: research.findings,
    researchLatencyMs: research.durationMs,
    researchSystemPrompt: research.systemPrompt,
    touchSessionActivity: false,
    plannerModel: "terra",
    backgroundStartedAtMs,
    backgroundReason: reason,
    preserveVisibleRequirement: true,
  });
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

function uniqueFacts(facts: SourcingFact[]) {
  return [...new Map(facts.map((fact) => [fact.key, fact])).values()];
}

function contextArtifacts(plan: SourcingPlan, current: PlanRequirement | null, next: PlanRequirement | null): { nextQuestionBrief: NextQuestionBrief; factsLedger: FactsLedger } {
  const clarificationAttempts = current?.clarificationAttempts || 0;
  const clarificationsRemaining = current ? Math.max(0, 1 - clarificationAttempts) : 0;
  const selectedFacts = uniqueFacts(plan.facts);
  const findingIds = new Set([...(current?.researchFindingIds || []), ...(next?.researchFindingIds || [])]);
  const explicitlyLinked = plan.research.filter((finding) => findingIds.has(finding.id));
  const fallbackResearch = plan.research.filter((finding) => finding.priority !== "optional");
  const relevantResearch = [...new Map([...explicitlyLinked, ...fallbackResearch].map((finding) => [finding.id, finding])).values()].slice(0, 5);
  const unresolvedAfterNext = plan.requirements
    .filter((requirement) => ["not_started", "in_progress", "invalidated"].includes(requirement.status) && requirement.id !== current?.id && requirement.id !== next?.id)
    .slice(0, 5)
    .map((requirement) => requirement.label);

  const nextQuestionBrief: NextQuestionBrief = {
    sourcingGoal: plan.productSummary,
    currentTask: current ? {
      requirementId: current.id,
      label: current.label,
      supplierReason: current.supplierReason,
      suggestedQuestion: current.suggestedQuestion,
      completionRule: current.completionRule,
      requiredFactKeys: current.requiredFactKeys,
      clarificationAttempts,
      clarificationsRemaining,
    } : null,
    guidance: {
      watchFor: relevantResearch.map((finding) => `${finding.title}: ${finding.whyItMatters}`),
      allowedFollowUp: current
        ? clarificationsRemaining > 0
          ? `One targeted clarification remains. Ask it only for materially missing parts of this information group when the latest answer does not satisfy: ${current.completionRule}`
          : "No clarifications remain for this information group. Make reasonable working assumptions for unresolved required facts, state the assumptions to the user, say they can correct them at any time, and advance."
        : "Do not ask another sourcing question; summarize the quote-ready request.",
      doNotAskYet: unresolvedAfterNext,
    },
    ifResolved: next ? { requirementId: next.id, label: next.label, suggestedQuestion: next.suggestedQuestion } : null,
  };
  const factsLedger: FactsLedger = {
    userConfirmedAndCorrected: selectedFacts.filter((fact) => fact.source === "user" && fact.status === "confirmed"),
    relevantGuidanceAndInferences: selectedFacts.filter((fact) => (fact.source === "research" || fact.source === "inference" || fact.status === "inferred" || fact.status === "market_guidance") && fact.status !== "unknown"),
    explicitUnknowns: selectedFacts.filter((fact) => fact.status === "unknown"),
    relevantImageFacts: selectedFacts.filter((fact) => fact.source === "image"),
  };
  return { nextQuestionBrief, factsLedger };
}

function isDirectYesNoQuestion(question: string) {
  return /^(is|are|am|do|does|did|can|could|will|would|should|has|have)\b/i.test(question.trim());
}

function ambiguityTriggers(messages: StudyMessage[], current: PlanRequirement | null) {
  const latest = [...messages].reverse().find((message) => message.role === "user");
  const text = latest?.content.trim() || "";
  if (!text) return [];
  const triggers: string[] = [];
  const words = text.split(/\s+/).filter(Boolean);
  const vagueReference = /\b(this|that|it|that one|this one|the first one|the second one|same as before)\b/i.test(text);
  const correction = /\b(actually|instead|correction|change that|not .+ (?:but|instead)|i meant|rather than)\b/i.test(text);
  const compound = /;|\b(and also|also need|as well as|but also)\b/i.test(text);
  const preserveExisting = /\b(everything else|all else|the rest|keep (?:it|them|everything))\b.*\b(same|unchanged|as before)\b|\b(same as before|keep everything else)\b/i.test(text);
  const continueAfterCompletion = /^(?:so )?(?:now what|what(?:'s| is) next|what do we do next|continue|proceed|is that (?:all|everything)|are we done)\??$/i.test(text);
  if (vagueReference && words.length <= 8 && (!current || !isDirectYesNoQuestion(current.suggestedQuestion))) triggers.push("referential_answer");
  if (correction) triggers.push("possible_correction");
  if (compound) triggers.push("compound_answer");
  if (preserveExisting) triggers.push("preserve_existing_facts");
  if (!current) triggers.push("post_completion_message");
  if (continueAfterCompletion) triggers.push(current ? "resume_current_requirement" : "continue_after_completion");
  return [...new Set(triggers)];
}

async function evaluateAmbiguousTurn(args: { messages: StudyMessage[]; nextQuestionBrief: NextQuestionBrief; factsLedger: FactsLedger; triggers: string[] }) {
  const system = `${EVALUATOR_SYSTEM_PROMPT}\n\n<next_question_brief>\n${JSON.stringify(args.nextQuestionBrief)}\n</next_question_brief>\n\n<facts_and_clarifications>\n${JSON.stringify(args.factsLedger)}\n</facts_and_clarifications>\n\nAmbiguity triggers raised by the application: ${args.triggers.join(", ")}.`;
  const call = await structuredCall(async () => {
    const result = await generateText({
      model: aiModel("luna"),
      system,
      messages: await modelMessages(args.messages),
      output: Output.object({ schema: evaluatorOutputSchema }),
      maxRetries: 0,
    });
    return result.output;
  });
  return { ...call, systemPrompt: system };
}

function mergeFacts(existing: SourcingFact[], updates: SourcingFact[]) {
  const merged = new Map(existing.map((fact) => [fact.key, fact]));
  for (const fact of updates) merged.set(fact.key, fact);
  return [...merged.values()];
}

type CompletionValidation = { status: RequirementStatus; reason: string; missingFactKeys: string[] };

function validateCompletion(requirement: PlanRequirement | null, proposed: TurnOutput["currentRequirementStatus"], facts: SourcingFact[], allowInferred = false): CompletionValidation {
  if (!requirement) return { status: "completed", reason: "No unresolved requirement remained.", missingFactKeys: [] };
  if (proposed === "user_does_not_know" || proposed === "not_applicable") return { status: proposed, reason: `The requirement was explicitly resolved as ${proposed}.`, missingFactKeys: [] };
  const usableStatuses: SourcingFact["status"][] = allowInferred ? ["confirmed", "unknown", "inferred"] : ["confirmed", "unknown"];
  const usable = new Set(facts.filter((fact) => fact.value.trim() && usableStatuses.includes(fact.status)).map((fact) => fact.key));
  const missing = requirement.requiredFactKeys.filter((key) => !usable.has(key));
  if (proposed !== "completed") return { status: "in_progress", reason: "The model determined that clarification is still needed.", missingFactKeys: missing };
  return missing.length
    ? { status: "in_progress", reason: `Completion was rejected because required facts are missing: ${missing.join(", ")}.`, missingFactKeys: missing }
    : { status: "completed", reason: allowInferred ? "All required facts are present, including clearly labelled working assumptions." : "All required facts are present.", missingFactKeys: [] };
}

function humanizeFactKey(key: string) {
  return key.replace(/_/g, " ").replace(/\b\w/g, (letter) => letter.toUpperCase());
}

function workingAssumptionValue(key: string) {
  if (/price|budget/.test(key)) return "Open budget; ask suppliers for their best quote";
  if (/destination|country|postcode|postal|shipping/.test(key)) return "Exclude shipping from the initial quote until the destination is confirmed";
  if (/quantity|moq|order_volume/.test(key)) return "Use the supplier's standard MOQ for the initial quote";
  if (/timeline|delivery|lead_time/.test(key)) return "Use the supplier's standard production and delivery lead time";
  if (/certification|compliance|standard|testing/.test(key)) return "Supplier to recommend the applicable standards for the stated product, use, and destination";
  if (/dimension|width|height|length|depth|diameter|size|capacity/.test(key)) return "Use the supplier's standard size for the stated product and use";
  if (/material|grade|weight|gsm|finish|coating/.test(key)) return "Use the supplier's recommended standard material or finish for the stated product and use";
  if (/custom|artwork|logo|print/.test(key)) return "No customization assumed";
  if (/color|colour/.test(key)) return "Use a standard supplier-available colour";
  if (/packaging|packing/.test(key)) return "Use the supplier's standard packaging";
  return `Use the supplier's standard recommendation for ${key.replace(/_/g, " ")}`;
}

function acknowledgementBeforeQuestion(reply: string) {
  const questionIndex = reply.indexOf("?");
  if (questionIndex < 0) return reply.trim();
  const sentenceEnd = Math.max(reply.lastIndexOf(".", questionIndex), reply.lastIndexOf("!", questionIndex));
  if (sentenceEnd < 0) return "";
  return reply.slice(0, sentenceEnd + 1).trim().replace(/\s*\[[^\]]+\]\s*$/, "");
}

function completedConversationResponse() {
  return "Your sourcing brief is complete and all recorded decisions and working assumptions have been preserved. You can still correct any specific detail at any time; otherwise, the next step is to use the brief for supplier outreach and quotations.";
}

async function persistUpdatedPlan(plan: SourcingPlan, options: { touchSessionActivity?: boolean } = {}) {
  const { error } = await adminSupabase().from("study_plans").update({ plan, current_requirement_id: plan.currentRequirementId, status: plan.currentRequirementId ? "active" : "complete", updated_at: plan.updatedAt }).eq("id", plan.id);
  if (error) throw new Error(error.message);
  const sessionUpdate: Record<string, unknown> = { current_plan_id: plan.id, plan_version: plan.version, active_requirement_id: plan.currentRequirementId };
  if (options.touchSessionActivity !== false) sessionUpdate.updated_at = plan.updatedAt;
  const { error: sessionError } = await adminSupabase().from("study_sessions").update(sessionUpdate).eq("id", plan.sessionId).eq("plan_version", plan.version);
  if (sessionError) throw new Error(sessionError.message);
}

export async function runPlannedTurn(args: { sessionId: string; messages: StudyMessage[]; plan: SourcingPlan; override: Override; baseSystemPrompt: string; latestUserMessageId: string; initialTimings?: PlannerTimings }): Promise<TurnResult> {
  const backgroundPreparationLatencyMs = args.plan.debug?.backgroundPreparation?.surfacedAtMessageId
    ? 0
    : args.plan.debug?.backgroundPreparation?.durationMs || 0;
  const current = args.plan.requirements.find((requirement) => requirement.id === args.plan.currentRequirementId) || null;
  const currentIndex = current ? args.plan.requirements.findIndex((requirement) => requirement.id === current.id) : -1;
  const next = args.plan.requirements.slice(currentIndex + 1).find((requirement) => ["not_started", "in_progress", "invalidated"].includes(requirement.status)) || null;
  const artifacts = contextArtifacts(args.plan, current, next);
  const triggers = ambiguityTriggers(args.messages, current);
  const useFullTranscript = triggers.length > 0;
  const writerMessageRows = useFullTranscript ? args.messages : selectWriterMessages(args.messages);
  const writerMessages = messageTrace(writerMessageRows);
  const contextSnapshot = { ...artifacts, planVersion: args.plan.version, contextMode: useFullTranscript ? "full_transcript_recovery" : "focused_recent_turns" };
  const model: ModelKey = args.override === "automatic" ? "terra" : args.override;
  const priorClarificationAttempts = current?.clarificationAttempts || 0;
  const clarificationBudgetExhausted = Boolean(current && priorClarificationAttempts >= 1);
  let evaluatorTrace: TurnResult["evaluatorTrace"] = { ran: false, triggers, model: "luna", durationMs: 0, attempts: 0, systemPrompt: null, output: null, error: null };
  const isCompletedContinuation = triggers.includes("continue_after_completion");
  const isCurrentRequirementResume = triggers.includes("resume_current_requirement");
  const shouldRunEvaluator = triggers.some((trigger) => !["post_completion_message", "continue_after_completion", "resume_current_requirement"].includes(trigger));
  if (shouldRunEvaluator) {
    try {
      const evaluation = await evaluateAmbiguousTurn({ messages: args.messages, ...artifacts, triggers });
      evaluatorTrace = { ran: true, triggers, model: "luna", durationMs: evaluation.durationMs, attempts: evaluation.attempts, systemPrompt: evaluation.systemPrompt, output: evaluation.value, error: null };
    } catch (error) {
      evaluatorTrace = { ...evaluatorTrace, ran: true, error: error instanceof Error ? error.message : "Evaluator failed." };
    }
  }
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
      writerMessages,
      contextTokenEstimate: estimatedTokens({ system: args.baseSystemPrompt, writerMessages }),
      evaluatorTrace,
      timings: args.initialTimings || { plannerLatencyMs: 0, researchLatencyMs: 0 },
      backgroundPreparationLatencyMs,
    };
  }
  if (isCompletedContinuation) {
    const terminalPrompt = "Deterministic post-completion response: preserve the completed brief, invite specific corrections, and explain that it is ready for supplier outreach.";
    return {
      text: completedConversationResponse(),
      model,
      durationMs: evaluatorTrace.durationMs,
      attempts: 0,
      plan: args.plan,
      requirementId: null,
      proposedStatus: "completed",
      appliedStatus: "completed",
      decisionReason: "The plan was already complete and the user asked what happens next.",
      needsReplan: false,
      replanReason: null,
      factUpdates: [],
      contextSnapshot,
      writerSystemPrompt: terminalPrompt,
      writerMessages,
      contextTokenEstimate: estimatedTokens({ terminalPrompt, contextSnapshot, writerMessages }),
      evaluatorTrace,
      timings: args.initialTimings || { plannerLatencyMs: 0, researchLatencyMs: 0 },
      backgroundPreparationLatencyMs,
    };
  }
  if (isCurrentRequirementResume && current) {
    const resumePrompt = "Deterministic resume response: show the current planned question without changing conversation state.";
    return {
      text: `[${current.label}]\n${current.suggestedQuestion}`,
      model,
      durationMs: 0,
      attempts: 0,
      plan: args.plan,
      requirementId: current.id,
      proposedStatus: "in_progress",
      appliedStatus: "in_progress",
      decisionReason: "The user asked what happens next while a planned requirement was still pending.",
      needsReplan: false,
      replanReason: null,
      factUpdates: [],
      contextSnapshot,
      writerSystemPrompt: resumePrompt,
      writerMessages,
      contextTokenEstimate: estimatedTokens({ resumePrompt, contextSnapshot, writerMessages }),
      evaluatorTrace,
      timings: args.initialTimings || { plannerLatencyMs: 0, researchLatencyMs: 0 },
      backgroundPreparationLatencyMs,
    };
  }
  const evaluatorInstruction = evaluatorTrace.output
    ? `<evaluator_result>\n${JSON.stringify(evaluatorTrace.output)}\n</evaluator_result>\nUse this result as evidence when deciding whether to clarify, advance, or replan. The application's clarification budget is authoritative and overrides a recommendation to clarify again.`
    : "No separate evaluator was needed. Evaluate completion as part of your structured response.";
  const clarificationInstruction = clarificationBudgetExhausted
    ? "The one clarification for this information group has already been used. Do not ask about it again. For every unresolved required fact, choose a reasonable, specific working assumption, return it as an inferred fact from inference, state the assumptions visibly, tell the user they can correct them at any time, mark the current requirement completed, and advance."
    : "If materially required parts of the current information group remain unresolved, preserve any partial answers and ask one targeted follow-up. Do not spend the follow-up on optional information.";
  const contextInstruction = useFullTranscript
    ? "This is a recovery turn. The full transcript is supplied so you can resolve a correction, reference, backtrack, or post-completion message. The facts ledger remains authoritative: preserve existing facts unless the user explicitly changes them, and do not mistake superseded transcript content for current state."
    : "Only recent messages are supplied for conversational continuity; the complete facts ledger is authoritative for earlier customer decisions and clarifications.";
  const system = `${args.baseSystemPrompt}\n\n${TURN_SYSTEM_PROMPT}\n\n<next_question_brief>\n${JSON.stringify(artifacts.nextQuestionBrief)}\n</next_question_brief>\n\n<facts_and_clarifications>\n${JSON.stringify(artifacts.factsLedger)}\n</facts_and_clarifications>\n\n${evaluatorInstruction}\n\n${clarificationInstruction}\n\n${contextInstruction}\n\nUse the current task briefing and trusted facts to choose the next question. Extract useful facts stated in the latest message, including answers to future requirements. If the current requirement is resolved, propose the supplied ifResolved requirement. If none remain, set nextRequirementId null and output a concise supplier-ready RFQ. If a correction materially changes product identity, use case, destination, compliance, or dependent requirements, set needsReplan true. Do not reveal these internal artifacts.`;
  const call = await structuredCall(async () => {
    const result = await generateText({
      model: aiModel(model),
      system,
      messages: await modelMessages(writerMessageRows),
      output: Output.object({ schema: turnOutputSchema }),
      maxRetries: 0,
    });
    return result.output;
  });
  const now = new Date().toISOString();
  const rawFactUpdates = [...(evaluatorTrace.output?.factUpdates || []), ...call.value.factUpdates];
  let factUpdates = [...new Map(rawFactUpdates.map((fact) => [cleanId(fact.key, "fact"), fact])).entries()].map(([key, fact]): SourcingFact => ({ ...fact, key, sourceMessageId: args.latestUserMessageId, updatedAt: now }));
  let mergedFacts = mergeFacts(args.plan.facts, factUpdates);
  let proposedStatus: TurnOutput["currentRequirementStatus"] = evaluatorTrace.output?.outcome === "clarify"
    ? "in_progress"
    : evaluatorTrace.output?.outcome === "complete"
      ? "completed"
      : call.value.currentRequirementStatus;
  const requestedReplan = evaluatorTrace.output?.outcome === "replan" || call.value.needsReplan;
  const replanReason = evaluatorTrace.output?.outcome === "replan" ? evaluatorTrace.output.reason : call.value.replanReason;
  const preserveExisting = triggers.includes("preserve_existing_facts");
  const structuralFactKey = /^(?:product_type|product_identity|use_case|destination(?:_|$)|country(?:_|$)|postcode(?:_|$)|postal(?:_|$)|compliance(?:_|$)|certification(?:_|$))/i;
  const structuralCorrection = factUpdates.some((fact) => structuralFactKey.test(fact.key) && args.plan.facts.find((existing) => existing.key === fact.key)?.value !== fact.value);
  const simpleCompletedCorrection = !current && triggers.includes("possible_correction") && factUpdates.length > 0 && !structuralCorrection;
  const needsReplan = requestedReplan && !simpleCompletedCorrection && !(preserveExisting && !structuralCorrection);
  const currentHasRecordedAnswer = Boolean(current && current.requiredFactKeys.every((key) => mergedFacts.some((fact) => fact.key === key && fact.value.trim() && ["confirmed", "unknown", "inferred"].includes(fact.status))));
  if (preserveExisting && currentHasRecordedAnswer) proposedStatus = "completed";
  const mayApplyAssumptions = clarificationBudgetExhausted && !preserveExisting && !needsReplan && proposedStatus !== "user_does_not_know" && proposedStatus !== "not_applicable";
  let validation = validateCompletion(current, proposedStatus, mergedFacts, mayApplyAssumptions || (preserveExisting && currentHasRecordedAnswer));
  let forcedAdvance = false;
  let assumptionFacts = current
    ? mergedFacts.filter((fact) => current.requiredFactKeys.includes(fact.key) && fact.status === "inferred" && fact.value.trim())
    : [];
  if (mayApplyAssumptions && validation.status === "in_progress" && current) {
    const existingKeys = new Set(mergedFacts.filter((fact) => fact.value.trim() && ["confirmed", "unknown", "inferred"].includes(fact.status)).map((fact) => fact.key));
    const fallbackAssumptions: SourcingFact[] = current.requiredFactKeys
      .filter((key) => !existingKeys.has(key))
      .map((key) => ({
        key,
        label: humanizeFactKey(key),
        value: workingAssumptionValue(key),
        status: "inferred",
        source: "inference",
        sourceMessageId: args.latestUserMessageId,
        updatedAt: now,
      }));
    factUpdates = mergeFacts(factUpdates, fallbackAssumptions);
    mergedFacts = mergeFacts(args.plan.facts, factUpdates);
    assumptionFacts = mergedFacts.filter((fact) => current.requiredFactKeys.includes(fact.key) && fact.status === "inferred" && fact.value.trim());
    validation = validateCompletion(current, "completed", mergedFacts, true);
    if (validation.status === "completed") {
      forcedAdvance = true;
      validation = { ...validation, reason: "The clarification budget was exhausted, so unresolved facts were recorded as explicit working assumptions and the conversation advanced." };
    }
  }
  const usableFactKeys = new Set(mergedFacts.filter((fact) => fact.value.trim() && (fact.status === "confirmed" || fact.status === "unknown")).map((fact) => fact.key));
  const requirements = args.plan.requirements.map((requirement) => {
    if (requirement.id === current?.id) return {
      ...requirement,
      status: validation.status,
      clarificationAttempts: validation.status === "in_progress" ? priorClarificationAttempts + 1 : priorClarificationAttempts,
    };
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
  if (mayApplyAssumptions && validation.status === "completed" && (assumptionFacts.length || forcedAdvance)) {
    const activeNext = requirements.find((requirement) => requirement.id === currentRequirementId);
    responseText = assumptionFacts.length
      ? `I couldn’t fully confirm this, so I’ll proceed with these working assumptions for now: ${assumptionFacts.map((fact) => `${fact.label}: ${fact.value}`).join("; ")}. You can correct them at any time.`
      : `Thanks—I have enough information to proceed with ${current?.label.toLowerCase() || "this part"}. You can correct it at any time.`;
    if (activeNext) responseText += `\n\n[${activeNext.label}]\n${activeNext.suggestedQuestion}`;
    else responseText += "\n\nI’ll use these assumptions in the supplier brief.";
  }
  if (preserveExisting && validation.status === "completed") {
    const activeNext = requirements.find((requirement) => requirement.id === currentRequirementId);
    responseText = triggers.includes("possible_correction")
      ? "Your requested change has been recorded, and everything else remains as previously specified."
      : "Everything else remains as previously specified.";
    if (activeNext) responseText += `\n\n[${activeNext.label}]\n${activeNext.suggestedQuestion}`;
    else responseText += `\n\n${completedConversationResponse()}`;
  }
  await saveFacts(plan, args.latestUserMessageId);
  await persistUpdatedPlan(plan);
  const timings = args.initialTimings || { plannerLatencyMs: 0, researchLatencyMs: 0 };
  return {
    text: responseText,
    model,
    durationMs: call.durationMs + evaluatorTrace.durationMs,
    attempts: call.attempts,
    plan,
    requirementId: current?.id || null,
    proposedStatus,
    appliedStatus: validation.status,
    decisionReason: `${evaluatorTrace.output ? `Evaluator: ${evaluatorTrace.output.reason}` : call.value.completionReason} ${validation.reason}`.trim(),
    needsReplan,
    replanReason,
    factUpdates,
    contextSnapshot,
    writerSystemPrompt: system,
    writerMessages,
    contextTokenEstimate: estimatedTokens({ system, writerMessages }),
    evaluatorTrace,
    timings,
    backgroundPreparationLatencyMs,
  };
}

export async function recordTurnDecision(args: { sessionId: string; userMessageId: string; assistantMessageId: string; result: TurnResult; responseDurationMs?: number }) {
  const { result } = args;
  const { data, error } = await adminSupabase().from("study_turn_decisions").insert({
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
    context_snapshot: { ...result.contextSnapshot, _debug: { writerSystemPrompt: result.writerSystemPrompt, writerMessages: result.writerMessages, contextTokenEstimate: result.contextTokenEstimate, evaluatorTrace: result.evaluatorTrace } },
    fact_updates: result.factUpdates,
    planner_latency_ms: result.timings.plannerLatencyMs,
    research_latency_ms: result.timings.researchLatencyMs,
    response_latency_ms: args.responseDurationMs ?? result.durationMs,
  }).select("id").single();
  if (error || !data) throw new Error(error?.message || "Could not store the turn decision.");
  return data.id as string;
}
