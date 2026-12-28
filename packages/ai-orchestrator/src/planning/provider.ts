import type { AiProviderInfoV1 } from "@opencut/contracts";

import type { PlanningContext } from "./context.js";

/*
 * Provider-neutral AI planning interface. A provider receives the Creator's request, the
 * minimal planning context, and the list of operations it may propose. It cannot run
 * code or change the Project; it only answers with a draft, which OpenCut validates,
 * compiles into Edit Commands, and shows as an Edit Plan.
 */

export interface PlanningRequest {
  readonly instruction: string;
  readonly context: PlanningContext;
  /** Operation names the draft may use, with a one-line description each. */
  readonly operations: Readonly<Record<string, string>>;
  readonly signal: AbortSignal;
}

export interface PlanningProviderAnswer {
  /** The untrusted draft. */
  readonly draft: unknown;
  /** Model name and request ID, if the provider reports them. Never credentials. */
  readonly model?: string | null;
  readonly requestId?: string | null;
}

export interface AiPlanningProvider {
  readonly info: AiProviderInfoV1;
  propose(request: PlanningRequest): Promise<PlanningProviderAnswer>;
}

export class AiPlanningError extends Error {
  public readonly code: string;
  public constructor(code: string, message: string) {
    super(message);
    this.name = "AiPlanningError";
    this.code = code;
  }
}

export const AI_PLAN_ERROR_CODES = {
  providerFailed: "AI_PROVIDER_FAILED",
  providerTimeout: "AI_PROVIDER_TIMEOUT",
  invalidOutput: "AI_OUTPUT_INVALID",
  unsupported: "AI_REQUEST_UNSUPPORTED",
  empty: "AI_PLAN_EMPTY",
  interrupted: "AI_PLAN_INTERRUPTED",
} as const;

export const AI_ITEM_ERROR_CODES = {
  invalidShape: "AI_ITEM_INVALID",
  unknownReference: "AI_ITEM_UNKNOWN_REFERENCE",
  outOfRange: "AI_ITEM_OUT_OF_RANGE",
  outsideSelection: "AI_ITEM_OUTSIDE_SELECTION",
  noTarget: "AI_ITEM_NO_TARGET_TRACK",
  rejectedByTimeline: "AI_ITEM_NOT_APPLICABLE",
  tooMany: "AI_ITEM_LIMIT",
} as const;
