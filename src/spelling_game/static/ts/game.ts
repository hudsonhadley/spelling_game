// Game screen logic, compiled to static/dist/game.js with `npm run build`.
//
// The server owns the words: it sends a word id, the definition(s) and an audio
// URL (both from Merriam-Webster), never the spelling. Guesses are checked by
// POSTing them to the server, which reveals the word only when the guess is
// correct or the player asks to see it.
import * as storage from "./storage.js";
import { PracticeRound } from "./practice-round.js";

const ROUND_LENGTH = 8;
const MISSED_WORD_LIMIT = 25;
const DIFFICULTIES = ["easy", "medium", "hard"];

interface WordPrompt {
  id: number;
  available: number;
  definitions: string[];
  part_of_speech: string | null;
  audio_url: string | null;
  list_name?: string;
}

interface RoundOver {
  done: true;
  available: number;
  list_name?: string;
}

interface AnswerResult {
  correct: boolean;
  word: string | null;
}

class ApiError extends Error {
  constructor(message: string, readonly status: number) {
    super(message);
  }
}

function byId<T extends HTMLElement>(id: string): T {
  const element = document.getElementById(id);
  if (!element) {
    throw new Error(`Missing element #${id}`);
  }
  return element as T;
}

const els = {
  error: byId<HTMLDivElement>("game-error"),
  round: byId<HTMLSpanElement>("round"),
  score: byId<HTMLElement>("score"),
  total: byId<HTMLElement>("word-total"),
  title: byId<HTMLElement>("game-title"),
  playButton: byId<HTMLButtonElement>("play-word"),
  audio: byId<HTMLAudioElement>("word-audio"),
  audioStatus: byId<HTMLElement>("audio-status"),
  definitionBox: byId<HTMLElement>("definition-box"),
  partOfSpeech: byId<HTMLElement>("part-of-speech"),
  definitions: byId<HTMLOListElement>("definitions"),
  form: byId<HTMLFormElement>("spelling-form"),
  answer: byId<HTMLInputElement>("answer"),
  checkButton: byId<HTMLButtonElement>("check-answer"),
  feedback: byId<HTMLElement>("feedback"),
  revealButton: byId<HTMLButtonElement>("reveal-word"),
  nextButton: byId<HTMLButtonElement>("next-word"),
  wordActions: byId<HTMLElement>("word-actions"),
  playAgainButton: byId<HTMLButtonElement>("play-again"),
  homeButton: byId<HTMLAnchorElement>("home-after-game"),
  review: byId<HTMLElement>("round-review"),
  reviewMessage: byId<HTMLElement>("review-message"),
  missedWords: byId<HTMLUListElement>("missed-words"),
};

const csrfToken =
  document.querySelector<HTMLMetaElement>('meta[name="csrf-token"]')?.content ?? "";

const searchParams = new URLSearchParams(window.location.search);
const listId = searchParams.get("list_id");
const missedPractice = searchParams.get("practice") === "missed";
const requested = searchParams.get("difficulty") ?? "";
const difficulty = DIFFICULTIES.includes(requested) ? requested : "easy";
let practiceName = missedPractice ? "Recent missed words" : listId !== null ? "Word list" : difficulty;

// ---- game state ----------------------------------------------------------
const round = new PracticeRound<WordPrompt>(
  missedPractice ? MISSED_WORD_LIMIT : listId !== null ? Number.MAX_SAFE_INTEGER : ROUND_LENGTH,
);
let current: WordPrompt | null = null;
let resolved = false; // this word was corrected or revealed; it will not return
let complete = false; // the round is over
let busy = false;
let advanceTimer: number | undefined;
let playbackAttempt = 0;

// ---- server calls --------------------------------------------------------
async function api<T>(url: string, init: RequestInit = {}): Promise<T> {
  const headers = new Headers(init.headers);
  headers.set("Accept", "application/json");
  headers.set("X-CSRFToken", csrfToken);

  const response = await fetch(url, { ...init, headers });

  if (response.status === 401) {
    // Session expired: log in again, then come back to this page.
    const back = window.location.pathname + window.location.search;
    window.location.href = `/login?next=${encodeURIComponent(back)}`;
    throw new ApiError("Please log in to continue.", 401);
  }

  let body: unknown = null;
  try {
    body = await response.json();
  } catch {
    // Not JSON (e.g. a server error page); use the generic message below.
  }

  if (!response.ok) {
    const message =
      body && typeof body === "object" && "error" in body && typeof body.error === "string"
        ? body.error
        : `Request failed (${response.status}).`;
    throw new ApiError(message, response.status);
  }
  return body as T;
}

function postJson<T>(url: string, payload: unknown): Promise<T> {
  return api<T>(url, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload),
  });
}

// ---- UI helpers ----------------------------------------------------------
function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : "Something went wrong.";
}

function showError(message: string): void {
  els.error.textContent = message;
  els.error.hidden = false;
}

