import type { AiProviderInfoV1 } from "@opencut/contracts";

import type { AiPlanningProvider, PlanningProviderAnswer, PlanningRequest } from "./provider.js";

/*
 * A scripted planning provider for tests and development. It never sends anything
 * anywhere. It records each request so tests can check exactly what a provider receives.
 */

export interface FakePlanningProviderOptions {
  readonly id?: string;
  readonly location?: AiProviderInfoV1["location"];
  /** The answer for the Nth request (0-based). Errors are thrown; promises awaited. */
  readonly respond?: (request: PlanningRequest, index: number) => unknown;
}

export const FAKE_PLANNING_PROVIDER_ID = "fake-planner";

export class FakePlanningProvider implements AiPlanningProvider {
  public readonly info: AiProviderInfoV1;
  public readonly requests: PlanningRequest[] = [];
  readonly #respond: (request: PlanningRequest, index: number) => unknown;

  public constructor(options: FakePlanningProviderOptions = {}) {
    const location = options.location ?? "local";
    this.info = {
      id: options.id ?? FAKE_PLANNING_PROVIDER_ID,
      name: "Test planner",
      destination: location === "local" ? "This computer (test planner)" : "planner.example.test",
      location,
      contentCategories: ["project_structure", "transcript"],
    };
    this.#respond =
      options.respond ??
      ((request) => ({
        items: [
          {
            op: "add_chapter_marker",
            atUs: request.context.selection[0]?.startUs ?? 0,
            title: "Introduction",
            summary: "Add a chapter marker",
            reason: "The lesson starts here.",
          },
        ],
      }));
  }

  public async propose(request: PlanningRequest): Promise<PlanningProviderAnswer> {
    const index = this.requests.length;
    this.requests.push(request);
    if (request.signal.aborted) throw request.signal.reason;
    const response = this.#respond(request, index);
    if (response instanceof Error) throw response;
    return {
      draft: response instanceof Promise ? await response : response,
      model: "fake-1",
      requestId: `fake-${String(index)}`,
    };
  }
}
