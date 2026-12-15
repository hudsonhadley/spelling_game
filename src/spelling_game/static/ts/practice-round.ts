// Ask each word once, allowing retries on its current turn without re-queueing it.
export class PracticeRound<T extends { id: number }> {
  private readonly prompts = new Map<number, T>();
  private readonly finished = new Set<number>();
  private readonly firstTryCorrect = new Set<number>();
  private readonly missed = new Map<number, string | null>();
  private target: number;

  constructor(private readonly maximum: number) {
    this.target = maximum;
  }

  get askedIds(): number[] {
    return [...this.prompts.keys()];
  }

  get total(): number {
    return this.target;
  }

  get score(): number {
    return this.firstTryCorrect.size;
  }

  get needsNewWord(): boolean {
    return this.prompts.size < this.target;
  }

  get complete(): boolean {
    return !this.needsNewWord && this.target > 0 && this.finished.size === this.prompts.size;
  }

  get missedWords(): string[] {
    return [...this.missed.values()].filter((word): word is string => word !== null);
  }

  setAvailable(available: number): void {
    this.target = Math.max(this.prompts.size, Math.min(this.maximum, available));
  }

  endNewWords(): void {
    // The server can run out of usable definitions before reaching the target.
    this.target = this.prompts.size;
  }

  add(prompt: T): void {
    this.prompts.set(prompt.id, prompt);
  }

  hasMissed(id: number): boolean {
    return this.missed.has(id);
  }

  recordAttempt(prompt: T, correct: boolean, spelling: string | null = null): void {
    if (this.finished.has(prompt.id)) return;
    this.rememberSpelling(prompt.id, spelling);
    if (correct) {
      if (!this.hasMissed(prompt.id)) this.firstTryCorrect.add(prompt.id);
      this.finished.add(prompt.id);
      return;
    }

    if (!this.missed.has(prompt.id)) {
      this.missed.set(prompt.id, spelling);
    }
  }

  recordReveal(prompt: T, spelling: string): void {
    if (this.finished.has(prompt.id)) return;
    this.recordAttempt(prompt, false, spelling);
    this.finished.add(prompt.id);
  }

  rememberSpelling(id: number, spelling: string | null): void {
    if (spelling !== null && this.missed.has(id)) {
      this.missed.set(id, spelling);
    }
  }
}