function clearError(): void {
  els.error.hidden = true;
  els.error.textContent = "";
}

function showFeedback(message: string, style: string): void {
  els.feedback.className = `alert alert-${style} mt-3 mb-0`;
  els.feedback.textContent = message;
}

function clearFeedback(): void {
  els.feedback.className = "mt-3";
  els.feedback.textContent = "";
}

function updateRoundLabel(): void {
  els.round.textContent = `${practiceName} - Word ${round.askedIds.length} of ${round.total}`;
  els.score.textContent = String(round.score);
  els.total.textContent = String(round.total);
}

function stopAudio(): void {
  playbackAttempt += 1;
  els.audio.pause();
}

function showPlaybackError(): void {
  els.audioStatus.textContent = "The pronunciation could not be played. Press Play word to try again.";
}

async function playWord(): Promise<void> {
  if (resolved || complete || !current?.audio_url) {
    return;
  }
  const attempt = ++playbackAttempt;
  els.audioStatus.textContent = "Playing word...";
  els.answer.focus();
  try {
    els.audio.currentTime = 0;
    await els.audio.play();
  } catch (error) {
    if (attempt === playbackAttempt) {
      if (error instanceof DOMException && error.name === "NotAllowedError") {
        els.audioStatus.textContent = "Press Play word to hear the pronunciation.";
      } else {
        showPlaybackError();
      }
    }
  }
}

function renderPrompt(prompt: WordPrompt): void {
  current = prompt;
  resolved = false;

  updateRoundLabel();
  els.partOfSpeech.textContent = prompt.part_of_speech ?? "";
  els.definitions.replaceChildren(
    ...prompt.definitions.map((text) => {
      const item = document.createElement("li");
      item.textContent = text; // textContent, never innerHTML: text comes from an API
      return item;
    }),
  );
  els.definitionBox.hidden = false;

  stopAudio();
  if (prompt.audio_url) {
    els.audio.src = prompt.audio_url;
    els.playButton.disabled = false;
  } else {
    els.audio.removeAttribute("src");
    els.playButton.disabled = true;
    els.audioStatus.textContent = "No pronunciation is available for this word. Use the definition.";
  }

  els.answer.value = "";
  els.answer.disabled = false;
  els.checkButton.disabled = false;
  els.revealButton.disabled = false;
  els.nextButton.disabled = true;
  els.nextButton.textContent = "Next word";
  clearFeedback();
  els.answer.focus();
  void playWord();
}

function finishWord(feedbackDuration: number): void {
  resolved = true;
  stopAudio();
  els.playButton.disabled = true;
  els.audioStatus.textContent = "";
  els.answer.disabled = true;
  els.checkButton.disabled = true;
  els.revealButton.disabled = true;
  els.nextButton.disabled = round.complete;
  els.wordActions.hidden = round.complete;
  updateRoundLabel();
  advanceTimer = window.setTimeout(onNext, feedbackDuration);
}

function saveStats(): void {
  const stats = storage.stats();
  stats.rounds += 1;
  stats.correct += round.score;
  stats.total += round.askedIds.length;
  try {
    storage.save("spelling.stats", stats);
    els.audioStatus.textContent = "Round saved! See your stats on the home page.";
  } catch {
    els.audioStatus.textContent = "Practice complete! Browser storage is unavailable, so your stats could not be saved.";
  }
}

function finishRound(): void {
  if (complete || !round.complete) {
    return;
  }
  complete = true;
  window.clearTimeout(advanceTimer);
  advanceTimer = undefined;
  stopAudio();
  updateRoundLabel();
  els.title.textContent = "Practice complete!";
  els.round.textContent = `${practiceName} - Set complete`;
  els.definitionBox.hidden = true;
  showFeedback(
    missedPractice
      ? `You finished all ${round.total} words! Words spelled correctly on the first try were removed from your missed-word list.`
      : `You finished ${round.total} ${round.total === 1 ? "word" : "words"}! ${round.score} correct on the first try.`,
    "success",
  );
  els.wordActions.hidden = true;
  els.form.hidden = true;
  els.playButton.hidden = true;
  els.playAgainButton.hidden = false;
  els.homeButton.hidden = false;
  els.playButton.disabled = true;
  els.answer.disabled = true;
  els.checkButton.disabled = true;
  els.revealButton.disabled = true;
  const missedWords = round.missedWords;
  els.missedWords.replaceChildren(
    ...missedWords.map((word) => {
      const item = document.createElement("li");
      item.className = "list-group-item";
      item.textContent = word;
      return item;
    }),
  );
  els.reviewMessage.textContent = missedWords.length
    ? missedPractice
      ? "These words stay in your recent missed words for next time. Words spelled correctly on the first try were removed."
      : "These words were saved to your recent missed words for later practice, including any you corrected after a mistake."
    : missedPractice
      ? "You spelled every word correctly on the first try and cleared this missed-word set!"
      : "You spelled every word correctly on the first try!";
  els.missedWords.hidden = missedWords.length === 0;
  els.review.hidden = false;
  saveStats();
  els.playAgainButton.focus();
}

