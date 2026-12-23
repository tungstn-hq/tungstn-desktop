export interface PresentationPumpItem {
  disposalTransferred: boolean;
  dispose(): void;
  signature: string;
}

/** A small in-flight window plus one newest replacement. */
export class BoundedPresentationPump<T extends PresentationPumpItem> {
  private closed = false;
  private activeSignature: string | null = null;
  private inFlight = 0;
  private pending: T | null = null;
  private signature: string | null = null;

  constructor(
    private readonly deliver: (item: T) => Promise<void>,
    private readonly onError: (error: unknown) => void = () => undefined,
    private readonly maxInFlight = 2,
  ) {}

  submit(item: T): void {
    if (this.closed) {
      item.dispose();
      return;
    }
    if (this.signature !== item.signature) {
      this.signature = item.signature;
      this.pending?.dispose();
      this.pending = item;
      this.startPendingIfPossible();
      return;
    }
    if (
      this.inFlight >= Math.max(1, this.maxInFlight)
      || (this.activeSignature !== null && this.activeSignature !== item.signature)
    ) {
      this.pending?.dispose();
      this.pending = item;
      return;
    }
    this.start(item);
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.pending?.dispose();
    this.pending = null;
  }

  get idle(): boolean {
    return this.inFlight === 0 && this.pending === null;
  }

  private start(item: T): void {
    this.activeSignature ??= item.signature;
    this.inFlight += 1;
    void this.deliver(item)
      .catch(this.onError)
      .finally(() => {
        if (!item.disposalTransferred) item.dispose();
        this.inFlight -= 1;
        if (this.inFlight === 0) this.activeSignature = null;
        this.startPendingIfPossible();
      });
  }

  private startPendingIfPossible(): void {
    const next = this.pending;
    if (!next) return;
    if (this.closed) {
      this.pending = null;
      next.dispose();
      return;
    }
    if (this.inFlight >= Math.max(1, this.maxInFlight)) return;
    if (this.activeSignature !== null && this.activeSignature !== next.signature) return;
    this.pending = null;
    this.start(next);
  }
}
