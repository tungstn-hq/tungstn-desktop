export interface NotificationNavigation {
  requestId: string;
  clientId: string;
  roomId: string;
  eventId: string | null;
}

// The latest deliberate target supersedes earlier queued clicks. Kept until the
// renderer settles or deliberately cancels it; renderer reload does not lose it.
export class NavigationClickQueue {
  private ready = false;
  private pending: NotificationNavigation | null = null;
  constructor(private readonly send: (target: NotificationNavigation) => void) {}
  enqueue(target: Omit<NotificationNavigation, "requestId">): void {
    this.pending = { ...target, requestId: crypto.randomUUID() };
    this.flush();
  }
  setReady(ready: boolean): void { this.ready = ready; this.flush(); }
  acknowledge(requestId: string): void {
    if (this.pending?.requestId === requestId) this.pending = null;
  }
  private flush(): void { if (this.ready && this.pending) this.send(this.pending); }
}