// ---- game flow -----------------------------------------------------------
async function loadNextWord(): Promise<void> {
  if (busy) {
    return;
  }
  busy = true;
  clearError();
  els.nextButton.disabled = true;
  try {
    if (!round.needsNewWord) {
      finishRound();
      return;
    }

    const params = new URLSearchParams({ exclude: round.askedIds.join(",") });
    if (missedPractice) {
      params.set("practice", "missed");
    } else {
      params.set(listId !== null ? "list_id" : "difficulty", listId ?? difficulty);
    }
    const next = await api<WordPrompt | RoundOver>(`/api/game/word?${params}`);

    if (next.list_name) practiceName = next.list_name;
    // Correct first attempts shrink the saved history while this set is playing.
    // Keep this set's original size so the remaining words are still asked.
    if (!missedPractice || round.askedIds.length === 0) round.setAvailable(next.available);
    if ("done" in next) {
      round.endNewWords();
      if (round.askedIds.length === 0) {
        complete = true;
        updateRoundLabel();
        els.round.textContent = `${practiceName} - No words`;
        const noMisses = missedPractice && next.available === 0;
        els.title.textContent = noMisses ? "No missed words yet" : "No words available";
        els.audioStatus.textContent = noMisses
          ? "This list fills up automatically as you miss words. Try a difficulty or another word list first!"
          : "There are no words available in this practice set yet.";
        els.nextButton.textContent = "Try again";
        els.nextButton.disabled = false;
      } else {
        finishRound();
      }
      return;
    }
    round.add(next);
    renderPrompt(next);
  } catch (error) {
    showError(errorMessage(error));
    // Let the player try again; the same next button re-requests the word.
    els.nextButton.disabled = false;
  } finally {
    busy = false;
  }
}

async function checkAnswer(event: SubmitEvent): Promise<void> {
  event.preventDefault();
  if (resolved || !current || busy) {
    return;
  }
  const typed = els.answer.value.trim();
  if (!typed) {
    showFeedback("Type your spelling first.", "warning");
    els.answer.focus();
    return;
  }

  busy = true;
  clearError();
  els.checkButton.disabled = true;
  try {
    const result = await postJson<AnswerResult>("/api/game/answer", {
      id: current.id,
      answer: typed,
      ...(missedPractice ? { practice: "missed", had_mistake: round.hasMissed(current.id) } : {}),
    });
    if (result.correct) {
      round.recordAttempt(current, true, result.word);
      showFeedback(
        round.hasMissed(current.id)
          ? "Correct! This word stays in your missed-word list for later practice."
          : missedPractice
            ? "Correct! This word was removed from your missed-word list."
            : "Correct on your first try!",
        "success",
      );
      finishWord(1200);
    } else {
      round.recordAttempt(current, false);
      showFeedback("Not quite. Try again or choose Show answer. This word was added to your missed-word list.", "warning");
      els.checkButton.disabled = false;
      els.answer.focus();
      els.answer.select();
    }
  } catch (error) {
    els.checkButton.disabled = false;
    showError(errorMessage(error));
  } finally {
    busy = false;
  }
}

async function revealWord(): Promise<void> {
  if (!current || busy || els.revealButton.disabled) {
    return;
  }
  busy = true;
  clearError();
  try {
    const result = await postJson<{ word: string }>("/api/game/reveal", { id: current.id });
    round.recordReveal(current, result.word);
    showFeedback(`The spelling is "${result.word}". It was added to your missed-word list.`, "info");
    finishWord(3500);
  } catch (error) {
    showError(errorMessage(error));
  } finally {
    busy = false;
  }
}

function onNext(): void {
  window.clearTimeout(advanceTimer);
  advanceTimer = undefined;
  if (complete) {
    window.location.reload();
  } else if (resolved || current === null) {
    // current === null: the very first word failed to load, so retry it.
    if (round.complete) {
      finishRound();
    } else {
      void loadNextWord();
    }
  }
}

els.playButton.addEventListener("click", () => void playWord());
els.audio.addEventListener("ended", () => {
  if (!els.playButton.disabled && els.audio.ended) {
    els.audioStatus.textContent = "Listen again whenever you need.";
  }
});
els.audio.addEventListener("error", () => {
  if (!els.playButton.disabled && els.audio.error) {
    showPlaybackError();
  }
});
els.form.addEventListener("submit", (event) => void checkAnswer(event));
els.revealButton.addEventListener("click", () => void revealWord());
els.nextButton.addEventListener("click", onNext);
els.playAgainButton.addEventListener("click", () => {
  if (complete) window.location.reload();
});
window.addEventListener("pagehide", stopAudio);

// Start the round straight away; the difficulty was chosen on the home page.
els.answer.disabled = true;
els.checkButton.disabled = true;
els.revealButton.disabled = true;
void loadNextWord();

export {};
