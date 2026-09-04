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

export const lightweightResearchOutputSchema = z.object({
  findings: z.array(z.object({
    stream: z.enum(["quote_requirements", "product_edge_cases", "compliance", "commercial_feasibility"]),
    whyItMatters: z.string().min(1).max(240),
    priority: z.enum(["essential", "quote_affecting"]),
    applicability: z.enum(["applicable", "conditional", "not_applicable"]),
    triggerConditions: z.array(z.string().min(1).max(120)).max(3),
    decisionAxis: z.string().min(1).max(80),
    requiredFactKeys: z.array(z.string().max(40).regex(/^[a-z0-9]+(?:_[a-z0-9]+)*$/)).min(1).max(3),
    suggestedQuestion: z.string().min(1).max(180),
  })).max(5),
});

export const questionAuditOutputSchema = z.object({
  groups: z.array(z.object({
    sourceRequirementIds: z.array(z.string().min(1)).min(1).max(6),
    disposition: z.enum(["ask_buyer", "defer_until_context", "remove"]),
    guidance: z.object({
      text: z.string().min(1).max(600),
      recommendedFacts: z.array(z.object({
        key: z.string().max(40).regex(/^[a-z0-9]+(?:_[a-z0-9]+)*$/),
        label: z.string().min(1).max(80),
        value: z.string().min(1).max(160),
      })).min(1).max(3),
    }).nullable(),
  })).max(18),
  additions: z.array(z.object({
    label: z.string().min(1).max(100),
    requiredFactKeys: z.array(z.string().max(40).regex(/^[a-z0-9]+(?:_[a-z0-9]+)*$/)).min(1).max(3),
    buyerQuestion: z.string().min(1).max(180),
    suggestedChoices: z.array(z.string().min(1).max(60)).max(3),
    guidance: z.object({
      text: z.string().min(1).max(600),
      recommendedFacts: z.array(z.object({
        key: z.string().max(40).regex(/^[a-z0-9]+(?:_[a-z0-9]+)*$/),
        label: z.string().min(1).max(80),
        value: z.string().min(1).max(160),
      })).min(1).max(3),
    }).nullable(),
    insertBeforeRequirementId: z.string().min(1).nullable(),
  })).max(2),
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
  activation: z.object({
    factKey: z.string().min(1).max(40),
    matchValues: z.array(z.string().min(1).max(80)).min(1).max(5),
  }).nullable().describe("A structured condition for a deferred follow-up requirement. Null for ordinary requirements."),
  suggestedQuestion: z.string().min(1).max(180).describe("One concise natural question about one decision axis; never a checklist of independent attributes."),
  suggestedChoices: z.array(z.string().min(1).max(60)).max(3).describe("Zero or three concise mutually exclusive buyer choices. Use an empty array when free-form input is more appropriate."),
  ownerModel: z.enum(["luna", "terra"]),
  researchFindingIds: z.array(z.string()),
  status: z.enum(["not_started", "in_progress", "deferred", "completed", "user_does_not_know", "not_applicable", "invalidated"]),
});

export const userIntentSchema = z.enum(["direct_answer", "request_recommendation", "confirm_assumption", "reject_assumption", "correction", "preserve_existing", "ask_for_clarification", "side_discussion", "leave_to_supplier", "backtrack", "continue", "refusal", "other"]);

export const planOutputSchema = z.object({
  productSummary: z.string().min(1),
  eligibility: z.object({ allowed: z.boolean(), reason: z.string().nullable() }),
  researchFindings: lightweightResearchOutputSchema.shape.findings,
  facts: z.array(factSchema),
  requirements: z.array(requirementSchema).min(1).max(18),
  currentRequirementId: z.string().nullable(),
});

export const turnOutputSchema = z.object({
  intents: z.array(userIntentSchema).min(1).max(3),
  reply: z.string().min(1),
  choiceResolution: z.object({
    choice: z.string().min(1).max(60),
    basis: z.enum(["explicit", "affirmative_last_option"]),
  }).nullable().describe("The current structured choice selected by the user's answer. For a standalone affirmation after multiple choices, select the final presented choice."),
  factUpdates: z.array(z.object({
    key: z.string().min(1),
    label: z.string().min(1),
    value: z.string(),
    status: z.enum(["confirmed", "inferred", "market_guidance", "unknown"]),
    source: z.enum(["user", "image", "research", "inference"]),
  })).max(20),
  pendingConfirmation: z.object({
    kind: z.enum(["recommendation", "interpretation", "working_default"]),
    facts: z.array(z.object({
      key: z.string().min(1),
      label: z.string().min(1),
      value: z.string().min(1),
    })).min(1).max(3),
  }).nullable(),
  currentRequirementStatus: z.enum(["in_progress", "completed", "user_does_not_know", "not_applicable"]),
  completionReason: z.string().min(1),
  nextRequirementId: z.string().nullable(),
  needsReplan: z.boolean(),
  replanReason: z.string().nullable(),
});

export const evaluatorOutputSchema = z.object({
  intents: z.array(userIntentSchema).min(1).max(3),
  outcome: z.enum(["complete", "clarify", "replan"]),
  interpretedAnswer: z.string().min(1),
  factUpdates: z.array(factSchema).max(12),
  missingInformation: z.array(z.string()).max(8),
  reason: z.string().min(1),
});

export const discoveryOutputSchema = z.object({
  eligibility: z.object({ allowed: z.boolean(), reason: z.string().nullable() }),
  product: z.object({
    state: z.enum(["missing", "ambiguous", "confirmed"]),
    value: z.string().min(1).nullable(),
  }),
  useCase: z.object({
    state: z.enum(["missing", "inferred_unconfirmed", "confirmed"]),
    value: z.string().min(1).nullable(),
  }),
  reply: z.string().min(1).max(600),
});

export type PlanOutput = z.infer<typeof planOutputSchema>;
export type TurnOutput = z.infer<typeof turnOutputSchema>;
export type EvaluatorOutput = z.infer<typeof evaluatorOutputSchema>;
export type QuestionAuditOutput = z.infer<typeof questionAuditOutputSchema>;
export type DiscoveryOutput = z.infer<typeof discoveryOutputSchema>;
