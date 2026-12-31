// Shutdown waits for work already started, without serializing requests or
// changing when callers see a failure. Stop admitting new work before drain().
export class PendingWork {
  private readonly pending = new Set<Promise<unknown>>();

  track<T>(task: Promise<T>): Promise<T> {
    this.pending.add(task);
    const remove = () => this.pending.delete(task);
    task.then(remove, remove);
    return task;
  }

  async drain(): Promise<void> {
    await Promise.allSettled(this.pending);
  }
}
