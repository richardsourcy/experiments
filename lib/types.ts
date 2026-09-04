export type ModelKey = "luna" | "terra";
export type Override = "automatic" | ModelKey;
export type UserIntent = "direct_answer" | "request_recommendation" | "confirm_assumption" | "reject_assumption" | "correction" | "preserve_existing" | "ask_for_clarification" | "side_discussion" | "leave_to_supplier" | "backtrack" | "continue" | "refusal" | "other";

export type LatencyBreakdown = {
  totalMs: number;
  replyModelMs: number;
  planningMs: number;
  auditMs: number;
  evaluatorMs: number;
  researchMs: number;
  appAndDatabaseMs: number;
  requestSetupMs?: number;
  orchestrationOverheadMs?: number;
  responseSavingMs?: number;
};

export type RequirementPriority = "essential" | "quote_affecting" | "optional";
export type RequirementStatus = "not_started" | "in_progress" | "deferred" | "completed" | "user_does_not_know" | "not_applicable" | "invalidated";
export type FactStatus = "confirmed" | "inferred" | "market_guidance" | "unknown";

export type ResearchFinding = {
  id: string;
  stream: "quote_requirements" | "product_edge_cases" | "compliance" | "commercial_feasibility";
  title: string;
  detail: string;
  whyItMatters: string;
  priority: RequirementPriority;
  applicability?: "applicable" | "conditional" | "not_applicable";
  applicabilityReason?: string;
  triggerConditions?: string[];
  sourceLabel: string;
  sourceUrl: string | null;
  sourceType: "primary" | "manufacturer" | "supplier" | "secondary" | "model_knowledge";
  confidence: "high" | "medium" | "low";
  decisionAxis: string;
  requiredFactKeys: string[];
  suggestedQuestion: string;
};

export type SourcingFact = {
  key: string;
  label: string;
  value: string;
  status: FactStatus;
  source: "user" | "image" | "research" | "inference";
  sourceMessageId: string | null;
  updatedAt: string;
};

export type PlanRequirement = {
  id: string;
  label: string;
  rationale: string;
  supplierReason: string;
  priority: RequirementPriority;
  requiredFactKeys: string[];
  optionalFactKeys: string[];
  completionRule: string;
  dependencies: string[];
  activation?: {
    factKey: string;
    matchValues: string[];
  } | null;
  suggestedQuestion: string;
  suggestedChoices?: string[];
  expertGuidance?: string;
  recommendedFacts?: Array<{ key: string; label: string; value: string }>;
  pendingConfirmation?: {
    kind: "recommendation" | "interpretation" | "working_default";
    facts: Array<{ key: string; label: string; value: string }>;
  } | null;
  ownerModel: ModelKey;
  researchFindingIds: string[];
  status: RequirementStatus;
  clarificationAttempts?: number;
};

export type NextQuestionBrief = {
  sourcingGoal: string;
  currentTask: {
    requirementId: string | null;
    label: string;
    supplierReason: string;
    suggestedQuestion: string;
    completionRule: string;
    requiredFactKeys: string[];
    expertGuidance?: string;
    recommendedFacts?: Array<{ key: string; label: string; value: string }>;
    pendingConfirmation?: {
      kind: "recommendation" | "interpretation" | "working_default";
      facts: Array<{ key: string; label: string; value: string }>;
    } | null;
    clarificationAttempts: number;
    clarificationsRemaining: number;
  } | null;
  guidance: {
    watchFor: string[];
    allowedFollowUp: string;
    doNotAskYet: string[];
  };
  ifResolved: {
    requirementId: string;
    label: string;
    suggestedQuestion: string;
  } | null;
};

export type FactsLedger = {
  userConfirmedAndCorrected: SourcingFact[];
  relevantGuidanceAndInferences: SourcingFact[];
  explicitUnknowns: SourcingFact[];
  relevantImageFacts: SourcingFact[];
};

export type SourcingPlan = {
  id: string;
  sessionId: string;
  version: number;
  productSummary: string;
  eligibility: { allowed: boolean; reason: string | null };
  facts: SourcingFact[];
  requirements: PlanRequirement[];
  research: ResearchFinding[];
  currentRequirementId: string | null;
  replanReason: string | null;
  debug?: {
    phase?: "discovery" | "questionnaire";
    plannerModel: ModelKey;
    plannerSystemPrompt: string;
    researchSystemPrompt: string | null;
    discovery?: {
      model: "terra";
      systemPrompt: string;
      durationMs: number;
      attempts: number;
      output: {
        eligibility: { allowed: boolean; reason: string | null };
        product: { state: "missing" | "ambiguous" | "confirmed"; value: string | null };
        useCase: { state: "missing" | "inferred_unconfirmed" | "confirmed"; value: string | null };
        reply: string;
      };
    };
    questionAudit?: {
      model: "terra";
      systemPrompt: string;
      inputFingerprint: string;
      outputFingerprint: string;
      durationMs: number;
      attempts: number;
      groups: Array<{
        sourceRequirementIds: string[];
        disposition: "ask_buyer" | "defer_until_context" | "remove";
        guidance: {
          text: string;
          recommendedFacts: Array<{ key: string; label: string; value: string }>;
        } | null;
      }>;
      additions?: Array<{
        label: string;
        requiredFactKeys: string[];
        buyerQuestion: string;
        suggestedChoices?: string[];
        guidance: {
          text: string;
          recommendedFacts: Array<{ key: string; label: string; value: string }>;
        } | null;
        insertBeforeRequirementId: string | null;
      }>;
    };
  };
  createdAt: string;
  updatedAt: string;
};

export type StudyMessage = {
  id: string;
  session_id: string;
  ordinal: number;
  role: "user" | "assistant";
  content: string;
  model_key: ModelKey | null;
  topic_id: string | null;
  routing_reason: string | null;
  duration_ms: number | null;
  perceived_duration_ms?: number | null;
  latency_breakdown?: LatencyBreakdown | null;
  attempts: number | null;
  image_object_path: string | null;
  image_name: string | null;
  image_mime_type: string | null;
  created_at: string;
};
