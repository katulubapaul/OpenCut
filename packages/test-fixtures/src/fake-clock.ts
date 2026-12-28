export interface ClockTimerHandle {
  readonly id: number;
}

interface ScheduledTimer {
  id: number;
  dueAtMs: number;
  intervalMs: number | null;
  callback: () => void;
}

/** A deterministic clock with explicit advancement and stable FIFO timer ordering. */
export class FakeClock {
  private currentMs: number;
  private nextTimerId = 1;
  private readonly timers = new Map<number, ScheduledTimer>();

  public constructor(startMs = 0) {
    if (!Number.isFinite(startMs)) {
      throw new RangeError("Clock start must be finite");
    }
    this.currentMs = startMs;
  }

  public now(): number {
    return this.currentMs;
  }

  public setTimeout(callback: () => void, delayMs: number): ClockTimerHandle {
    return this.schedule(callback, delayMs, null);
  }

  public setInterval(callback: () => void, intervalMs: number): ClockTimerHandle {
    if (intervalMs <= 0) {
      throw new RangeError("Interval must be greater than zero");
    }
    return this.schedule(callback, intervalMs, intervalMs);
  }

  public clearTimer(handle: ClockTimerHandle): void {
    this.timers.delete(handle.id);
  }

  public sleep(delayMs: number): Promise<void> {
    return new Promise((resolve) => {
      this.setTimeout(resolve, delayMs);
    });
  }

  public advanceBy(deltaMs: number): void {
    if (!Number.isFinite(deltaMs) || deltaMs < 0) {
      throw new RangeError("Clock advance must be finite and non-negative");
    }
    this.advanceTo(this.currentMs + deltaMs);
  }

  public advanceTo(targetMs: number): void {
    if (!Number.isFinite(targetMs) || targetMs < this.currentMs) {
      throw new RangeError("Clock target cannot precede current time");
    }

    while (true) {
      const due = [...this.timers.values()]
        .filter((timer) => timer.dueAtMs <= targetMs)
        .sort((left, right) => left.dueAtMs - right.dueAtMs || left.id - right.id)[0];
      if (due === undefined) break;

      this.currentMs = due.dueAtMs;
      if (due.intervalMs === null) {
        this.timers.delete(due.id);
      } else {
        due.dueAtMs += due.intervalMs;
      }
      due.callback();
    }
    this.currentMs = targetMs;
  }

  public pendingTimerCount(): number {
    return this.timers.size;
  }

  private schedule(
    callback: () => void,
    delayMs: number,
    intervalMs: number | null,
  ): ClockTimerHandle {
    if (!Number.isFinite(delayMs) || delayMs < 0) {
      throw new RangeError("Timer delay must be finite and non-negative");
    }
    const id = this.nextTimerId++;
    this.timers.set(id, {
      id,
      dueAtMs: this.currentMs + delayMs,
      intervalMs,
      callback,
    });
    return Object.freeze({ id });
  }
}
