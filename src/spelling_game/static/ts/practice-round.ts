// Keep missed words in this set until they are spelled correctly on a later turn.
export class PracticeRound<T extends { id: number }> {
  private readonly prompts = new Map<number, T>();
  private readonly mastered = new Set<number>();
  private readonly missed = new Map<number, string | null>();
  private readonly reviews: T[] = [];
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
    return this.mastered.size;
  }

  get needsNewWord(): boolean {
    return this.prompts.size < this.target;
  }

  get complete(): boolean {
    return !this.needsNewWord && this.target > 0 && this.reviews.length === 0 && this.score === this.prompts.size;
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

  hasPendingReview(id: number): boolean {
    return this.reviews.some((prompt) => prompt.id === id);
  }

  takeReview(): T | null {
    // Save missed words for the end of the set, after all fresh words.
    if (this.needsNewWord) {
      return null;
    }
    return this.reviews.shift() ?? null;
  }

  recordAttempt(prompt: T, correct: boolean, spelling: string | null = null): void {
    this.rememberSpelling(prompt.id, spelling);
    // More guesses on this turn neither duplicate nor cancel its scheduled review.
    if (this.hasPendingReview(prompt.id)) {
      return;
    }

    if (correct) {
      this.mastered.add(prompt.id);
      return;
    }

    if (!this.missed.has(prompt.id)) {
      this.missed.set(prompt.id, spelling);
    }
    this.reviews.push(prompt);
  }

  rememberSpelling(id: number, spelling: string | null): void {
    if (spelling !== null && this.missed.has(id)) {
      this.missed.set(id, spelling);
    }
  }
}
