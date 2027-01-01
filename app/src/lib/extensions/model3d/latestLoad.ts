type Bar = { end: () => void };

export class LatestLoad {
  private turn: Promise<unknown> = Promise.resolve();
  private waiting = 0;
  private bar: Bar | null = null;

  async run<T>(isLatest: () => boolean, showBar: () => Bar | null, load: () => Promise<T>): Promise<T | undefined> {
    if (this.waiting++ === 0) this.bar = showBar();
    const mine = this.turn.then(() => (isLatest() ? load() : undefined));
    this.turn = mine.catch(() => {});
    try {
      return await mine;
    } finally {
      if (--this.waiting === 0) {
        this.bar?.end();
        this.bar = null;
      }
    }
  }
}
