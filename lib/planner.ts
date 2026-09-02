import { generateText, Output, stepCountIs, type ModelMessage } from "ai";
import { MAX_ATTEMPTS, UPLOAD_BUCKET } from "./config";
import { aiModel, hasLiveWebResearch, webResearchTool } from "./ai-provider";
import { ELIGIBILITY_PLAYBOOK, EVALUATOR_SYSTEM_PROMPT, PLANNER_SYSTEM_PROMPT, QUESTION_AUDIT_SYSTEM_PROMPT, RESEARCH_SYSTEM_PROMPT, SOURCING_PLAYBOOK, TURN_SYSTEM_PROMPT } from "./planner-prompts";
import { combinedResearchOutputSchema, evaluatorOutputSchema, planOutputSchema, questionAuditOutputSchema, turnOutputSchema, type EvaluatorOutput, type PlanOutput, type QuestionAuditOutput, type TurnOutput } from "./planner-schemas";
import { adminSupabase } from "./supabase";
import type { FactsLedger, ModelKey, NextQuestionBrief, Override, PlanRequirement, ResearchFinding, RequirementStatus, SourcingFact, SourcingPlan, StudyMessage } from "./types";

type PlannerTimings = { plannerLatencyMs: number; researchLatencyMs: number };
export type ResearchStream = ResearchFinding["stream"];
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
  servedFromPlan: boolean;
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
      if (error instanceof Error && (error.name === "AbortError" || /abort/i.test(error.message))) throw error;
      lastError = error;
      if (attempt < MAX_ATTEMPTS) await sleep(250 * 2 ** (attempt - 1));
    }
  }
  throw lastError instanceof Error ? lastError : new Error("The model could not complete this request.");
}

