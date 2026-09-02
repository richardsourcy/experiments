import { z } from "zod";

export const researchFindingSchema = z.object({
  title: z.string().min(1),
  detail: z.string().min(1),
  whyItMatters: z.string().min(1),
  priority: z.enum(["essential", "quote_affecting", "optional"]),
  applicability: z.enum(["applicable", "conditional", "not_applicable"]),
  applicabilityReason: z.string().min(1).max(300),
  triggerConditions: z.array(z.string().min(1).max(160)).max(5),
  sourceLabel: z.string().min(1),
  sourceUrl: z.string().nullable(),
  sourceType: z.enum(["primary", "manufacturer", "supplier", "secondary", "model_knowledge"]),
  confidence: z.enum(["high", "medium", "low"]),
  decisionAxis: z.string().min(1).max(80).describe("One sourcing decision axis covered by this finding."),
  requiredFactKeys: z.array(z.string().max(40).regex(/^[a-z0-9]+(?:_[a-z0-9]+)*$/)).min(1).max(3).describe("Atomic snake_case facts required to resolve this decision axis. Each key names one fact only and never contains alternatives or instructions."),
  suggestedQuestion: z.string().min(1).max(180).describe("One concise buyer-facing question that collects the required facts."),
});

export const researchOutputSchema = z.object({
  productInterpretation: z.string(),
  findings: z.array(researchFindingSchema).max(12),
});

export const combinedResearchOutputSchema = z.object({
  productInterpretation: z.string(),
  findings: z.array(researchFindingSchema.extend({
    stream: z.enum(["quote_requirements", "product_edge_cases", "compliance", "commercial_feasibility"]),
  })).max(24),
});

export const questionAuditOutputSchema = z.object({
  groups: z.array(z.object({
    sourceRequirementIds: z.array(z.string().min(1)).min(1).max(6),
    canonicalConceptId: z.string().min(1).max(80).regex(/^[a-z0-9]+(?:_[a-z0-9]+)*$/),
    disposition: z.enum(["ask_buyer", "defer_until_context", "remove"]),
    buyerQuestion: z.string().min(1).max(180).nullable(),
    reason: z.string().min(1).max(300),
  })).max(18),
});

const factSchema = z.object({
  key: z.string().min(1),
  label: z.string().min(1),
  value: z.string(),
  status: z.enum(["confirmed", "inferred", "market_guidance", "unknown"]),
  source: z.enum(["user", "image", "research", "inference"]),
});

const requirementSchema = z.object({
  id: z.string().min(1),
  label: z.string().min(1),
  rationale: z.string().min(1),
  supplierReason: z.string().min(1),
  priority: z.enum(["essential", "quote_affecting", "optional"]),
  requiredFactKeys: z.array(z.string()).max(3).describe("Facts from one decision axis only. Multiple keys are allowed only for inseparable parts such as width/height/depth or quantity/unit."),
  optionalFactKeys: z.array(z.string()).max(1).describe("At most one optional fact from the same decision axis."),
  completionRule: z.string().min(1),
  dependencies: z.array(z.string()),
  suggestedQuestion: z.string().min(1).max(180).describe("One concise natural question about one decision axis; never a checklist of independent attributes."),
  ownerModel: z.enum(["luna", "terra"]),
  researchFindingIds: z.array(z.string()),
  status: z.enum(["not_started", "in_progress", "deferred", "completed", "user_does_not_know", "not_applicable", "invalidated"]),
});

export const planOutputSchema = z.object({
  productSummary: z.string().min(1),
  eligibility: z.object({ allowed: z.boolean(), reason: z.string().nullable() }),
  facts: z.array(factSchema),
  requirements: z.array(requirementSchema).min(1).max(18),
  currentRequirementId: z.string().nullable(),
});

export const turnOutputSchema = z.object({
  reply: z.string().min(1),
  factUpdates: z.array(z.object({
    key: z.string().min(1),
    label: z.string().min(1),
    value: z.string(),
    status: z.enum(["confirmed", "inferred", "market_guidance", "unknown"]),
    source: z.enum(["user", "image", "research", "inference"]),
  })).max(20),
  currentRequirementStatus: z.enum(["in_progress", "completed", "user_does_not_know", "not_applicable"]),
  completionReason: z.string().min(1),
  nextRequirementId: z.string().nullable(),
  needsReplan: z.boolean(),
  replanReason: z.string().nullable(),
});

export const evaluatorOutputSchema = z.object({
  outcome: z.enum(["complete", "clarify", "replan"]),
  interpretedAnswer: z.string().min(1),
  factUpdates: z.array(factSchema).max(12),
  missingInformation: z.array(z.string()).max(8),
  reason: z.string().min(1),
});

export type PlanOutput = z.infer<typeof planOutputSchema>;
export type TurnOutput = z.infer<typeof turnOutputSchema>;
export type EvaluatorOutput = z.infer<typeof evaluatorOutputSchema>;
export type QuestionAuditOutput = z.infer<typeof questionAuditOutputSchema>;
