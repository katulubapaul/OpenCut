export interface RecordedRequest<TRequest> {
  readonly sequence: number;
  readonly request: TRequest;
}

type QueuedResult<TResponse> =
  { type: "response"; value: TResponse } | { type: "error"; error: unknown };

function clone<T>(value: T): T {
  return structuredClone(value);
}

/** Records exact transport inputs and returns explicitly queued deterministic outcomes. */
export class RecordingTransport<TRequest, TResponse> {
  private readonly recorded: Array<RecordedRequest<TRequest>> = [];
  private readonly outcomes: Array<QueuedResult<TResponse>> = [];

  public queueResponse(response: TResponse): this {
    this.outcomes.push({ type: "response", value: clone(response) });
    return this;
  }

  public queueError(error: unknown): this {
    this.outcomes.push({ type: "error", error });
    return this;
  }

  public async send(request: TRequest): Promise<TResponse> {
    this.recorded.push(
      Object.freeze({
        sequence: this.recorded.length,
        request: clone(request),
      }),
    );
    const outcome = this.outcomes.shift();
    if (outcome === undefined) {
      throw new Error("RecordingTransport has no queued outcome");
    }
    if (outcome.type === "error") throw outcome.error;
    return clone(outcome.value);
  }

  public calls(): ReadonlyArray<RecordedRequest<TRequest>> {
    return this.recorded.map((call) => Object.freeze(clone(call)));
  }

  public reset(): void {
    this.recorded.length = 0;
    this.outcomes.length = 0;
  }
}

export interface ToolInvocation {
  serverId: string;
  toolName: string;
  inputs: unknown;
}

export class RecordingToolTransport<TResponse = unknown> extends RecordingTransport<
  ToolInvocation,
  TResponse
> {
  public invoke(serverId: string, toolName: string, inputs: unknown): Promise<TResponse> {
    return this.send({ serverId, toolName, inputs });
  }
}

export interface ProviderRequest {
  destination: string;
  contentCategories: string[];
  payload: unknown;
}

export class RecordingProviderTransport<TResponse = unknown> extends RecordingTransport<
  ProviderRequest,
  TResponse
> {}
