/**
 * jsdom has no PointerEvent, so Testing Library falls back to a plain Event and drops
 * `pointerId`, `button`, and coordinates. This minimal version keeps them.
 */
export function installPointerEvents(): void {
  if (typeof window === "undefined" || "PointerEvent" in window) return;
  class PointerEventPolyfill extends MouseEvent {
    public readonly pointerId: number;
    public readonly pointerType: string;

    public constructor(type: string, init: PointerEventInit = {}) {
      super(type, init);
      this.pointerId = init.pointerId ?? 0;
      this.pointerType = init.pointerType ?? "mouse";
    }
  }
  Object.defineProperty(window, "PointerEvent", { value: PointerEventPolyfill, writable: true });
}
