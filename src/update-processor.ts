import type { ConversationStorage } from "./session";

export type UpdateOutcome = "processed" | "duplicate" | "uncertain";
type Receipt = { status: "processing" | "done"; startedAt: number };

/** One instance per ledger. Keep the entire read/interpret/write sequence ordered. */
export class UpdateProcessor {
  private tail: Promise<unknown> = Promise.resolve();
  constructor(private storage: ConversationStorage) {}

  run(updateId: number, action: () => Promise<void>): Promise<UpdateOutcome> {
    return this.enqueue(async (): Promise<UpdateOutcome> => {
      const key = `update:${updateId}`;
      const existing = await this.storage.get<Receipt>(key);
      if (existing) return existing.status === "done" ? "duplicate" : "uncertain";
      // Persist before any external side effect. If execution stops after a Sheets write,
      // a retry must not blindly apply it again (especially deletion of a different last row).
      await this.storage.put<Receipt>(key, { status: "processing", startedAt: Date.now() });
      await action();
      await this.storage.put<Receipt>(key, { status: "done", startedAt: Date.now() });
      return "processed";
    });
  }

  enqueue<T>(action: () => Promise<T>): Promise<T> {
    const work = this.tail.then(action);
    this.tail = work.catch(() => undefined);
    return work;
  }
}