async function runResearch(messages: StudyMessage[], streams: ResearchStream[] = Object.keys(streamInstructions) as ResearchStream[], abortSignal?: AbortSignal) {
  const started = performance.now();
  const streamBrief = streams.map((stream) => `${stream}: ${streamInstructions[stream]}`).join("\n");
  const system = `${RESEARCH_SYSTEM_PROMPT}\n\nResearch only these streams in one coordinated pass and tag every finding with its stream:\n${streamBrief}\n\n${SOURCING_PLAYBOOK}\n\nDo not produce findings for streams that were not requested. Return only findings that could change the quote or prevent a supplier from quoting accurately. Maximum six findings per requested stream. ${hasLiveWebResearch() ? "Use web search and cite the strongest source for every finding." : "Live web search is unavailable. Return only cautious model-knowledge findings, with null source URLs and sourceType model_knowledge."}`;
  const webSearch = webResearchTool();
  const call = async () => {
    const common = {
      model: aiModel("terra"),
      system,
      messages: await modelMessages(messages),
      output: Output.object({ schema: combinedResearchOutputSchema }),
      maxRetries: 0,
      abortSignal,
    } as const;
    const result = webSearch
      ? await generateText({ ...common, tools: { web_search: webSearch }, stopWhen: stepCountIs(3) })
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
    const findings = value.filter((finding) => streams.includes(finding.stream)).map((finding): ResearchFinding => {
      const count = (counts.get(finding.stream) || 0) + 1;
      counts.set(finding.stream, count);
      return {
        ...finding,
        id: `${finding.stream}_${cleanId(finding.decisionAxis, String(count))}`,
        decisionAxis: finding.decisionAxis.trim(),
        requiredFactKeys: [...new Set(finding.requiredFactKeys.map((key) => cleanId(key, "fact")))],
      };
    });
    return { findings, durationMs: Math.round(performance.now() - started), systemPrompt: system };
  } catch (error) {
    if (abortSignal?.aborted) throw error;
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

function isGeneralComplianceRequirement(requirement: PlanRequirement) {
  const text = cleanId(`${requirement.id}_${requirement.label}_${requirement.requiredFactKeys.join("_")}`, "");
  const broadCheckpoint = /(?:^|_)(?:compliance|compliance_preference|compliance_requirements|certification_requirements|certifications_and_compliance)(?:_|$)/.test(text);
  const nicheException = /antimicrobial|antiviral|public_health|food_contact|healthcare|importer|duty|tax|claim/.test(text);
  return broadCheckpoint && !nicheException;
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
  if (!requirements.some(isGeneralComplianceRequirement)) additions.push(baselineRequirement("compliance", "Certifications and compliance", "Suppliers need to know whether specific certification or testing is required.", "compliance_preference", "Do you require any specific certifications or compliance documents for this product?"));
  return [...requirements, ...additions].map((requirement) => isGeneralComplianceRequirement(requirement)
    ? { ...requirement, priority: "essential" as const }
    : requirement);
}

function ensureResearchCoverage(draft: Omit<SourcingPlan, "id">, findings: ResearchFinding[]) {
  const facts = new Set(draft.facts.filter((fact) => fact.value.trim()).map((fact) => factConcept(fact.key)));
  const planned = new Set(draft.requirements.flatMap((requirement) => requirement.requiredFactKeys.map(factConcept)));
  const usedIds = new Set(draft.requirements.map((requirement) => requirement.id));
  const additions: PlanRequirement[] = [];
  for (const finding of findings.filter((candidate) => candidate.priority !== "optional" && candidate.applicability !== "not_applicable")) {
    const requiredKeys = [...new Set((finding.requiredFactKeys || []).map((key) => cleanId(key, "fact")))];
    const missingKeys = requiredKeys.filter((key) => !facts.has(factConcept(key)) && !planned.has(factConcept(key)));
    if (!missingKeys.length) continue;
    let id = cleanId(finding.decisionAxis || finding.title, missingKeys[0]);
    let suffix = 2;
    while (usedIds.has(id)) id = `${cleanId(finding.decisionAxis || finding.title, missingKeys[0])}_${suffix++}`;
    usedIds.add(id);
    missingKeys.forEach((key) => planned.add(factConcept(key)));
    additions.push({
      id,
      label: finding.decisionAxis || finding.title,
      rationale: finding.whyItMatters,
      supplierReason: finding.whyItMatters,
      priority: finding.priority,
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
  const facts = output.facts
    .filter((fact) => fact.status !== "unknown")
    .map((fact): SourcingFact => ({ ...fact, key: cleanId(fact.key, "fact"), sourceMessageId: null, updatedAt: now }));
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

async function compilePlan(sessionId: string, version: number, messages: StudyMessage[], findings: ResearchFinding[], previousPlan: SourcingPlan | null, reason: string | null, plannerModel: ModelKey = "terra", abortSignal?: AbortSignal) {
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
        abortSignal,
      });
      return result.output;
    });
    return { draft: ensureResearchCoverage(normalizePlanOutput(value, findings, sessionId, version, reason), findings), durationMs, systemPrompt: system };
  } catch (error) {
    if (abortSignal?.aborted) throw error;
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

async function loadStoredFacts(sessionId: string): Promise<SourcingFact[]> {
  const { data, error } = await adminSupabase().from("study_facts").select("fact_key,label,value,status,source,source_message_id,updated_at").eq("session_id", sessionId);
  if (error) throw new Error(error.message);
  return (data || []).map((row) => ({
    key: row.fact_key,
    label: row.label,
    value: row.value,
    status: row.status,
    source: row.source,
    sourceMessageId: row.source_message_id,
    updatedAt: row.updated_at,
  })) as SourcingFact[];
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
  const previousConcepts = new Set(previousCurrent.requiredFactKeys.map(factConcept));
  const active = requirements.find((requirement) => requirement.id === previousCurrent.id)
    || requirements.find((requirement) => requirement.requiredFactKeys.some((key) => previousConcepts.has(factConcept(key))));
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

export async function createPlan(sessionId: string, messages: StudyMessage[], previousPlan: SourcingPlan | null = null, reason: string | null = null, options: { deferResearch?: boolean; researchFindings?: ResearchFinding[]; researchLatencyMs?: number; researchSystemPrompt?: string | null; plannerModel?: ModelKey; touchSessionActivity?: boolean; backgroundStartedAtMs?: number; backgroundReason?: string; preserveVisibleRequirement?: boolean; researchStreams?: ResearchStream[]; abortSignal?: AbortSignal; completedResearchStage?: string } = {}): Promise<{ plan: SourcingPlan; timings: PlannerTimings }> {
  let statePlan = previousPlan;
  let version = (statePlan?.version || 0) + 1;
  const research = options.researchFindings
      ? { findings: options.researchFindings, durationMs: options.researchLatencyMs || 0, systemPrompt: options.researchSystemPrompt || null }
      : options.deferResearch
      ? { findings: [], durationMs: 0, systemPrompt: null }
      : await runResearch(messages, options.researchStreams, options.abortSignal);
  const compiled = await compilePlan(sessionId, version, messages, research.findings, statePlan, reason, options.plannerModel || "terra", options.abortSignal);
  if (options.backgroundStartedAtMs) {
    const freshestPlan = await loadPlan(sessionId);
    if (freshestPlan && (!statePlan || freshestPlan.version >= statePlan.version)) statePlan = freshestPlan;
    version = (statePlan?.version || 0) + 1;
  }
  const storedFacts = options.backgroundStartedAtMs ? await loadStoredFacts(sessionId) : [];
  const id = crypto.randomUUID();
  const plannerModel = options.plannerModel || "terra";
  const previousRequirements = new Map(statePlan?.requirements.map((requirement) => [requirement.id, requirement]) || []);
  const mergedPlanFacts = options.backgroundStartedAtMs
    ? mergeFacts(mergeFacts(compiled.draft.facts, statePlan?.facts || []), storedFacts)
    : mergeFacts(statePlan?.facts || [], compiled.draft.facts);
  const preparedRequirements = compiled.draft.requirements.map((requirement) => ({
    ...requirement,
    clarificationAttempts: previousRequirements.get(requirement.id)?.clarificationAttempts || 0,
  }));
  const reconciled = reconcileRequirementState(preparedRequirements, mergedPlanFacts);
  const handoff = options.preserveVisibleRequirement ? stabilizeBackgroundHandoff(reconciled.requirements, statePlan) : null;
  const finalRequirements = handoff?.requirements || reconciled.requirements;
  const finalCurrentRequirementId = handoff?.currentRequirementId || reconciled.currentRequirementId;
  const backgroundPreparation = options.backgroundStartedAtMs ? {
    reason: options.backgroundReason || reason || "Background plan refresh",
    startedAt: new Date(options.backgroundStartedAtMs).toISOString(),
    completedAt: new Date().toISOString(),
    durationMs: Math.max(0, Date.now() - options.backgroundStartedAtMs),
  } : undefined;
  const plan: SourcingPlan = {
    ...compiled.draft,
    id,
    version,
    facts: mergedPlanFacts,
    research: mergeResearchFindings(statePlan?.research || [], compiled.draft.research),
    requirements: finalRequirements,
    currentRequirementId: finalCurrentRequirementId,
    debug: {
      plannerModel,
      plannerSystemPrompt: compiled.systemPrompt,
      researchSystemPrompt: research.systemPrompt,
      researchStages: [...new Set([...(statePlan?.debug?.researchStages || []), ...(options.completedResearchStage ? [options.completedResearchStage] : [])])],
      backgroundPreparation,
    },
  };
  const supabase = adminSupabase();
  if (statePlan) await supabase.from("study_plans").update({ status: "superseded", updated_at: new Date().toISOString() }).eq("id", statePlan.id);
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

const backgroundPlanningJobs = new Map<string, { controller: AbortController; promise: Promise<void> }>();

function structuralResearchFingerprint(plan: SourcingPlan) {
  return plan.facts
    .filter((fact) => ["intended_use", "destination_country", "product_format"].includes(factConcept(fact.key)) || /product|type|identity|category|format|variant|subtype/.test(fact.key))
    .map((fact) => `${factConcept(fact.key)}=${fact.value.trim().toLowerCase()}`)
    .sort()
    .join("|");
}

function mergeResearchFindings(existing: ResearchFinding[], updates: ResearchFinding[]) {
  const merged = new Map(existing.map((finding) => [`${finding.stream}:${factConcept(finding.decisionAxis)}`, finding]));
  for (const finding of updates) merged.set(`${finding.stream}:${factConcept(finding.decisionAxis)}`, finding);
  return [...merged.values()];
}

function questionAuditFingerprint(plan: Pick<SourcingPlan, "requirements" | "facts">) {
  const requirements = plan.requirements.map((requirement) => ({
      id: requirement.id,
      label: requirement.label,
      requiredFactKeys: requirement.requiredFactKeys.map(factConcept).sort(),
      suggestedQuestion: requirement.suggestedQuestion,
    }));
  const context = plan.facts
    .filter((fact) => fact.status !== "unknown" && (["intended_use", "destination_country", "product_format"].includes(factConcept(fact.key)) || /product|type|identity|category|format|variant|subtype/.test(fact.key)))
    .map((fact) => `${factConcept(fact.key)}=${fact.value.trim().toLowerCase()}`)
    .sort();
  return JSON.stringify({ requirements, context });
}

function hasProductSpecificAuditContext(plan: SourcingPlan) {
  const unresolved = plan.requirements.filter((requirement) => !["completed", "user_does_not_know", "not_applicable"].includes(requirement.status));
  const requirementText = (requirement: PlanRequirement) => cleanId(`${requirement.id}_${requirement.label}_${requirement.requiredFactKeys.join("_")}`, "");
  const productFoundation = /(?:^|_)(?:product_(?:identity|category|type|format|variant|subtype)|(?:tissue|item|goods?)_(?:type|format|variant|subtype))(?:_|$)/;
  const useFoundation = /(?:^|_)(?:intended_use|use_case|product_use)(?:_|$)/;
  if (unresolved.some((requirement) => productFoundation.test(requirementText(requirement)) || useFoundation.test(requirementText(requirement)))) return false;
  const usableFacts = plan.facts.filter((fact) => fact.status !== "unknown" && fact.value.trim());
  const hasProduct = usableFacts.some((fact) => ["product_format"].includes(factConcept(fact.key)) || /product|type|identity|category|format|variant|subtype/.test(fact.key));
  const hasUse = usableFacts.some((fact) => factConcept(fact.key) === "intended_use");
  return hasProduct && hasUse;
}

async function runQuestionAudit(plan: SourcingPlan, messages: StudyMessage[], abortSignal?: AbortSignal) {
  const candidates = plan.requirements.filter((requirement) => !["completed", "user_does_not_know", "not_applicable"].includes(requirement.status)).map((requirement) => ({
    id: requirement.id,
    label: requirement.label,
    priority: requirement.priority,
    status: requirement.status,
    requiredFactKeys: requirement.requiredFactKeys,
    suggestedQuestion: requirement.suggestedQuestion,
    supplierReason: requirement.supplierReason,
  }));
  const facts = uniqueFacts(plan.facts).map(({ key, label, value, status, source }) => ({ key, label, value, status, source }));
  const research = plan.research.map(({ id, stream, title, detail, whyItMatters, priority, applicability, applicabilityReason, triggerConditions, decisionAxis, requiredFactKeys }) => ({
    id, stream, title, detail, whyItMatters, priority, applicability: applicability || "applicable", applicabilityReason: applicabilityReason || "Legacy finding; judge against current context.", triggerConditions: triggerConditions || [], decisionAxis, requiredFactKeys,
  }));
  const system = `${QUESTION_AUDIT_SYSTEM_PROMPT}\n\n<request_context>\n${JSON.stringify({ productSummary: plan.productSummary, facts, research, candidates })}\n</request_context>`;
  const call = await structuredCall(async () => {
    const result = await generateText({
      model: aiModel("terra"),
      system,
      messages: await modelMessages(messages.slice(-6)),
      output: Output.object({ schema: questionAuditOutputSchema }),
      maxRetries: 0,
      abortSignal,
    });
    return result.output;
  });
  return { ...call, systemPrompt: system };
}

function applyQuestionAudit(plan: SourcingPlan, audit: QuestionAuditOutput, metadata: { systemPrompt: string; durationMs: number; attempts: number; inputFingerprint: string }): SourcingPlan {
  const terminal = new Set<RequirementStatus>(["completed", "user_does_not_know", "not_applicable"]);
  const byId = new Map(plan.requirements.map((requirement) => [requirement.id, requirement]));
  const replacements = new Map<string, PlanRequirement>();
  const removed = new Set<string>();
  const processed = new Set<string>();
  const now = new Date().toISOString();

  for (const group of audit.groups) {
    const grouped = [...new Set(group.sourceRequirementIds)].flatMap((id) => byId.get(id) ? [byId.get(id)!] : []);
    if (!grouped.length || grouped.some((requirement) => processed.has(requirement.id))) continue;
    grouped.forEach((requirement) => processed.add(requirement.id));
    const protectedRequirement = grouped.find((requirement) => requirement.id === plan.currentRequirementId || terminal.has(requirement.status))
      || grouped.find(isGeneralComplianceRequirement);
    const base = protectedRequirement || grouped[0];
    const researchFindingIds = [...new Set(grouped.flatMap((requirement) => requirement.researchFindingIds))];

    if (protectedRequirement) {
      replacements.set(base.id, { ...base, researchFindingIds });
      grouped.filter((requirement) => requirement.id !== base.id).forEach((requirement) => removed.add(requirement.id));
      continue;
    }

    if (group.disposition === "ask_buyer" || group.disposition === "defer_until_context") {
      const requiredFactKeys = [...new Set(grouped.flatMap((requirement) => requirement.requiredFactKeys))].slice(0, 3);
      replacements.set(base.id, {
        ...base,
        requiredFactKeys,
        status: group.disposition === "defer_until_context" ? "deferred" : base.status === "deferred" ? "not_started" : base.status,
        suggestedQuestion: group.disposition === "ask_buyer" ? group.buyerQuestion || base.suggestedQuestion : base.suggestedQuestion,
        researchFindingIds,
      });
      grouped.filter((requirement) => requirement.id !== base.id).forEach((requirement) => removed.add(requirement.id));
      continue;
    }

    grouped.forEach((requirement) => removed.add(requirement.id));
  }

  const requirements = plan.requirements.flatMap((requirement) => removed.has(requirement.id)
    ? []
    : [replacements.get(requirement.id) || requirement]);
  const reconciled = reconcileRequirementState(requirements, plan.facts);
  const audited: SourcingPlan = {
    ...plan,
    requirements: reconciled.requirements,
    currentRequirementId: reconciled.currentRequirementId,
    updatedAt: now,
  };
  const outputFingerprint = questionAuditFingerprint(audited);
  audited.debug = {
    ...(audited.debug || { plannerModel: "terra", plannerSystemPrompt: "", researchSystemPrompt: null }),
    questionAudit: {
      model: "terra",
      systemPrompt: metadata.systemPrompt,
      inputFingerprint: metadata.inputFingerprint,
      outputFingerprint,
      durationMs: metadata.durationMs,
      attempts: metadata.attempts,
      groups: audit.groups,
    },
  };
  return audited;
}

async function auditCurrentQuestionPlan(sessionId: string, abortSignal?: AbortSignal) {
  let base = await loadPlan(sessionId);
  if (!base || !base.eligibility.allowed) return base;
  if (!hasProductSpecificAuditContext(base)) return base;
  const inputFingerprint = questionAuditFingerprint(base);
  if (base.debug?.questionAudit && [base.debug.questionAudit.inputFingerprint, base.debug.questionAudit.outputFingerprint].includes(inputFingerprint)) return base;
  const { data, error } = await adminSupabase().from("study_messages").select("*").eq("session_id", sessionId).order("ordinal");
  if (error) throw new Error(error.message);
  const audit = await runQuestionAudit(base, (data || []) as StudyMessage[], abortSignal);
  if (abortSignal?.aborted) throw new DOMException("Background planning was superseded.", "AbortError");
  let latest = await loadPlan(sessionId);
  if (!latest) return null;
  if (questionAuditFingerprint(latest) !== inputFingerprint) return latest;
  let audited = applyQuestionAudit(latest, audit.value, { ...audit, inputFingerprint });
  if (!(await persistBackgroundPlan(audited, latest.updatedAt))) {
    latest = await loadPlan(sessionId);
    if (!latest || questionAuditFingerprint(latest) !== inputFingerprint) return latest;
    audited = applyQuestionAudit(latest, audit.value, { ...audit, inputFingerprint });
    if (!(await persistBackgroundPlan(audited, latest.updatedAt))) return await loadPlan(sessionId);
  }
  await saveFacts(audited);
  await adminSupabase().from("study_events").insert({
    kind: "plan_question_audit",
    session_id: sessionId,
    model_key: "terra",
    topic_id: audited.currentRequirementId,
    routing_reason: "planner_v3_background_question_audit",
    router_latency_ms: audit.durationMs,
    duration_ms: 0,
    attempts: audit.attempts,
    success: true,
  });
  return audited;
}

async function performResearchAndReplan(sessionId: string, reason: string, stage: string, streams: ResearchStream[], abortSignal: AbortSignal, force = false) {
  const backgroundStartedAtMs = Date.now();
  const startingPlan = await loadPlan(sessionId);
  if (!startingPlan || !startingPlan.eligibility.allowed) return;
  if (stage === "product_requirements" && !hasProductSpecificAuditContext(startingPlan)) return;
  const startingFingerprint = structuralResearchFingerprint(startingPlan);
  if (!force && startingPlan.debug?.researchStages?.includes(stage)) return;
  const supabase = adminSupabase();
  const { data: initialRows, error: initialError } = await supabase.from("study_messages").select("*").eq("session_id", sessionId).order("ordinal");
  if (initialError) throw new Error(initialError.message);
  const researchResult = await runResearch((initialRows || []) as StudyMessage[], streams, abortSignal);
  const findings = stage === "product_requirements"
    ? researchResult.findings.filter((finding) => !finding.requiredFactKeys.some((key) => /quantity|volume|moq|price|budget|delivery|destination|timeline|lead_time|certification|compliance|artwork|branding|custom/i.test(key)))
    : researchResult.findings;
  const research = { ...researchResult, findings };
  if (abortSignal.aborted) throw new DOMException("Background planning was superseded.", "AbortError");
  if (!research.findings.length) return;
  const latestPlan = await loadPlan(sessionId);
  if (!latestPlan) return;
  if (startingFingerprint !== structuralResearchFingerprint(latestPlan)) throw new DOMException("Background planning was superseded by a structural change.", "AbortError");
  if (!force && latestPlan.debug?.researchStages?.includes(stage)) return;
  const { data: latestRows, error: latestError } = await supabase.from("study_messages").select("*").eq("session_id", sessionId).order("ordinal");
  if (latestError) throw new Error(latestError.message);
  const combinedResearch = mergeResearchFindings(latestPlan.research || [], research.findings);
  const unmatchedCandidates: ResearchFinding[] = [];
  for (const finding of research.findings) {
    const requiredKeys = finding.requiredFactKeys || [];
    const covered = requiredKeys.length > 0 && requiredKeys.every((key) => latestPlan.facts.some((fact) => factSatisfies(key, fact)) || latestPlan.requirements.some((requirement) => requirement.requiredFactKeys.some((plannedKey) => factConcept(plannedKey) === factConcept(key))));
    if (finding.priority !== "optional" && finding.applicability !== "not_applicable" && !covered) unmatchedCandidates.push(finding);
  }
  if (!unmatchedCandidates.length) {
    const enrich = (base: SourcingPlan): SourcingPlan => ({
      ...base,
      research: mergeResearchFindings(base.research || [], research.findings),
      requirements: base.requirements.map((requirement) => {
        const concepts = new Set(requirement.requiredFactKeys.map(factConcept));
        const matchingIds = research.findings.filter((finding) => finding.requiredFactKeys.some((key) => concepts.has(factConcept(key)))).map((finding) => finding.id);
        return { ...requirement, researchFindingIds: [...new Set([...requirement.researchFindingIds, ...matchingIds])] };
      }),
      debug: base.debug ? { ...base.debug, researchSystemPrompt: research.systemPrompt, researchStages: [...new Set([...(base.debug.researchStages || []), stage])] } : base.debug,
      updatedAt: new Date().toISOString(),
    });
    let basePlan = latestPlan;
    let enrichedPlan = enrich(basePlan);
    if (!(await persistBackgroundPlan(enrichedPlan, basePlan.updatedAt))) {
      const freshPlan = await loadPlan(sessionId);
      if (!freshPlan || startingFingerprint !== structuralResearchFingerprint(freshPlan)) throw new DOMException("Background planning was superseded by a structural change.", "AbortError");
      basePlan = freshPlan;
      enrichedPlan = enrich(basePlan);
      if (!(await persistBackgroundPlan(enrichedPlan, basePlan.updatedAt))) throw new DOMException("Background planning was superseded by a newer conversation turn.", "AbortError");
    }
    await saveResearch(enrichedPlan);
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
  if (!force) {
    const prepare = async (base: SourcingPlan): Promise<SourcingPlan> => {
      const latestFacts = mergeFacts(base.facts, await loadStoredFacts(sessionId));
      const existingConcepts = new Set(base.requirements.flatMap((requirement) => requirement.requiredFactKeys.map(factConcept)));
      const additions: PlanRequirement[] = research.findings.filter((finding) => finding.priority !== "optional" && finding.applicability !== "not_applicable").flatMap((finding) => {
        const missingKeys = (finding.requiredFactKeys || []).filter((key) => !latestFacts.some((fact) => factSatisfies(key, fact)) && !existingConcepts.has(factConcept(key)));
        if (!missingKeys.length) return [];
        missingKeys.forEach((key) => existingConcepts.add(factConcept(key)));
        return [{
          id: cleanId(`${stage}_${finding.decisionAxis}`, `${stage}_requirement`),
          label: finding.decisionAxis,
          rationale: finding.whyItMatters,
          supplierReason: finding.whyItMatters,
          priority: finding.priority,
          requiredFactKeys: missingKeys,
          optionalFactKeys: [],
          completionRule: `The required facts (${missingKeys.join(", ")}) are confirmed, explicitly unknown, supplier-recommended, or not applicable.`,
          dependencies: [],
          suggestedQuestion: finding.suggestedQuestion,
          ownerModel: "terra" as const,
          researchFindingIds: [finding.id],
          status: "not_started" as const,
          clarificationAttempts: 0,
        }];
      });
      const currentIndex = base.requirements.findIndex((requirement) => requirement.id === base.currentRequirementId);
      const requirementsWithResearch = currentIndex >= 0
        ? [...base.requirements.slice(0, currentIndex + 1), ...additions, ...base.requirements.slice(currentIndex + 1)]
        : [...additions, ...base.requirements];
      const reconciled = reconcileRequirementState(requirementsWithResearch, latestFacts);
      const candidate: SourcingPlan = {
        ...base,
        facts: latestFacts,
        research: mergeResearchFindings(base.research || [], research.findings),
        requirements: reconciled.requirements,
        currentRequirementId: reconciled.currentRequirementId,
        debug: base.debug ? {
          ...base.debug,
          researchSystemPrompt: research.systemPrompt,
          researchStages: [...new Set([...(base.debug.researchStages || []), stage])],
          backgroundPreparation: {
            reason,
            startedAt: new Date(backgroundStartedAtMs).toISOString(),
            completedAt: new Date().toISOString(),
            durationMs: Math.max(0, Date.now() - backgroundStartedAtMs),
          },
        } : base.debug,
        updatedAt: new Date().toISOString(),
      };
      const inputFingerprint = questionAuditFingerprint(candidate);
      try {
        const audit = await runQuestionAudit(candidate, (latestRows || []) as StudyMessage[], abortSignal);
        return applyQuestionAudit(candidate, audit.value, { ...audit, inputFingerprint });
      } catch (error) {
        if (abortSignal.aborted) throw error;
        console.warn("[planner-v3] Research-question audit failed open:", error instanceof Error ? error.message : "Unknown question-audit error");
        return candidate;
      }
    };
    let basePlan = latestPlan;
    let preparedPlan = await prepare(basePlan);
    if (!(await persistBackgroundPlan(preparedPlan, basePlan.updatedAt))) {
      const freshPlan = await loadPlan(sessionId);
      if (!freshPlan || startingFingerprint !== structuralResearchFingerprint(freshPlan)) throw new DOMException("Background planning was superseded by a structural change.", "AbortError");
      basePlan = freshPlan;
      preparedPlan = await prepare(basePlan);
      if (!(await persistBackgroundPlan(preparedPlan, basePlan.updatedAt))) throw new DOMException("Background planning was superseded by a newer conversation turn.", "AbortError");
    }
    await Promise.all([saveFacts(preparedPlan), saveResearch(preparedPlan)]);
    await supabase.from("study_events").insert({
      kind: "plan_research",
      session_id: sessionId,
      model_key: "terra",
      topic_id: preparedPlan.currentRequirementId,
      routing_reason: `planner_v3_background_${stage}`,
      router_latency_ms: research.durationMs,
      duration_ms: 0,
      attempts: 1,
      success: true,
    });
    return;
  }
  const replanReason = `${reason}: supplier research found ${unmatchedCandidates.length} uncovered essential or quote-affecting requirement${unmatchedCandidates.length === 1 ? "" : "s"}`;
  const replanned = await createPlan(sessionId, (latestRows || []) as StudyMessage[], latestPlan, replanReason, {
    researchFindings: combinedResearch,
    researchLatencyMs: research.durationMs,
    researchSystemPrompt: research.systemPrompt,
    touchSessionActivity: false,
    plannerModel: "terra",
    backgroundStartedAtMs,
    backgroundReason: reason,
    preserveVisibleRequirement: true,
    abortSignal,
    completedResearchStage: stage,
  });
  const auditedPlan = await auditCurrentQuestionPlan(sessionId, abortSignal) || replanned.plan;
  await supabase.from("study_events").insert({
    kind: "plan_research",
    session_id: sessionId,
    model_key: "terra",
    topic_id: auditedPlan.currentRequirementId,
    routing_reason: "planner_v3_background_research",
    router_latency_ms: research.durationMs + replanned.timings.plannerLatencyMs,
    duration_ms: 0,
    attempts: 1,
    success: true,
  });
}

export async function researchAndReplan(sessionId: string, reason = "Background supplier research", options: { stage?: string; streams?: ResearchStream[]; cancelExisting?: boolean; force?: boolean } = {}) {
  const existing = backgroundPlanningJobs.get(sessionId);
  if (existing) {
    if (options.cancelExisting) existing.controller.abort();
    try { await existing.promise; } catch { /* a superseded background job is expected */ }
  }
  const controller = new AbortController();
  const stage = options.stage || "product_requirements";
  const streams = options.streams || ["quote_requirements", "product_edge_cases"];
  const promise = (async () => {
    try { await auditCurrentQuestionPlan(sessionId, controller.signal); }
    catch (error) {
      if (controller.signal.aborted) throw error;
      console.warn("[planner-v3] Question audit failed open:", error instanceof Error ? error.message : "Unknown question-audit error");
    }
    await performResearchAndReplan(sessionId, reason, stage, streams, controller.signal, Boolean(options.force));
  })();
  backgroundPlanningJobs.set(sessionId, { controller, promise });
  try {
    await promise;
  } finally {
    if (backgroundPlanningJobs.get(sessionId)?.promise === promise) backgroundPlanningJobs.delete(sessionId);
  }
}

function uniqueFacts(facts: SourcingFact[]) {
  return [...new Map(facts.map((fact) => [fact.key, fact])).values()];
}

function contextArtifacts(plan: SourcingPlan, current: PlanRequirement | null, next: PlanRequirement | null): { nextQuestionBrief: NextQuestionBrief; factsLedger: FactsLedger } {
  const clarificationAttempts = current?.clarificationAttempts || 0;
  const clarificationsRemaining = current ? Math.max(0, 1 - clarificationAttempts) : 0;
  const selectedFacts = uniqueFacts(plan.facts).filter((fact) => !(fact.status === "unknown" && !fact.sourceMessageId && /^(?:unknown|not (?:provided|specified|known)|tbd|to be (?:confirmed|decided))\b/i.test(fact.value.trim())));
  const findingIds = new Set([...(current?.researchFindingIds || []), ...(next?.researchFindingIds || [])]);
  const explicitlyLinked = plan.research.filter((finding) => findingIds.has(finding.id));
  const relevantResearch = explicitlyLinked.slice(0, 3);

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
      doNotAskYet: [],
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

function factConcept(key: string) {
  const normalized = cleanId(key, key);
  if (/antimicrobial|anti_microbial|antiviral|anti_viral|germ_(?:protection|claim)|public_health_claim|disease_(?:protection|claim)|bacteria_(?:protection|claim)|virus_(?:protection|claim)/.test(normalized)) return "special_claims_antimicrobial";
  if (/ply/.test(normalized)) return "ply_count";
  if (/basis_weight|paper_weight|gsm/.test(normalized)) return "basis_weight";
  if (/fiber|fibre|pulp|material/.test(normalized)) return "material";
  if (/(?:sheet|tissue)_(dimensions|size)|finished_sheet_size/.test(normalized)) return "sheet_dimensions";
  if (/sheet_width/.test(normalized)) return "sheet_width";
  if (/sheet_(length|height)/.test(normalized)) return "sheet_length";
  if (/tissue_format|supply_format|product_format/.test(normalized)) return "product_format";
  if (/sheets_per_(pack|box)|tissues_per_(pack|box)|pack_count/.test(normalized)) return "units_per_pack";
  if (/^(?:total_)?(?:order_)?quantity$|total_(?:box|pack|unit)_quantity/.test(normalized)) return "order_quantity";
  if (/intended_use|tissue_use|product_use|use_case/.test(normalized)) return "intended_use";
  if (/customization|customisation|branding_requirement|artwork|logo|print/.test(normalized)) return "customization";
  if (/delivery_timeline|required_(?:arrival|delivery|in_hand)_date|lead_time|timeline_(?:acceptable|flexibility)|four_week_timeline/.test(normalized)) return "delivery_timeline";
  if (/certification|compliance|required_certifications/.test(normalized)) return "compliance";
  if (/target.*(?:price|budget)|budget_status|commercial_target/.test(normalized)) return "budget";
  if (/destination_country|delivery_country|ship_to_country/.test(normalized)) return "destination_country";
  if (/postcode|postal_code|zip_code/.test(normalized)) return "destination_postcode";
  return normalized;
}

function factSatisfies(requiredKey: string, fact: SourcingFact, allowInferred = true) {
  if (!fact.value.trim() || !["confirmed", "unknown", ...(allowInferred ? ["inferred" as const] : [])].includes(fact.status as "confirmed" | "unknown" | "inferred")) return false;
  const required = factConcept(requiredKey);
  const actual = factConcept(fact.key);
  if (required === actual) return true;
  if ((required === "sheet_width" || required === "sheet_length") && actual === "sheet_dimensions") return fact.status === "unknown" || /supplier|recommend|standard|open/i.test(fact.value);
  return false;
}

function factsSatisfyRequirement(requirement: PlanRequirement, facts: SourcingFact[]) {
  return requirement.requiredFactKeys.length > 0 && requirement.requiredFactKeys.every((key) => facts.some((fact) => factSatisfies(key, fact)));
}

function reconcileRequirementState(requirements: PlanRequirement[], facts: SourcingFact[]) {
  const deduplicated = [...new Map(requirements.map((requirement) => [
    [...new Set(requirement.requiredFactKeys.map(factConcept))].sort().join("|") || requirement.id,
    requirement,
  ])).values()];
  const reconciled = deduplicated.map((requirement) => factsSatisfyRequirement(requirement, facts)
    ? { ...requirement, status: "completed" as const }
    : requirement);
  const current = reconciled.find((requirement) => requirement.status === "in_progress")
    || reconciled.find((requirement) => requirement.status === "not_started" || requirement.status === "invalidated")
    || null;
  return {
    requirements: reconciled.map((requirement) => requirement.id === current?.id && requirement.status !== "in_progress" ? { ...requirement, status: "in_progress" as const } : requirement),
    currentRequirementId: current?.id || null,
  };
}

type CompletionValidation = { status: RequirementStatus; reason: string; missingFactKeys: string[] };

function validateCompletion(requirement: PlanRequirement | null, proposed: TurnOutput["currentRequirementStatus"], facts: SourcingFact[], allowInferred = false): CompletionValidation {
  if (!requirement) return { status: "completed", reason: "No unresolved requirement remained.", missingFactKeys: [] };
  if (proposed === "user_does_not_know" || proposed === "not_applicable") return { status: proposed, reason: `The requirement was explicitly resolved as ${proposed}.`, missingFactKeys: [] };
  const missing = requirement.requiredFactKeys.filter((key) => !facts.some((fact) => factSatisfies(key, fact, allowInferred)));
  if (proposed !== "completed") return { status: "in_progress", reason: "The model determined that clarification is still needed.", missingFactKeys: missing };
  return missing.length
    ? { status: "in_progress", reason: `Completion was rejected because required facts are missing: ${missing.join(", ")}.`, missingFactKeys: missing }
    : { status: "completed", reason: allowInferred ? "All required facts are present, including clearly labelled working assumptions." : "All required facts are present.", missingFactKeys: [] };
}

function humanizeFactKey(key: string) {
  return key.replace(/_/g, " ").replace(/\b\w/g, (letter) => letter.toUpperCase());
}

function extractQuantityUnit(...values: Array<string | null | undefined>) {
  const text = values.filter(Boolean).join(" ").toLowerCase();
  const normalize = (raw: string) => {
    const unit = raw.toLowerCase().replace(/\s+/g, " ");
    if (/^box/.test(unit)) return "boxes";
    if (/^pack/.test(unit)) return "packs";
    if (/^(?:piece|pc)/.test(unit)) return "pieces";
    if (/^unit/.test(unit)) return "units";
    if (/^roll/.test(unit)) return "rolls";
    if (/^carton/.test(unit)) return "cartons";
    if (/^case/.test(unit)) return "cases";
    if (/^bag/.test(unit)) return "bags";
    if (/^pallet/.test(unit)) return "pallets";
    if (/^(?:kilogram|kg)/.test(unit)) return "kg";
    if (/^(?:metric ton|tonne)/.test(unit)) return "tonnes";
    return "tons";
  };
  const units = new Set([...text.matchAll(/\b(box(?:es)?|packs?|pieces?|pcs?|units?|rolls?|cartons?|cases?|bags?|pallets?|kilograms?|kgs?|metric\s+tons?|tonnes?|tons?)\b/gi)].map((match) => normalize(match[1])));
  return units.size === 1 ? [...units][0] : null;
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

async function persistBackgroundPlan(plan: SourcingPlan, expectedUpdatedAt: string) {
  const supabase = adminSupabase();
  const { data, error } = await supabase.from("study_plans")
    .update({ plan, current_requirement_id: plan.currentRequirementId, status: plan.currentRequirementId ? "active" : "complete", updated_at: plan.updatedAt })
    .eq("id", plan.id)
    .eq("updated_at", expectedUpdatedAt)
    .select("id")
    .maybeSingle();
  if (error) throw new Error(error.message);
  if (!data) return false;
  const { error: sessionError } = await supabase.from("study_sessions")
    .update({ current_plan_id: plan.id, plan_version: plan.version, active_requirement_id: plan.currentRequirementId })
    .eq("id", plan.sessionId)
    .eq("current_plan_id", plan.id);
  if (sessionError) throw new Error(sessionError.message);
  return true;
}

export async function runPlannedTurn(args: { sessionId: string; messages: StudyMessage[]; plan: SourcingPlan; override: Override; baseSystemPrompt: string; latestUserMessageId: string; initialTimings?: PlannerTimings }): Promise<TurnResult> {
  const backgroundPreparationLatencyMs = args.plan.debug?.backgroundPreparation?.surfacedAtMessageId
    ? 0
    : args.plan.debug?.backgroundPreparation?.durationMs || 0;
  const current = args.plan.requirements.find((requirement) => requirement.id === args.plan.currentRequirementId) || null;
  const currentIndex = current ? args.plan.requirements.findIndex((requirement) => requirement.id === current.id) : -1;
  const next = args.plan.requirements.slice(currentIndex + 1).find((requirement) => ["not_started", "in_progress", "invalidated"].includes(requirement.status) && !factsSatisfyRequirement(requirement, args.plan.facts)) || null;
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
  const latestUserMessage = [...args.messages].reverse().find((message) => message.role === "user");
  const latestAssistantMessage = [...args.messages].reverse().find((message) => message.role === "assistant");
  const latestText = latestUserMessage?.content.trim() || "";
  const explicitUncertainty = /\b(?:don['’]?t know|do not know|not sure|no preference|you decide|you tell me|up to you|(?:what|which|can you|could you|would you) (?:do you )?(?:recommend|suggest)|ask (?:the )?suppliers?|supplier (?:can|should|to) (?:decide|recommend|confirm))\b/i.test(latestText);
  const directSingleFactAnswer = Boolean(
    current
    && next
    && current.requiredFactKeys.length === 1
    && latestText
    && latestText.length <= 100
    && latestText.split(/\s+/).length <= 14
    && !latestText.includes("?")
    && !latestUserMessage?.image_object_path
    && !triggers.length
    && !explicitUncertainty
    && !(args.initialTimings?.plannerLatencyMs)
  );
  if (directSingleFactAnswer && current && next) {
    const now = new Date().toISOString();
    const inheritedQuantityUnit = factConcept(current.requiredFactKeys[0]) === "order_quantity"
      ? extractQuantityUnit(latestText) || extractQuantityUnit(latestAssistantMessage?.content) || extractQuantityUnit(current.suggestedQuestion)
      : null;
    const factUpdate: SourcingFact = {
      key: current.requiredFactKeys[0],
      label: humanizeFactKey(current.requiredFactKeys[0]),
      value: inheritedQuantityUnit && !extractQuantityUnit(latestText) ? `${latestText} ${inheritedQuantityUnit}` : latestText,
      status: "confirmed",
      source: "user",
      sourceMessageId: args.latestUserMessageId,
      updatedAt: now,
    };
    const mergedFacts = mergeFacts(args.plan.facts, [factUpdate]);
    const directNext = args.plan.requirements.slice(currentIndex + 1).find((requirement) => ["not_started", "in_progress", "invalidated"].includes(requirement.status) && !factsSatisfyRequirement(requirement, mergedFacts)) || null;
    if (directNext) {
      const requirements = args.plan.requirements.map((requirement) => requirement.id === current.id
        ? { ...requirement, status: "completed" as const }
        : requirement.id === directNext.id
          ? { ...requirement, status: "in_progress" as const }
          : factsSatisfyRequirement(requirement, mergedFacts)
            ? { ...requirement, status: "completed" as const }
            : requirement);
      const plan: SourcingPlan = { ...args.plan, facts: mergedFacts, requirements, currentRequirementId: directNext.id, updatedAt: now };
      await saveFacts(plan, args.latestUserMessageId);
      await persistUpdatedPlan(plan);
      const deterministicPrompt = "Deterministic plan response: record the clear single-fact answer and serve the next prepared question without calling a language model.";
      return {
        text: `Noted: ${latestText}.\n\n[${directNext.label}]\n${directNext.suggestedQuestion}`,
        model,
        durationMs: 0,
        attempts: 0,
        plan,
        requirementId: current.id,
        proposedStatus: "completed",
        appliedStatus: "completed",
        decisionReason: "A clear single-fact answer was recorded deterministically and the next planned question was served directly.",
        needsReplan: false,
        replanReason: null,
        factUpdates: [factUpdate],
        contextSnapshot,
        writerSystemPrompt: deterministicPrompt,
        writerMessages,
        contextTokenEstimate: 0,
        evaluatorTrace,
        timings: args.initialTimings || { plannerLatencyMs: 0, researchLatencyMs: 0 },
        backgroundPreparationLatencyMs,
        servedFromPlan: true,
      };
    }
  }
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
      servedFromPlan: false,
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
      servedFromPlan: true,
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
      servedFromPlan: true,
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
  const quantityFact = factUpdates.find((fact) => factConcept(fact.key) === "order_quantity" && fact.value.trim());
  const existingQuantityUnit = factUpdates.find((fact) => /^(?:order_)?quantity_unit$/.test(cleanId(fact.key, fact.key)) && fact.value.trim());
  if (quantityFact && !existingQuantityUnit) {
    const inheritedQuantityUnit = extractQuantityUnit(quantityFact.value)
      || extractQuantityUnit(latestText)
      || extractQuantityUnit(latestAssistantMessage?.content)
      || extractQuantityUnit(current?.suggestedQuestion);
    if (inheritedQuantityUnit) {
      if (!extractQuantityUnit(quantityFact.value)) quantityFact.value = `${quantityFact.value} ${inheritedQuantityUnit}`;
      factUpdates.push({
        key: "quantity_unit",
        label: "Quantity Unit",
        value: inheritedQuantityUnit,
        status: "confirmed",
        source: "user",
        sourceMessageId: args.latestUserMessageId,
        updatedAt: now,
      });
    }
  }
  let mergedFacts = mergeFacts(args.plan.facts, factUpdates);
  let proposedStatus: TurnOutput["currentRequirementStatus"] = evaluatorTrace.output?.outcome === "clarify"
    ? "in_progress"
    : evaluatorTrace.output?.outcome === "complete"
      ? "completed"
      : call.value.currentRequirementStatus;
  const requestedReplan = evaluatorTrace.output?.outcome === "replan" || call.value.needsReplan;
  const replanReason = evaluatorTrace.output?.outcome === "replan" ? evaluatorTrace.output.reason : call.value.replanReason;
  const preserveExisting = triggers.includes("preserve_existing_facts");
  const structuralFactKey = /^(?:product_type|product_identity|product_category|product_format|product_variant|product_subtype|tissue_format|intended_use|use_case|destination(?:_|$)|country(?:_|$)|postcode(?:_|$)|postal(?:_|$)|compliance(?:_|$)|certification(?:_|$))/i;
  const structuralCorrection = factUpdates.some((fact) => structuralFactKey.test(fact.key) && args.plan.facts.find((existing) => existing.key === fact.key)?.value !== fact.value);
  const simpleCompletedCorrection = !current && triggers.includes("possible_correction") && factUpdates.length > 0 && !structuralCorrection;
  const needsReplan = requestedReplan && !simpleCompletedCorrection && !(preserveExisting && !structuralCorrection);
  const currentHasRecordedAnswer = Boolean(current && current.requiredFactKeys.every((key) => mergedFacts.some((fact) => factSatisfies(key, fact, true))));
  if (preserveExisting && currentHasRecordedAnswer) proposedStatus = "completed";
  const mayApplyAssumptions = clarificationBudgetExhausted && !preserveExisting && !needsReplan && proposedStatus !== "user_does_not_know" && proposedStatus !== "not_applicable";
  const modelRecordedGuidedAssumptions = Boolean(
    explicitUncertainty
    && current
    && current.requiredFactKeys.every((key) => factUpdates.some((fact) => fact.status === "inferred" && factSatisfies(key, fact, true))),
  );
  const modelRecordedStandardChoice = Boolean(
    /\bstandard\b/i.test(latestText)
    && current
    && current.requiredFactKeys.every((key) => factUpdates.some((fact) => fact.status === "inferred" && factSatisfies(key, fact, true))),
  );
  let validation = validateCompletion(current, proposedStatus, mergedFacts, mayApplyAssumptions || modelRecordedGuidedAssumptions || modelRecordedStandardChoice || (preserveExisting && currentHasRecordedAnswer));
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
  const requirements = args.plan.requirements.map((requirement) => {
    if (requirement.id === current?.id) return {
      ...requirement,
      status: validation.status,
      clarificationAttempts: validation.status === "in_progress" ? priorClarificationAttempts + 1 : priorClarificationAttempts,
    };
    if (["not_started", "in_progress", "invalidated"].includes(requirement.status) && requirement.requiredFactKeys.length && requirement.requiredFactKeys.every((key) => mergedFacts.some((fact) => factSatisfies(key, fact, true)))) return { ...requirement, status: "completed" as const };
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
  if (validation.status === "in_progress" && proposedStatus === "completed" && current) {
    const acknowledgement = acknowledgementBeforeQuestion(responseText);
    responseText = `${acknowledgement ? `${acknowledgement}\n\n` : ""}[${current.label}]\n${current.suggestedQuestion}`;
  }
  const activeNext = requirements.find((requirement) => requirement.id === currentRequirementId);
  if (["completed", "user_does_not_know", "not_applicable"].includes(validation.status) && activeNext && !responseText.includes("?")) {
    responseText += `\n\n[${activeNext.label}]\n${activeNext.suggestedQuestion}`;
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
    servedFromPlan: false,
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
    model_key: result.servedFromPlan ? null : result.model,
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
