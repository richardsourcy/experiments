import { generateText, Output, stepCountIs, type ModelMessage } from "ai";
import { MAX_ATTEMPTS, UPLOAD_BUCKET } from "./config";
import { aiModel, hasLiveWebResearch, webResearchTool } from "./ai-provider";
import { DISCOVERY_SYSTEM_PROMPT, ELIGIBILITY_PLAYBOOK, EVALUATOR_SYSTEM_PROMPT, PLANNER_SYSTEM_PROMPT, QUESTION_AUDIT_SYSTEM_PROMPT, RESEARCH_SYSTEM_PROMPT, SOURCING_PLAYBOOK, TURN_SYSTEM_PROMPT } from "./planner-prompts";
import { combinedResearchOutputSchema, discoveryOutputSchema, evaluatorOutputSchema, lightweightResearchOutputSchema, planOutputSchema, questionAuditOutputSchema, turnOutputSchema, type DiscoveryOutput, type EvaluatorOutput, type PlanOutput, type QuestionAuditOutput, type TurnOutput } from "./planner-schemas";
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
  servedFromPlan: boolean;
  finalRfqReady: boolean;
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

function normalizeSuggestedChoices(values: string[] | undefined) {
  const choices = [...new Set((values || []).map((value) => value.trim()).filter(Boolean))];
  return choices.length === 3 ? choices : [];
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

function researchDecisionFamily(key: string) {
  const concept = factConcept(key);
  if (["sheet_width", "sheet_length", "sheet_dimensions"].includes(concept) || /(?:^|_)(?:width|height|length|depth|diameter|dimensions|size)(?:_|$)/.test(key)) return "dimensions";
  if (concept === "units_per_pack") return "units_per_pack";
  if (concept === "order_quantity" || /^(?:order_)?quantity_unit$/.test(key)) return "order_quantity";
  if (["destination_country", "destination_locality"].includes(concept) || /destination|city|postcode|postal|zip/.test(key)) return "destination";
  return concept;
}

function questionForResearchFamily(family: string, keys: string[], fallback: string) {
  if (family === "units_per_pack") return "How many sheets or units should each box or pack contain?";
  if (family === "dimensions") return "What dimensions do you need, or may we use a standard size?";
  if (family === "order_quantity") return "What total quantity do you need, and in what unit?";
  if (family === "destination") return "Which country and city or postcode should the order be delivered to?";
  if (keys.length === 1) return `What ${humanizeFactKey(keys[0]).toLowerCase()} do you need?`;
  return fallback;
}

function splitResearchDecisionAxes(finding: Omit<ResearchFinding, "id">) {
  const groups = new Map<string, string[]>();
  for (const key of finding.requiredFactKeys) {
    const family = researchDecisionFamily(key);
    groups.set(family, [...(groups.get(family) || []), key]);
  }
  if (groups.size <= 1) return [finding];
  return [...groups.entries()].map(([family, requiredFactKeys]) => ({
    ...finding,
    title: `${finding.title} — ${humanizeFactKey(family)}`,
    decisionAxis: family,
    requiredFactKeys,
    suggestedQuestion: questionForResearchFamily(family, requiredFactKeys, finding.suggestedQuestion),
  }));
}

async function runResearch(messages: StudyMessage[], streams: ResearchStream[] = Object.keys(streamInstructions) as ResearchStream[], abortSignal?: AbortSignal, options: { allowWeb?: boolean; fast?: boolean } = {}) {
  const started = performance.now();
  const streamBrief = streams.map((stream) => `${stream}: ${streamInstructions[stream]}`).join("\n");
  const allowWeb = options.allowWeb !== false && hasLiveWebResearch();
  const fastInstruction = options.fast
    ? "This is a fast completeness pass. Do not browse. Return only applicable essential or quote-affecting buyer decisions needed for a useful preliminary quote. Exclude conditional edge cases whose triggers are absent. Prefer the minimum complete questionnaire over exhaustive detail. Return no more than five findings total, ordered from most to least important."
    : "Do not produce findings for streams that were not requested. Return only findings that could change the quote or prevent a supplier from quoting accurately.";
  const system = `${RESEARCH_SYSTEM_PROMPT}\n\nResearch only these streams in one coordinated pass and tag every finding with its stream:\n${streamBrief}\n\n${SOURCING_PLAYBOOK}\n\n${fastInstruction} Maximum six findings per requested stream. ${allowWeb ? "Use web search and cite the strongest source for every finding." : "Do not use web search. Return cautious model-knowledge findings, with null source URLs and sourceType model_knowledge."}`;
  const webSearch = allowWeb ? webResearchTool() : null;
  const fullCall = async () => {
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
      const verifiedUrl = sourceMatch(finding.sourceUrl, sourceUrls);
      if (verifiedUrl) return { ...finding, sourceUrl: verifiedUrl };
      return { ...finding, sourceUrl: null, sourceType: "model_knowledge" as const, confidence: finding.confidence === "high" ? "medium" as const : finding.confidence };
    });
  };
  const fastCall = async (): Promise<Array<Omit<ResearchFinding, "id">>> => {
    const result = await generateText({
      model: aiModel("luna"),
      system,
      messages: await modelMessages(messages),
      output: Output.object({ schema: lightweightResearchOutputSchema }),
      maxOutputTokens: 1400,
      maxRetries: 0,
      abortSignal,
    });
    return result.output.findings.map((finding) => ({
      ...finding,
      title: humanizeFactKey(finding.decisionAxis),
      detail: finding.whyItMatters,
      applicabilityReason: finding.whyItMatters,
      sourceLabel: "Model knowledge",
      sourceUrl: null,
      sourceType: "model_knowledge" as const,
      confidence: "medium" as const,
    }));
  };
  try {
    const { value } = await structuredCall(options.fast ? fastCall : fullCall);
    const counts = new Map<ResearchFinding["stream"], number>();
    const normalized = value.filter((finding) => streams.includes(finding.stream)).flatMap((finding) => splitResearchDecisionAxes(finding));
    const selected = options.fast
      ? (() => {
        const priorityCoverage = streams.flatMap((stream) => normalized.find((finding) => finding.stream === stream) || []);
        return [...new Set([...priorityCoverage, ...normalized])].slice(0, 5);
      })()
      : normalized;
    const findings = selected.map((finding): ResearchFinding => {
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
    suggestedChoices: [],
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
  return [...requirements, ...additions];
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
      suggestedChoices: [],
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
      suggestedChoices: normalizeSuggestedChoices(requirement.suggestedChoices),
      activation: requirement.activation ? {
        factKey: cleanId(requirement.activation.factKey, "fact"),
        matchValues: [...new Set(requirement.activation.matchValues.map((value) => value.trim()).filter(Boolean))],
      } : null,
      dependencies: requirement.dependencies.map((dependency) => cleanId(dependency, dependency)),
      researchFindingIds: [...new Set([
        ...requirement.researchFindingIds.filter((id) => findings.some((finding) => finding.id === id)),
        ...findings
          .filter((finding) => finding.requiredFactKeys.some((key) => requirement.requiredFactKeys.some((requiredKey) => factConcept(requiredKey) === factConcept(key))))
          .map((finding) => finding.id),
      ])],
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
    suggestedChoices: [],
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
    requirement("destination", "Destination", "Country and a city or postcode are needed for compliance and shipping estimates.", ["destination_country", "destination_city_or_postcode"], "Which country and city or postcode should the order ship to?"),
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

export async function createDiscoveryPlan(sessionId: string): Promise<SourcingPlan> {
  const now = new Date().toISOString();
  const id = crypto.randomUUID();
  const plan: SourcingPlan = {
    id,
    sessionId,
    version: 1,
    productSummary: "Product and intended use not yet confirmed",
    eligibility: { allowed: true, reason: null },
    facts: [],
    research: [],
    requirements: [
      {
        id: "product_identity",
        label: "Product",
        rationale: "The product must be specific enough to prepare relevant sourcing questions.",
        supplierReason: "A supplier needs to know the specific product or subtype.",
        priority: "essential",
        requiredFactKeys: ["product_identity"],
        optionalFactKeys: [],
        completionRule: "The user explicitly identifies a supplier-recognizable product or subtype.",
        dependencies: [],
        suggestedQuestion: "What specific product would you like to source?",
        suggestedChoices: [],
        ownerModel: "terra",
        researchFindingIds: [],
        status: "in_progress",
        clarificationAttempts: 0,
      },
      {
        id: "intended_use",
        label: "Intended use",
        rationale: "The intended use determines which product questions are relevant.",
        supplierReason: "Suppliers need the intended use and setting to recommend a suitable product.",
        priority: "essential",
        requiredFactKeys: ["intended_use"],
        optionalFactKeys: [],
        completionRule: "The user explicitly states the use case or confirms a clearly stated inferred use case.",
        dependencies: ["product_identity"],
        suggestedQuestion: "What will the product be used for?",
        suggestedChoices: [],
        ownerModel: "terra",
        researchFindingIds: [],
        status: "not_started",
        clarificationAttempts: 0,
      },
    ],
    currentRequirementId: "product_identity",
    replanReason: null,
    debug: {
      phase: "discovery",
      plannerModel: "terra",
      plannerSystemPrompt: DISCOVERY_SYSTEM_PROMPT,
      researchSystemPrompt: null,
    },
    createdAt: now,
    updatedAt: now,
  };
  const supabase = adminSupabase();
  const { error } = await supabase.from("study_plans").insert({
    id,
    session_id: sessionId,
    version: 1,
    status: "active",
    product_summary: plan.productSummary,
    eligibility: plan.eligibility,
    plan,
    current_requirement_id: plan.currentRequirementId,
    replan_reason: null,
  });
  if (error) throw new Error(error.message);
  const { error: sessionError } = await supabase.from("study_sessions").update({ current_plan_id: id, plan_version: 1, active_requirement_id: plan.currentRequirementId }).eq("id", sessionId);
  if (sessionError) throw new Error(sessionError.message);
  return plan;
}

export function isDiscoveryPlan(plan: SourcingPlan | null) {
  return plan?.debug?.phase === "discovery";
}

export function discoveryReadyForPlanning(plan: SourcingPlan) {
  const confirmed = new Set(plan.facts.filter((fact) => fact.status === "confirmed" && fact.value.trim()).map((fact) => factConcept(fact.key)));
  return confirmed.has("product_identity") && confirmed.has("intended_use");
}

export async function runDiscoveryTurn(args: { sessionId: string; messages: StudyMessage[]; plan: SourcingPlan; latestUserMessageId: string }): Promise<TurnResult> {
  const suppliedMessages = selectWriterMessages(args.messages);
  const priorFacts = args.plan.facts.filter((fact) => ["product_identity", "intended_use"].includes(factConcept(fact.key)));
  const system = `${DISCOVERY_SYSTEM_PROMPT}\n\n${ELIGIBILITY_PLAYBOOK}\n\nCurrent discovery facts:\n${JSON.stringify(priorFacts)}\n\nIf the request is ineligible, set eligibility.allowed false and briefly explain why in reply.`;
  const call = await structuredCall(async () => {
    const result = await generateText({
      model: aiModel("terra"),
      system,
      messages: await modelMessages(suppliedMessages),
      output: Output.object({ schema: discoveryOutputSchema }),
      maxRetries: 0,
    });
    return result.output;
  });
  const output: DiscoveryOutput = call.value;
  const now = new Date().toISOString();
  const existingProduct = args.plan.facts.find((fact) => factConcept(fact.key) === "product_identity" && fact.status === "confirmed");
  const existingUse = args.plan.facts.find((fact) => factConcept(fact.key) === "intended_use" && fact.status === "confirmed");
  const unrelatedFacts = args.plan.facts.filter((fact) => !["product_identity", "intended_use"].includes(factConcept(fact.key)));
  const discoveryFacts: SourcingFact[] = [];
  if (output.product.state === "confirmed" && output.product.value) {
    discoveryFacts.push({ key: "product_identity", label: "Product", value: output.product.value, status: "confirmed", source: "user", sourceMessageId: args.latestUserMessageId, updatedAt: now });
  } else if (existingProduct) {
    discoveryFacts.push(existingProduct);
  }
  if (output.useCase.state === "confirmed" && output.useCase.value) {
    discoveryFacts.push({ key: "intended_use", label: "Intended use", value: output.useCase.value, status: "confirmed", source: "user", sourceMessageId: args.latestUserMessageId, updatedAt: now });
  } else if (existingUse) {
    discoveryFacts.push(existingUse);
  } else if (output.useCase.state === "inferred_unconfirmed" && output.useCase.value) {
    discoveryFacts.push({ key: "intended_use", label: "Intended use", value: output.useCase.value, status: "inferred", source: "inference", sourceMessageId: args.latestUserMessageId, updatedAt: now });
  }
  const facts = [...unrelatedFacts, ...discoveryFacts];
  const productConfirmed = facts.some((fact) => factConcept(fact.key) === "product_identity" && fact.status === "confirmed");
  const useConfirmed = facts.some((fact) => factConcept(fact.key) === "intended_use" && fact.status === "confirmed");
  const currentRequirementId = !output.eligibility.allowed ? null : !productConfirmed ? "product_identity" : !useConfirmed ? "intended_use" : null;
  const requirements = args.plan.requirements.map((requirement) => ({
    ...requirement,
    status: requirement.id === "product_identity"
      ? productConfirmed ? "completed" as const : "in_progress" as const
      : useConfirmed ? "completed" as const : productConfirmed ? "in_progress" as const : "not_started" as const,
  }));
  const plan: SourcingPlan = {
    ...args.plan,
    productSummary: productConfirmed
      ? facts.find((fact) => factConcept(fact.key) === "product_identity")?.value || args.plan.productSummary
      : "Product and intended use not yet confirmed",
    eligibility: output.eligibility,
    facts,
    requirements,
    currentRequirementId,
    debug: {
      ...args.plan.debug!,
      phase: "discovery",
      discovery: { model: "terra", systemPrompt: system, durationMs: call.durationMs, attempts: call.attempts, output },
    },
    updatedAt: now,
  };
  await saveFacts(plan, args.latestUserMessageId);
  await persistUpdatedPlan(plan);
  const ready = output.eligibility.allowed && discoveryReadyForPlanning(plan);
  return {
    text: output.reply,
    model: "terra",
    durationMs: call.durationMs,
    attempts: call.attempts,
    plan,
    requirementId: args.plan.currentRequirementId,
    proposedStatus: ready ? "completed" : "in_progress",
    appliedStatus: ready ? "completed" : "in_progress",
    decisionReason: ready ? "The product and explicitly confirmed intended use are ready for planning." : "Discovery is waiting for a specific product, an explicit use case, or confirmation of an inferred use case.",
    needsReplan: false,
    replanReason: null,
    factUpdates: discoveryFacts,
    contextSnapshot: { phase: "discovery", priorFacts, output },
    writerSystemPrompt: system,
    writerMessages: messageTrace(suppliedMessages),
    contextTokenEstimate: estimatedTokens({ system, messages: messageTrace(suppliedMessages) }),
    evaluatorTrace: { ran: false, triggers: [], model: "luna", durationMs: 0, attempts: 0, systemPrompt: null, output: null, error: null },
    timings: { plannerLatencyMs: 0, researchLatencyMs: 0 },
    servedFromPlan: false,
    finalRfqReady: false,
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
    const embeddedFindings: ResearchFinding[] = value.researchFindings.flatMap((finding) => splitResearchDecisionAxes({
      ...finding,
      title: humanizeFactKey(finding.decisionAxis),
      detail: finding.whyItMatters,
      applicabilityReason: finding.whyItMatters,
      sourceLabel: "Terra planning analysis",
      sourceUrl: null,
      sourceType: "model_knowledge" as const,
      confidence: "medium" as const,
    })).map((finding, index) => ({
      ...finding,
      id: `${finding.stream}_${cleanId(finding.decisionAxis, String(index + 1))}`,
      decisionAxis: finding.decisionAxis.trim(),
      requiredFactKeys: [...new Set(finding.requiredFactKeys.map((key) => cleanId(key, "fact")))],
    }));
    const combinedFindings = mergeResearchFindings(findings, embeddedFindings);
    return { draft: ensureResearchCoverage(normalizePlanOutput(value, combinedFindings, sessionId, version, reason), combinedFindings), durationMs, systemPrompt: system };
  } catch (error) {
    if (abortSignal?.aborted) throw error;
    console.warn("[planner-v3] Plan compilation fell back:", error instanceof Error ? error.message : "Unknown planner error");
    return { draft: ensureResearchCoverage(fallbackPlan(sessionId, version, reason, findings), findings), durationMs: Math.round(performance.now() - started), systemPrompt: system };
  }
}

async function saveFacts(plan: SourcingPlan, sourceMessageId: string | null = null) {
  if (customizationSelection(plan.facts, plan.requirements) === "unbranded") {
    const { error: cleanupError } = await adminSupabase().from("study_facts")
      .delete()
      .eq("session_id", plan.sessionId)
      .in("fact_key", ["artwork_readiness", "design_readiness", "print_ready_artwork", "logo_file_readiness", "custom_design_brief"]);
    if (cleanupError) throw new Error(cleanupError.message);
  }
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

export async function createPlan(sessionId: string, messages: StudyMessage[], previousPlan: SourcingPlan | null = null, reason: string | null = null, options: { deferResearch?: boolean; researchMode?: "fast" | "full"; researchFindings?: ResearchFinding[]; researchLatencyMs?: number; researchSystemPrompt?: string | null; plannerModel?: ModelKey; touchSessionActivity?: boolean; researchStreams?: ResearchStream[]; abortSignal?: AbortSignal; auditBeforeActivation?: boolean; auditWhenReady?: boolean } = {}): Promise<{ plan: SourcingPlan; timings: PlannerTimings }> {
  const statePlan = previousPlan;
  const version = (statePlan?.version || 0) + 1;
  const research = options.researchFindings
      ? { findings: options.researchFindings, durationMs: options.researchLatencyMs || 0, systemPrompt: options.researchSystemPrompt || null }
      : options.deferResearch
      ? { findings: [], durationMs: 0, systemPrompt: null }
      : await runResearch(messages, options.researchStreams, options.abortSignal, {
        fast: options.researchMode === "fast",
        allowWeb: options.researchMode !== "fast",
      });
  const compiled = await compilePlan(sessionId, version, messages, research.findings, statePlan, reason, options.plannerModel || "terra", options.abortSignal);
  const id = crypto.randomUUID();
  const plannerModel = options.plannerModel || "terra";
  const previousRequirements = new Map(statePlan?.requirements.map((requirement) => [requirement.id, requirement]) || []);
  const mergedPlanFacts = normalizeConditionalFacts(mergeFacts(statePlan?.facts || [], compiled.draft.facts), compiled.draft.requirements);
  const preparedRequirements = compiled.draft.requirements.map((requirement) => ({
    ...requirement,
    clarificationAttempts: previousRequirements.get(requirement.id)?.clarificationAttempts || 0,
  }));
  const reconciled = reconcileRequirementState(preparedRequirements, mergedPlanFacts);
  let plan: SourcingPlan = {
    ...compiled.draft,
    id,
    version,
    facts: mergedPlanFacts,
    research: mergeResearchFindings(statePlan?.research || [], compiled.draft.research),
    requirements: reconciled.requirements,
    currentRequirementId: reconciled.currentRequirementId,
    debug: {
      phase: "questionnaire",
      plannerModel,
      plannerSystemPrompt: compiled.systemPrompt,
      researchSystemPrompt: research.systemPrompt,
    },
  };
  let auditLatencyMs = 0;
  const readyForAudit = plan.eligibility.allowed && hasProductSpecificAuditContext(plan);
  if (options.auditBeforeActivation && !readyForAudit) throw new Error("The product and intended use must be clear before the questionnaire can be audited.");
  if (readyForAudit && (options.auditBeforeActivation || options.auditWhenReady)) {
    const inputFingerprint = questionAuditFingerprint(plan);
    const audit = await runQuestionAudit(plan, messages, options.abortSignal);
    auditLatencyMs = audit.durationMs;
    plan = applyQuestionAudit(plan, audit.value, { ...audit, inputFingerprint }, { protectCurrent: false });
  }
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
  return { plan, timings: { plannerLatencyMs: compiled.durationMs + auditLatencyMs, researchLatencyMs: research.durationMs } };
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
      suggestedChoices: requirement.suggestedChoices || [],
    }));
  const context = plan.facts
    .filter((fact) => fact.status !== "unknown" && isPlanDefiningFactKey(fact.key))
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
  const usableFacts = plan.facts.filter((fact) => fact.status === "confirmed" && fact.value.trim());
  const hasProduct = usableFacts.some((fact) => isProductIdentityFactKey(fact.key));
  const hasUse = usableFacts.some((fact) => factConcept(fact.key) === "intended_use");
  return hasProduct && hasUse;
}

export function planReadyForAudit(plan: SourcingPlan | null) {
  return Boolean(plan && hasProductSpecificAuditContext(plan));
}

export function planIsAudited(plan: SourcingPlan | null) {
  return Boolean(plan?.debug?.questionAudit);
}

export function activeSuggestedChoices(plan: SourcingPlan | null) {
  if (!plan?.currentRequirementId) return [];
  return normalizeSuggestedChoices(plan.requirements.find((requirement) => requirement.id === plan.currentRequirementId)?.suggestedChoices);
}

async function runQuestionAudit(plan: SourcingPlan, messages: StudyMessage[], abortSignal?: AbortSignal) {
  const candidates = plan.requirements.filter((requirement) => !["completed", "user_does_not_know", "not_applicable"].includes(requirement.status)).map((requirement) => ({
    id: requirement.id,
    label: requirement.label,
    priority: requirement.priority,
    requiredFactKeys: requirement.requiredFactKeys,
    suggestedQuestion: requirement.suggestedQuestion,
    suggestedChoices: requirement.suggestedChoices || [],
    activation: requirement.activation || null,
  }));
  const facts = uniqueFacts(plan.facts).filter((fact) => fact.value.trim()).map(({ key, value, status }) => ({ key, value, status }));
  const system = `${QUESTION_AUDIT_SYSTEM_PROMPT}\n\n<request_context>\n${JSON.stringify({ productSummary: plan.productSummary, knownFacts: facts, candidates })}\n</request_context>`;
  const call = await structuredCall(async () => {
    const result = await generateText({
      model: aiModel("terra"),
      system,
      prompt: "Perform the quick questionnaire audit now.",
      output: Output.object({ schema: questionAuditOutputSchema }),
      maxRetries: 0,
      abortSignal,
    });
    return result.output;
  });
  return { ...call, systemPrompt: system };
}

function applyQuestionAudit(plan: SourcingPlan, audit: QuestionAuditOutput, metadata: { systemPrompt: string; durationMs: number; attempts: number; inputFingerprint: string }, options: { protectCurrent?: boolean } = {}): SourcingPlan {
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
    const protectedRequirement = grouped.find((requirement) => terminal.has(requirement.status) || (options.protectCurrent !== false && requirement.id === plan.currentRequirementId));
    const base = protectedRequirement || grouped[0];
    const researchFindingIds = [...new Set(grouped.flatMap((requirement) => requirement.researchFindingIds))];

    if (protectedRequirement) {
      replacements.set(base.id, { ...base, researchFindingIds });
      grouped.filter((requirement) => requirement.id !== base.id).forEach((requirement) => removed.add(requirement.id));
      continue;
    }

    if (group.disposition === "ask_buyer" || group.disposition === "defer_until_context") {
      const availableConcepts = new Set(grouped.flatMap((requirement) => requirement.requiredFactKeys.map(factConcept)));
      const recommendedFacts = (group.guidance?.recommendedFacts || [])
        .map((fact) => ({ ...fact, key: cleanId(fact.key, "fact") }))
        .filter((fact) => availableConcepts.has(factConcept(fact.key)));
      replacements.set(base.id, {
        ...base,
        status: group.disposition === "defer_until_context" ? "deferred" : base.activation ? base.status : base.status === "deferred" ? "not_started" : base.status,
        expertGuidance: group.disposition === "ask_buyer" ? group.guidance?.text : undefined,
        recommendedFacts: group.disposition === "ask_buyer" && recommendedFacts.length ? recommendedFacts : undefined,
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
  const existingConcepts = new Set([
    ...requirements.flatMap((requirement) => requirement.requiredFactKeys.map(factConcept)),
    ...plan.facts.filter((fact) => fact.value.trim()).map((fact) => factConcept(fact.key)),
  ]);
  const usedIds = new Set(requirements.map((requirement) => requirement.id));
  for (const addition of audit.additions || []) {
    const additionText = cleanId(`${addition.label}_${addition.requiredFactKeys.join("_")}`, "");
    if (/importer_of_record|import_clearance|customs_responsibility/.test(additionText)) continue;
    const missingKeys = addition.requiredFactKeys.filter((key) => !existingConcepts.has(factConcept(key)));
    if (!missingKeys.length) continue;
    if (missingKeys.some((key) => factConcept(key) === "compliance") && requirements.some(isGeneralComplianceRequirement)) continue;
    let id = cleanId(`audit_${addition.label}`, "audit_requirement");
    let suffix = 2;
    while (usedIds.has(id)) id = `${cleanId(`audit_${addition.label}`, "audit_requirement")}_${suffix++}`;
    usedIds.add(id);
    missingKeys.forEach((key) => existingConcepts.add(factConcept(key)));
    const newRequirement: PlanRequirement = {
      id,
      label: addition.label,
      rationale: "The common-sense audit identified this as necessary for a useful preliminary quote.",
      supplierReason: "Suppliers need this decision to prepare a useful preliminary quote.",
      priority: "quote_affecting",
      requiredFactKeys: missingKeys,
      optionalFactKeys: [],
      completionRule: `The required facts (${missingKeys.join(", ")}) are confirmed, explicitly unknown, or not applicable.`,
      dependencies: [],
      suggestedQuestion: addition.buyerQuestion,
      suggestedChoices: normalizeSuggestedChoices(addition.suggestedChoices),
      expertGuidance: addition.guidance?.text,
      recommendedFacts: addition.guidance?.recommendedFacts.map((fact) => ({ ...fact, key: cleanId(fact.key, "fact") })),
      ownerModel: "terra",
      researchFindingIds: [],
      status: "not_started",
      clarificationAttempts: 0,
    };
    const insertIndex = addition.insertBeforeRequirementId
      ? requirements.findIndex((requirement) => requirement.id === addition.insertBeforeRequirementId)
      : -1;
    if (insertIndex >= 0) requirements.splice(insertIndex, 0, newRequirement);
    else requirements.push(newRequirement);
  }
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
      additions: audit.additions,
    },
  };
  return audited;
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

  const timelineGuidance = current?.requiredFactKeys.some((key) => factConcept(key) === "delivery_timeline")
    ? ["Timeline calibration: if the buyer gives a deadline of 4 weeks or less, retain that deadline but briefly warn that it is tight and recommend allowing more time. A deadline of 5 weeks or more needs no warning. Do not ask a separate timeline-flexibility question."]
    : [];
  const nextQuestionBrief: NextQuestionBrief = {
    sourcingGoal: plan.productSummary,
    currentTask: current ? {
      requirementId: current.id,
      label: current.label,
      supplierReason: current.supplierReason,
      suggestedQuestion: current.suggestedQuestion,
      completionRule: current.completionRule,
      requiredFactKeys: current.requiredFactKeys,
      expertGuidance: current.expertGuidance,
      recommendedFacts: current.recommendedFacts,
      pendingConfirmation: current.pendingConfirmation || (current.recommendedFacts?.length ? { kind: "recommendation", facts: current.recommendedFacts } : null),
      clarificationAttempts,
      clarificationsRemaining,
    } : null,
    guidance: {
      watchFor: [...timelineGuidance, ...relevantResearch.map((finding) => `${finding.title}: ${finding.whyItMatters}`)],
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

function normalizedLiteral(value: string) {
  return value.trim().toLowerCase().replace(/[‐‑‒–—]/g, "-").replace(/\s+/g, " ");
}

function isStandaloneAffirmation(value: string) {
  return /^(?:yes|yeah|yep|sure|ok|okay|correct|right|sounds good|that works|go ahead|please do)[.!]?$/i.test(value.trim());
}

function deliveryWeeks(value: string) {
  const normalized = value.toLowerCase().replace(/\b(one|two|three|four|five|six|seven|eight)\b/g, (word) => ({
    one: "1", two: "2", three: "3", four: "4", five: "5", six: "6", seven: "7", eight: "8",
  })[word as "one" | "two" | "three" | "four" | "five" | "six" | "seven" | "eight"]);
  const weeks = normalized.match(/\b(\d+(?:\.\d+)?)\s*(?:week|weeks|wk|wks)\b/);
  if (weeks) return Number(weeks[1]);
  const days = normalized.match(/\b(\d+(?:\.\d+)?)\s*(?:day|days)\b/);
  if (days) return Number(days[1]) / 7;
  const months = normalized.match(/\b(\d+(?:\.\d+)?)\s*(?:month|months)\b/);
  if (months) return Number(months[1]) * 4;
  return null;
}

function tightDeliveryWarning(facts: SourcingFact[], latestText: string) {
  const timelineFact = facts.find((fact) => factConcept(fact.key) === "delivery_timeline" && fact.value.trim());
  const weeks = deliveryWeeks(timelineFact?.value || latestText);
  if (weeks === null || weeks > 4) return null;
  return "That is a tight sourcing deadline, and many suppliers may not be able to meet it. We’ll still look for suitable options, but allowing more time would improve supplier availability and pricing. You can update the deadline at any time.";
}

function isUnmistakableLiteralAnswer(requirement: PlanRequirement, answer: string) {
  const normalized = normalizedLiteral(answer);
  if (!normalized || normalized.includes("?")) return false;
  const choices = normalizeSuggestedChoices(requirement.suggestedChoices);
  if (choices.length) return choices.some((choice) => normalizedLiteral(choice) === normalized);
  if (isDirectYesNoQuestion(requirement.suggestedQuestion) && /^(?:yes|no)$/.test(normalized)) return true;
  const numericWithUnit = /^\d+(?:[.,]\d+)?(?:\s*(?:x|×)\s*\d+(?:[.,]\d+)?){0,2}\s*(?:mm|cm|m|in(?:ch(?:es)?)?|ft|feet|g|kg|lb|lbs|tons?|tonnes?|pieces?|pcs?|units?|boxes?|packs?|rolls?|cartons?|cases?|bags?|pallets?|days?|weeks?|months?|years?)$/.test(normalized);
  if (numericWithUnit) return true;
  const countLikeRequirement = requirement.requiredFactKeys.every((key) => /quantity|count|number|sheets_per|units_per|rolls_per|pieces_per|packs_per|boxes_per/.test(cleanId(key, key)));
  return countLikeRequirement && /^\d+(?:[.,]\d+)?$/.test(normalized);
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
  if (/artwork_readiness|design_readiness|print_ready_artwork|logo_file_readiness/.test(normalized)) return "artwork_readiness";
  if (/customization|customisation|branding_requirement|artwork|logo|print/.test(normalized)) return "customization";
  if (/delivery_(?:timeline|timeframe|date|deadline)|required_(?:(?:arrival|delivery|in_hand)_(?:date|timeframe)|timeline)|lead_time|timeline_(?:acceptable|flexibility)|four_week_timeline/.test(normalized)) return "delivery_timeline";
  if (/certification|compliance|required_certifications|required_product_standard|required_conformity_evidence|conformity_documents?/.test(normalized)) return "compliance";
  if (/target.*(?:price|budget)|budget_status|commercial_target/.test(normalized)) return "budget";
  if (/destination_country|delivery_country|ship_to_country/.test(normalized)) return "destination_country";
  if (/(?:destination|delivery|ship_to)_(?:city|locality|city_or_postcode)|postcode|postal_code|zip_code/.test(normalized)) return "destination_locality";
  return normalized;
}

function isProductIdentityFactKey(key: string) {
  const normalized = cleanId(key, key);
  return /^(?:product|product_(?:identity|type|category|subtype)|item_(?:identity|type|category|subtype)|goods?_(?:identity|type|category|subtype)|tissue_(?:type|subtype))$/.test(normalized)
    || factConcept(normalized) === "product_format";
}

function isPlanDefiningFactKey(key: string) {
  return isProductIdentityFactKey(key) || factConcept(key) === "intended_use";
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

function customizationSelection(facts: SourcingFact[], requirements: PlanRequirement[] = []) {
  const fact = [...facts].reverse().find((candidate) => factConcept(candidate.key) === "customization" && candidate.value.trim());
  if (!fact) return "unknown" as const;
  const value = normalizedLiteral(fact.value);
  const customizationRequirement = requirements.find((requirement) => requirement.requiredFactKeys.some((key) => factConcept(key) === "customization"));
  const choices = normalizeSuggestedChoices(customizationRequirement?.suggestedChoices);
  const selectedChoice = choices.find((choice) => normalizedLiteral(choice) === value);
  const standardChoice = choices.find((choice) => /\b(?:standard|unbranded|plain|stock|off[ -]the[ -]shelf|no customization)\b/i.test(choice));
  if (selectedChoice && standardChoice) return normalizedLiteral(selectedChoice) === normalizedLiteral(standardChoice) ? "unbranded" as const : "custom" as const;
  if (/unbranded|plain packaging|no (?:custom|brand|logo|print)|without (?:custom|brand|logo|print)|not required/.test(value)) return "unbranded" as const;
  if (/private.?label|custom|bespoke|brand|logo|artwork|design|personalized|personalised|printed packaging/.test(value)) return "custom" as const;
  return "unknown" as const;
}

function normalizeConditionalFacts(facts: SourcingFact[], requirements: PlanRequirement[] = []) {
  return customizationSelection(facts, requirements) === "unbranded"
    ? facts.filter((fact) => factConcept(fact.key) !== "artwork_readiness" && cleanId(fact.key, fact.key) !== "custom_design_brief")
    : facts;
}

function syncConditionalRequirementBranches(requirements: PlanRequirement[], facts: SourcingFact[]) {
  return requirements.map((requirement) => {
    if (!requirement.activation) return requirement;
    const controllingFact = [...facts].reverse().find((fact) => factConcept(fact.key) === factConcept(requirement.activation!.factKey) && fact.value.trim());
    if (!controllingFact) return ["completed", "user_does_not_know"].includes(requirement.status)
      ? requirement
      : { ...requirement, status: "deferred" as const };
    const actual = cleanId(controllingFact.value, controllingFact.value.toLowerCase());
    const active = requirement.activation.matchValues.some((candidate) => {
      const expected = cleanId(candidate, candidate.toLowerCase());
      return actual === expected || actual.includes(expected) || expected.includes(actual);
    });
    if (!active) return { ...requirement, status: "not_applicable" as const, pendingConfirmation: null };
    if (["deferred", "not_applicable", "invalidated"].includes(requirement.status)) return { ...requirement, status: "not_started" as const };
    return requirement;
  });
}

function syncBrandingArtworkBranch(requirements: PlanRequirement[], facts: SourcingFact[]) {
  const customization = requirements.find((requirement) => requirement.requiredFactKeys.some((key) => factConcept(key) === "customization"));
  if (!customization) return requirements;
  const existingIndexes = new Set(requirements.flatMap((requirement, index) => {
    const identity = cleanId(`${requirement.id}_${requirement.requiredFactKeys.join("_")}`, "");
    return /(?:artwork|design)_(?:readiness|status|source|artwork|file|reference)/.test(identity) ? [index] : [];
  }));
  const genericArtworkIndex = requirements.findIndex((requirement) => requirement.id === "branding_artwork_readiness");
  const hasSpecificArtworkCoverage = [...existingIndexes].some((index) => index !== genericArtworkIndex);
  const selection = customizationSelection(facts, requirements);
  const desiredStatus: RequirementStatus = selection === "custom" ? "not_started" : selection === "unbranded" ? "not_applicable" : "deferred";
  if (existingIndexes.size) return requirements.map((requirement, index) => {
    if (!existingIndexes.has(index)) return requirement;
    if (index === genericArtworkIndex && hasSpecificArtworkCoverage) return { ...requirement, status: "not_applicable" as const, pendingConfirmation: null };
    if (selection === "custom" && requirement.status === "completed") return requirement;
    if (selection === "custom" && requirement.status === "in_progress") return requirement;
    return { ...requirement, status: desiredStatus, pendingConfirmation: desiredStatus === "not_applicable" ? null : requirement.pendingConfirmation };
  });
  const artworkRequirement: PlanRequirement = {
    id: "branding_artwork_readiness",
    label: "Customization details",
    rationale: "Suppliers need enough detail, a reference, or a request for design support to understand a bespoke or branded product.",
    supplierReason: "Suppliers need to understand the requested customization and whether artwork or design support is available.",
    priority: "quote_affecting",
    requiredFactKeys: ["custom_design_brief"],
    optionalFactKeys: [],
    completionRule: "The buyer describes the customization, provides or promises a reference/artwork file, or asks for supplier design support.",
    dependencies: [customization.id],
    suggestedQuestion: "Please describe the customization you want, share a reference or artwork, or tell me if you need supplier design support.",
    suggestedChoices: [],
    ownerModel: "terra",
    researchFindingIds: [],
    status: desiredStatus,
    clarificationAttempts: 0,
  };
  const next = [...requirements];
  next.splice(requirements.indexOf(customization) + 1, 0, artworkRequirement);
  return next;
}

function reconcileRequirementState(requirements: PlanRequirement[], facts: SourcingFact[]) {
  const unique = new Map<string, PlanRequirement>();
  for (const requirement of syncConditionalRequirementBranches(syncBrandingArtworkBranch(requirements, facts), facts)) {
    const concepts = [...new Set(requirement.requiredFactKeys.map(factConcept))].sort();
    const conceptKey = concepts.join("|") || requirement.id;
    if (unique.has(conceptKey)) continue;
    const onlyTimeline = concepts.length === 1 && concepts[0] === "delivery_timeline";
    const asksOnlyFlexibility = onlyTimeline && /flexib|acceptable|expedit|standard lead time/i.test(`${requirement.id} ${requirement.label} ${requirement.suggestedQuestion}`);
    unique.set(conceptKey, asksOnlyFlexibility ? {
      ...requirement,
      id: requirement.id === "timeline_flexibility" ? "timeline" : requirement.id,
      label: "Delivery timeline",
      requiredFactKeys: ["delivery_timeline"],
      suggestedQuestion: "When do you need the order delivered?",
      suggestedChoices: [],
      rationale: "The required delivery timeline affects production and freight feasibility.",
      supplierReason: "Suppliers need the required delivery timeline to assess feasibility and quote suitable freight.",
    } : requirement);
  }
  const deduplicated = [...unique.values()];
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

function looksLikeSupplierReadyRfq(text: string) {
  const normalized = text.toLowerCase();
  return /\brfq\b|request for quotation|supplier-ready|supplier ready/.test(normalized)
    && /please quote|quote(?:d|s|:)?\b/.test(normalized);
}

async function generateFinalRfq(args: { model: ModelKey; baseSystemPrompt: string; plan: SourcingPlan }) {
  const system = `${args.baseSystemPrompt}\n\nCreate the final supplier-ready RFQ from the sourcing state below. Include every confirmed decision and clearly label working assumptions. Ask no further questions. Do not add a farewell. Return only the RFQ.\n\n<sourcing_state>\n${JSON.stringify({ productSummary: args.plan.productSummary, facts: uniqueFacts(args.plan.facts) })}\n</sourcing_state>`;
  return structuredCall(async () => {
    const result = await generateText({
      model: aiModel(args.model),
      system,
      prompt: "Write the supplier-ready RFQ now.",
      maxRetries: 0,
    });
    return result.text;
  });
}

async function persistUpdatedPlan(plan: SourcingPlan, options: { touchSessionActivity?: boolean } = {}) {
  const { error } = await adminSupabase().from("study_plans").update({ plan, current_requirement_id: plan.currentRequirementId, status: plan.currentRequirementId ? "active" : "complete", updated_at: plan.updatedAt }).eq("id", plan.id);
  if (error) throw new Error(error.message);
  const sessionUpdate: Record<string, unknown> = { current_plan_id: plan.id, plan_version: plan.version, active_requirement_id: plan.currentRequirementId };
  if (options.touchSessionActivity !== false) sessionUpdate.updated_at = plan.updatedAt;
  const { error: sessionError } = await adminSupabase().from("study_sessions").update(sessionUpdate).eq("id", plan.sessionId).eq("plan_version", plan.version);
  if (sessionError) throw new Error(sessionError.message);
}

export async function runPlannedTurn(args: { sessionId: string; messages: StudyMessage[]; plan: SourcingPlan; override: Override; baseSystemPrompt: string; latestUserMessageId: string; initialTimings?: PlannerTimings; serveCurrentQuestion?: boolean }): Promise<TurnResult> {
  const current = args.plan.requirements.find((requirement) => requirement.id === args.plan.currentRequirementId) || null;
  const currentIndex = current ? args.plan.requirements.findIndex((requirement) => requirement.id === current.id) : -1;
  const next = args.plan.requirements.slice(currentIndex + 1).find((requirement) => ["not_started", "in_progress", "invalidated"].includes(requirement.status) && !factsSatisfyRequirement(requirement, args.plan.facts)) || null;
  const artifacts = contextArtifacts(args.plan, current, next);
  const triggers = ambiguityTriggers(args.messages, current);
  const useFullTranscript = triggers.length > 0;
  const writerMessageRows = useFullTranscript ? args.messages : selectWriterMessages(args.messages);
  const writerMessages = messageTrace(writerMessageRows);
  const contextSnapshot: Record<string, unknown> = { ...artifacts, planVersion: args.plan.version, contextMode: useFullTranscript ? "full_transcript_recovery" : "focused_recent_turns" };
  const model: ModelKey = args.override === "automatic" ? "terra" : args.override;
  const priorClarificationAttempts = current?.clarificationAttempts || 0;
  const clarificationBudgetExhausted = Boolean(current && priorClarificationAttempts >= 1);
  let evaluatorTrace: TurnResult["evaluatorTrace"] = { ran: false, triggers, model: "luna", durationMs: 0, attempts: 0, systemPrompt: null, output: null, error: null };
  const shouldRunEvaluator = triggers.some((trigger) => !["post_completion_message", "continue_after_completion", "resume_current_requirement"].includes(trigger));
  const latestUserMessage = [...args.messages].reverse().find((message) => message.role === "user");
  const latestAssistantMessage = [...args.messages].reverse().find((message) => message.role === "assistant");
  const latestText = latestUserMessage?.content.trim() || "";
  const directSingleFactAnswer = Boolean(
    current
    && next
    && current.requiredFactKeys.length === 1
    && isUnmistakableLiteralAnswer(current, latestText)
    && !latestUserMessage?.image_object_path
    && !triggers.length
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
    const mergedFacts = normalizeConditionalFacts(mergeFacts(args.plan.facts, [factUpdate]), args.plan.requirements);
    const branchRequirements = syncConditionalRequirementBranches(syncBrandingArtworkBranch(args.plan.requirements, mergedFacts), mergedFacts);
    const branchCurrentIndex = branchRequirements.findIndex((requirement) => requirement.id === current.id);
    const directNext = branchRequirements.slice(branchCurrentIndex + 1).find((requirement) => ["not_started", "in_progress", "invalidated"].includes(requirement.status) && !factsSatisfyRequirement(requirement, mergedFacts)) || null;
    if (directNext) {
      const requirements = branchRequirements.map((requirement) => requirement.id === current.id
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
      const timelineWarning = tightDeliveryWarning([factUpdate], latestText);
      const responseText = `Noted: ${latestText}.\n\n[${directNext.label}]\n${directNext.suggestedQuestion}`;
      return {
        text: timelineWarning ? `${timelineWarning}\n\n${responseText}` : responseText,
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
        contextSnapshot: { ...contextSnapshot, semanticIntents: ["direct_answer"] },
        writerSystemPrompt: deterministicPrompt,
        writerMessages,
        contextTokenEstimate: 0,
        evaluatorTrace,
        timings: args.initialTimings || { plannerLatencyMs: 0, researchLatencyMs: 0 },
        servedFromPlan: true,
        finalRfqReady: false,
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
      servedFromPlan: false,
      finalRfqReady: false,
    };
  }
  if (args.serveCurrentQuestion && current) {
    const prompt = "Serve the first question from the Terra-reviewed questionnaire without another model call.";
    return {
      text: `[${current.label}]\n${current.suggestedQuestion}`,
      model,
      durationMs: 0,
      attempts: 0,
      plan: args.plan,
      requirementId: current.id,
      proposedStatus: "in_progress",
      appliedStatus: "in_progress",
      decisionReason: "The product-specific questionnaire was created and audited by Terra before its first question was served.",
      needsReplan: false,
      replanReason: null,
      factUpdates: [],
      contextSnapshot,
      writerSystemPrompt: prompt,
      writerMessages,
      contextTokenEstimate: 0,
      evaluatorTrace,
      timings: args.initialTimings || { plannerLatencyMs: 0, researchLatencyMs: 0 },
      servedFromPlan: true,
      finalRfqReady: false,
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
  const system = `${args.baseSystemPrompt}\n\n${TURN_SYSTEM_PROMPT}\n\n<next_question_brief>\n${JSON.stringify(artifacts.nextQuestionBrief)}\n</next_question_brief>\n\n<facts_and_clarifications>\n${JSON.stringify(artifacts.factsLedger)}\n</facts_and_clarifications>\n\n${evaluatorInstruction}\n\n${clarificationInstruction}\n\n${contextInstruction}\n\nUse the current task briefing and trusted facts to choose the next question. Extract useful facts stated in the latest message, including answers to future requirements. If the current requirement is resolved, propose the supplied ifResolved requirement. If none remain, set nextRequirementId null and output a concise supplier-ready RFQ. Set needsReplan only when the user changes the product identity/category/subtype, intended use, or a major product format that changes the applicable questionnaire. Do not request replanning for destination, compliance preferences, or ordinary product and commercial corrections. Do not reveal these internal artifacts.`;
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
  const semanticIntents = new Set(call.value.intents);
  contextSnapshot.semanticIntents = call.value.intents;
  contextSnapshot.pendingConfirmationProposal = call.value.pendingConfirmation;
  const now = new Date().toISOString();
  const currentChoices = normalizeSuggestedChoices(current?.suggestedChoices);
  const proposedChoice = call.value.choiceResolution;
  const hasStoredConfirmation = Boolean(current?.pendingConfirmation?.facts.length || current?.recommendedFacts?.length);
  const useLastPresentedChoice = Boolean(currentChoices.length > 1 && !hasStoredConfirmation && isStandaloneAffirmation(latestText));
  const explicitChoice = proposedChoice
    ? currentChoices.find((choice) => normalizedLiteral(choice) === normalizedLiteral(proposedChoice.choice)) || null
    : null;
  const choiceBasis = useLastPresentedChoice ? "affirmative_last_option" as const : proposedChoice?.basis || null;
  const resolvedChoice = useLastPresentedChoice || proposedChoice?.basis === "affirmative_last_option"
    ? currentChoices.at(-1) || null
    : explicitChoice;
  contextSnapshot.choiceResolution = resolvedChoice && choiceBasis ? { choice: resolvedChoice, basis: choiceBasis } : null;
  let rawFactUpdates = call.value.factUpdates;
  if (current && resolvedChoice && choiceBasis) {
    const currentConcepts = new Set(current.requiredFactKeys.map(factConcept));
    if (choiceBasis === "affirmative_last_option") {
      rawFactUpdates = rawFactUpdates.filter((fact) => !currentConcepts.has(factConcept(fact.key)));
    }
    const existingUpdateConcepts = new Set(rawFactUpdates.map((fact) => factConcept(fact.key)));
    const choiceFacts = current.requiredFactKeys
      .filter((key) => !existingUpdateConcepts.has(factConcept(key)))
      .map((key) => ({
        key,
        label: humanizeFactKey(key),
        value: resolvedChoice,
        status: choiceBasis === "affirmative_last_option" ? "inferred" as const : "confirmed" as const,
        source: choiceBasis === "affirmative_last_option" ? "inference" as const : "user" as const,
      }));
    rawFactUpdates = [...rawFactUpdates, ...choiceFacts];
  }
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
  let mergedFacts = normalizeConditionalFacts(mergeFacts(args.plan.facts, factUpdates), args.plan.requirements);
  let proposedStatus: TurnOutput["currentRequirementStatus"] = call.value.currentRequirementStatus;
  if (current && resolvedChoice) proposedStatus = "completed";
  const currentPendingConfirmation = current?.pendingConfirmation || (current?.recommendedFacts?.length ? { kind: "recommendation" as const, facts: current.recommendedFacts } : null);
  const acceptedPendingConfirmation = semanticIntents.has("confirm_assumption") && Boolean(currentPendingConfirmation?.facts.length);
  contextSnapshot.pendingConfirmationAccepted = acceptedPendingConfirmation;
  if (acceptedPendingConfirmation && currentPendingConfirmation?.facts.length) {
    const confirmedRecommendationFacts: SourcingFact[] = currentPendingConfirmation.facts.map((fact) => ({
      ...fact,
      key: cleanId(fact.key, "fact"),
      status: "confirmed",
      source: "user",
      sourceMessageId: args.latestUserMessageId,
      updatedAt: now,
    }));
    factUpdates = mergeFacts(factUpdates, confirmedRecommendationFacts);
    mergedFacts = normalizeConditionalFacts(mergeFacts(args.plan.facts, factUpdates), args.plan.requirements);
    proposedStatus = "completed";
  }
  const proposedPendingConfirmation = current && call.value.pendingConfirmation ? {
    kind: call.value.pendingConfirmation.kind,
    facts: call.value.pendingConfirmation.facts
      .map((fact) => ({ ...fact, key: cleanId(fact.key, "fact") }))
      .filter((fact) => current.requiredFactKeys.some((key) => factConcept(key) === factConcept(fact.key))),
  } : null;
  const requestedReplan = call.value.needsReplan;
  const replanReason = call.value.replanReason;
  const preserveExisting = semanticIntents.has("preserve_existing");
  const structuralCorrection = factUpdates.some((fact) => isPlanDefiningFactKey(fact.key) && args.plan.facts.find((existing) => factConcept(existing.key) === factConcept(fact.key))?.value !== fact.value);
  const simpleCompletedCorrection = !current && (semanticIntents.has("correction") || semanticIntents.has("backtrack")) && factUpdates.length > 0 && !structuralCorrection;
  const needsReplan = structuralCorrection || (requestedReplan && !simpleCompletedCorrection && !(preserveExisting && !structuralCorrection));
  const currentHasRecordedAnswer = Boolean(current && current.requiredFactKeys.every((key) => mergedFacts.some((fact) => factSatisfies(key, fact, true))));
  if (preserveExisting && currentHasRecordedAnswer) proposedStatus = "completed";
  const mayApplyAssumptions = clarificationBudgetExhausted && !preserveExisting && !needsReplan && proposedStatus !== "user_does_not_know" && proposedStatus !== "not_applicable";
  const modelRecordedGuidedAssumptions = Boolean(
    current
    && proposedStatus === "completed"
    && current.requiredFactKeys.every((key) => factUpdates.some((fact) => fact.status === "inferred" && factSatisfies(key, fact, true))),
  );
  let validation = validateCompletion(current, proposedStatus, mergedFacts, mayApplyAssumptions || modelRecordedGuidedAssumptions || (preserveExisting && currentHasRecordedAnswer));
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
    mergedFacts = normalizeConditionalFacts(mergeFacts(args.plan.facts, factUpdates), args.plan.requirements);
    assumptionFacts = mergedFacts.filter((fact) => current.requiredFactKeys.includes(fact.key) && fact.status === "inferred" && fact.value.trim());
    validation = validateCompletion(current, "completed", mergedFacts, true);
    if (validation.status === "completed") {
      forcedAdvance = true;
      validation = { ...validation, reason: "The clarification budget was exhausted, so unresolved facts were recorded as explicit working assumptions and the conversation advanced." };
    }
  }
  const latestMessageLooksLikeSideDiscussion = Boolean(
    validation.status === "in_progress"
    && factUpdates.length === 0
    && (/\?/.test(latestText) || semanticIntents.has("ask_for_clarification") || semanticIntents.has("side_discussion")),
  );
  let requirements = args.plan.requirements.map((requirement) => {
    if (requirement.id === current?.id) return {
      ...requirement,
      status: validation.status,
      clarificationAttempts: validation.status === "in_progress" && !latestMessageLooksLikeSideDiscussion ? priorClarificationAttempts + 1 : priorClarificationAttempts,
      pendingConfirmation: validation.status === "in_progress"
        ? proposedPendingConfirmation?.facts.length
          ? proposedPendingConfirmation
          : semanticIntents.has("reject_assumption") || semanticIntents.has("correction")
            ? null
            : requirement.pendingConfirmation
        : null,
    };
    if (["not_started", "in_progress", "invalidated"].includes(requirement.status) && requirement.requiredFactKeys.length && requirement.requiredFactKeys.every((key) => mergedFacts.some((fact) => factSatisfies(key, fact, true)))) return { ...requirement, status: "completed" as const };
    return requirement;
  });
  const priorArtwork = requirements.find((requirement) => requirement.id === "branding_artwork_readiness");
  requirements = syncConditionalRequirementBranches(syncBrandingArtworkBranch(requirements, mergedFacts), mergedFacts);
  const artwork = requirements.find((requirement) => requirement.id === "branding_artwork_readiness");
  const artworkJustActivated = artwork?.status === "not_started" && priorArtwork?.status !== "not_started" && priorArtwork?.status !== "in_progress";
  const updatedCurrentIndex = requirements.findIndex((requirement) => requirement.id === current?.id);
  const unresolvedAfterCurrent = requirements.slice(Math.max(0, updatedCurrentIndex + 1)).filter((requirement) => ["not_started", "in_progress", "invalidated"].includes(requirement.status));
  const unresolved = artworkJustActivated && artwork
    ? [artwork, ...unresolvedAfterCurrent.filter((requirement) => requirement.id !== artwork.id)]
    : unresolvedAfterCurrent;
  const proposedNextId = call.value.nextRequirementId ? cleanId(call.value.nextRequirementId, "") : null;
  const proposedNext = unresolved.find((requirement) => requirement.id === proposedNextId);
  const currentRequirementId = ["completed", "user_does_not_know", "not_applicable"].includes(validation.status)
    ? artworkJustActivated && artwork ? artwork.id : proposedNext?.id || unresolved[0]?.id || null
    : current?.id || args.plan.currentRequirementId;
  for (const requirement of requirements) {
    if (requirement.id === currentRequirementId && requirement.status !== "in_progress") requirement.status = "in_progress";
  }
  let plan: SourcingPlan = { ...args.plan, facts: mergedFacts, requirements, currentRequirementId, updatedAt: now };
  let responseText = call.value.reply;
  if (resolvedChoice && choiceBasis === "affirmative_last_option") {
    responseText = `I’ll take that as ${resolvedChoice}. You can correct me if you meant another option.`;
  }
  if (mayApplyAssumptions && validation.status === "completed" && (assumptionFacts.length || forcedAdvance)) {
    const activeNext = requirements.find((requirement) => requirement.id === currentRequirementId);
    if (activeNext) {
      const delegatedDecision = semanticIntents.has("request_recommendation") || semanticIntents.has("leave_to_supplier");
      responseText = assumptionFacts.length
        ? delegatedDecision
          ? `Based on what you've told me, I recommend using this working approach: ${assumptionFacts.map((fact) => `${fact.label}: ${fact.value}`).join("; ")}. You can correct it at any time.`
          : `I couldn’t fully confirm this, so I’ll proceed with these working assumptions for now: ${assumptionFacts.map((fact) => `${fact.label}: ${fact.value}`).join("; ")}. You can correct them at any time.`
        : `Thanks—I have enough information to proceed with ${current?.label.toLowerCase() || "this part"}. You can correct it at any time.`;
      responseText += `\n\n[${activeNext.label}]\n${activeNext.suggestedQuestion}`;
    }
  }
  if (preserveExisting && validation.status === "completed") {
    const activeNext = requirements.find((requirement) => requirement.id === currentRequirementId);
    responseText = semanticIntents.has("correction")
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
  if (["completed", "user_does_not_know", "not_applicable"].includes(validation.status) && activeNext) {
    const acknowledgement = acknowledgementBeforeQuestion(responseText);
    responseText = `${acknowledgement ? `${acknowledgement}\n\n` : ""}[${activeNext.label}]\n${activeNext.suggestedQuestion}`;
  }
  let finalRfqReady = !currentRequirementId && looksLikeSupplierReadyRfq(responseText);
  let finalRfqDurationMs = 0;
  let finalRfqAttempts = 0;
  if (!currentRequirementId && !finalRfqReady) {
    const finalRfq = await generateFinalRfq({ model, baseSystemPrompt: args.baseSystemPrompt, plan });
    responseText = finalRfq.value;
    finalRfqDurationMs = finalRfq.durationMs;
    finalRfqAttempts = finalRfq.attempts;
    finalRfqReady = looksLikeSupplierReadyRfq(responseText);
  }
  const timelineWarning = tightDeliveryWarning(factUpdates, latestText);
  if (timelineWarning && !/tight (?:sourcing )?(?:deadline|timeline|window)/i.test(responseText)) {
    responseText = `${timelineWarning}\n\n${responseText}`;
  }
  await saveFacts(plan, args.latestUserMessageId);
  await persistUpdatedPlan(plan);
  const timings = args.initialTimings || { plannerLatencyMs: 0, researchLatencyMs: 0 };
  return {
    text: responseText,
    model,
    durationMs: call.durationMs + evaluatorTrace.durationMs + finalRfqDurationMs,
    attempts: Math.max(call.attempts, finalRfqAttempts),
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
    servedFromPlan: false,
    finalRfqReady,
  };
}

export async function recordTurnDecision(args: { sessionId: string; userMessageId: string; assistantMessageId: string; result: TurnResult; responseDurationMs?: number }) {
  const { result } = args;
  const contextSnapshot = { ...result.contextSnapshot, _debug: { writerSystemPrompt: result.writerSystemPrompt, writerMessages: result.writerMessages, contextTokenEstimate: result.contextTokenEstimate, evaluatorTrace: result.evaluatorTrace } };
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
    context_snapshot: contextSnapshot,
    fact_updates: result.factUpdates,
    planner_latency_ms: result.timings.plannerLatencyMs,
    research_latency_ms: result.timings.researchLatencyMs,
    response_latency_ms: args.responseDurationMs ?? result.durationMs,
  }).select("id").single();
  if (error || !data) throw new Error(error?.message || "Could not store the turn decision.");
  return { id: data.id as string, contextSnapshot };
}
