// The game page contains prompts and results; invites stay on the lobby page.
import { api, ApiError, byId, playerName } from "./multiplayer-api.js";
import type { Match, Prompt } from "./multiplayer-api.js";

const els = {
  page: byId<HTMLElement>("multiplayer-page"),
  error: byId<HTMLElement>("match-error"),
  set: byId<HTMLElement>("match-set"),
  players: byId<HTMLElement>("match-players"),
  status: byId<HTMLElement>("match-status"),
  play: byId<HTMLElement>("match-play"),
  progress: byId<HTMLElement>("match-progress"),
  playWord: byId<HTMLButtonElement>("match-play-word"),
  audio: byId<HTMLAudioElement>("match-audio"),
  audioStatus: byId<HTMLElement>("match-audio-status"),
  definition: byId<HTMLElement>("match-definition"),
  length: byId<HTMLElement>("match-length"),
  form: byId<HTMLFormElement>("match-answer-form"),
  answer: byId<HTMLInputElement>("match-answer"),
  submit: byId<HTMLButtonElement>("match-submit"),
  skip: byId<HTMLButtonElement>("match-skip"),
  results: byId<HTMLElement>("match-results"),
  title: byId<HTMLElement>("match-results-title"),
  winnerKicker: byId<HTMLElement>("match-winner-kicker"),
  winnerMessage: byId<HTMLElement>("match-winner-message"),
  scores: byId<HTMLElement>("match-scores"),
  playerOne: byId<HTMLElement>("results-player-one"),
  playerTwo: byId<HTMLElement>("results-player-two"),
  review: byId<HTMLElement>("match-answer-review"),
};

const code = els.page.dataset.roomCode ?? "";
let current: Prompt | null = null;
let match: Match | null = null;
let busy = false;
let polling = false;
let revision = 0;
let pollTimer: number | undefined;
let playbackAttempt = 0;
let stopped = false;

function showError(error: unknown): void {
  if (error instanceof ApiError && error.status === 401) stopped = true;
  els.error.textContent = error instanceof Error ? error.message : "Something went wrong. Please try again.";
  els.error.hidden = false;
}

function stopAudio(): void {
  playbackAttempt += 1;
  els.audio.pause();
}

async function playWord(): Promise<void> {
  if (!current || els.play.hidden) return;
  const attempt = ++playbackAttempt;
  els.audioStatus.textContent = "Playing word...";
  try {
    els.audio.currentTime = 0;
    await els.audio.play();
  } catch {
    if (attempt === playbackAttempt) els.audioStatus.textContent = "Press Play word to hear the pronunciation. If it does not play, try again.";
  }
}

function renderResults(state: Match): void {
  const me = state.players.find((player) => player.is_you)!;
  const other = state.players.find((player) => !player.is_you)!;
  const tied = me.score === other.score;
  const winner = me.score! > other.score! ? me : other;
  els.title.textContent = tied ? "It's a tie!" : `${winner.name} wins the round!`;
  els.winnerKicker.textContent = tied ? "Two spelling stars" : "Round champion";
  els.winnerMessage.textContent = tied
    ? `${me.name} and ${other.name} finished level with ${me.score} of ${state.total} correct!`
    : `${winner.score} of ${state.total} correct. ${winner.is_you ? "You did it!" : "Great spelling!"}`;
  els.scores.replaceChildren(...state.players.map((player) => {
    const column = document.createElement("div");
    column.className = "col-12 col-sm-6";
    const card = document.createElement("section");
    const champion = tied || player === winner;
    card.className = `h-100 rounded-4 border border-2 p-3 ${champion ? "border-warning bg-warning-subtle" : "border-success-subtle bg-body-tertiary"}`;
    const name = document.createElement("h3");
    name.className = "h5 fw-bold text-break";
    name.textContent = playerName(player);
    const score = document.createElement("p");
    score.className = "fs-4 fw-bold text-success mb-2";
    score.textContent = `${player.score} / ${state.total}`;
    card.append(name, score);
    if (champion) {
      const badge = document.createElement("p");
      badge.className = "badge text-bg-warning";
      badge.textContent = tied ? "Tied round" : "Round winner";
      card.append(badge);
    }
    const missed = player.answers!.filter((answer) => !answer.correct);
    const label = document.createElement("p");
    label.className = "fw-semibold mb-2";
    label.textContent = missed.length ? "Missed words" : "No missed words. Perfect round!";
    card.append(label);
    if (missed.length) {
      const list = document.createElement("ul");
      list.className = "list-unstyled mb-0";
      for (const answer of missed) {
        const item = document.createElement("li");
        item.className = "mb-2";
        const word = document.createElement("strong");
        word.className = "d-block text-break";
        word.textContent = answer.word;
        const attempt = document.createElement("span");
        attempt.className = "small text-body-secondary text-break";
        attempt.textContent = answer.answer
          ? `${player.is_you ? "Your answer" : "Their answer"}: ${answer.answer}`
          : "Skipped";
        item.append(word, attempt);
        list.append(item);
      }
      card.append(list);
    }
    column.append(card);
    return column;
  }));
  const [one, two] = state.players;
  els.playerOne.textContent = playerName(one!);
  els.playerTwo.textContent = playerName(two!);
  els.review.replaceChildren(...one!.answers!.map((answer, index) => {
    const row = document.createElement("tr");
    const word = document.createElement("th");
    word.scope = "row";
    word.textContent = answer.word;
    row.append(word);
    for (const entry of [answer, two!.answers![index]!]) {
      const cell = document.createElement("td");
      cell.textContent = `${entry.answer || "Skipped"} — ${entry.correct ? "Correct" : "Incorrect"}`;
      cell.className = entry.correct ? "text-success" : "text-danger";
      row.append(cell);
    }
    return row;
  }));
  els.title.focus();
}

function render(state: Match): void {
  match = state;
  if (state.status === "waiting") {
    stopped = true;
    window.location.replace(`/multiplayer/${state.code}`);
    return;
  }
  els.set.textContent = `${state.selection_name} · ${state.total} words`;
  els.players.replaceChildren(...state.players.map((player) => {
    const item = document.createElement("li");
    item.className = "list-group-item px-0";
    item.textContent = `${playerName(player)}: ${player.answered} / ${state.total} submitted`;
    return item;
  }));
  els.play.hidden = !state.prompt;
  els.players.hidden = state.status === "complete";
  els.results.hidden = state.status !== "complete";
  if (state.status === "complete") {
    stopAudio();
    current = null;
    els.status.textContent = "Game complete!";
    renderResults(state);
  } else if (!state.prompt) {
    stopAudio();
    current = null;
    els.status.textContent = "All your answers are saved. Waiting for your friend to finish before revealing scores and spellings.";
  } else {
    els.status.textContent = "Scores stay hidden until both players finish.";
    // Polls update opponent progress without clearing an answer being typed.
    if (current?.position === state.prompt.position) return;
    stopAudio();
    current = state.prompt;
    els.progress.textContent = `Word ${current.position + 1} of ${state.total}`;
    els.definition.textContent = current.definition;
    els.length.textContent = `${current.length} ${current.length === 1 ? "letter" : "letters"}`;
    els.audio.src = current.audio_url;
    els.answer.value = "";
    void playWord();
  }
}

function updateControls(): void {
  els.answer.disabled = busy || current === null;
  els.submit.disabled = busy || current === null;
  els.skip.disabled = busy || current === null;
}

function schedulePoll(): void {
  window.clearTimeout(pollTimer);
  if (!stopped && code && match?.status !== "complete") {
    pollTimer = window.setTimeout(() => void poll(), 2000);
  }
}

async function poll(): Promise<void> {
  if (busy || polling) {
    schedulePoll();
    return;
  }
  polling = true;
  const startedAt = revision;
  try {
    const state = await api(`/api/multiplayer/${code}`);
    // A submission may have overtaken this response. Never restore an old word.
    if (startedAt === revision && !busy && !stopped) {
      const previousPosition = current?.position;
      els.error.hidden = true;
      render(state);
      updateControls();
      if (current && current.position !== previousPosition) els.answer.focus();
    }
  } catch (error) {
    if (startedAt === revision && !busy && !stopped) showError(error);
  } finally {
    polling = false;
    schedulePoll();
  }
}

async function run(action: () => Promise<Match>): Promise<void> {
  if (busy) return;
  revision += 1;
  const previousPosition = current?.position;
  busy = true;
  window.clearTimeout(pollTimer);
  updateControls();
  try {
    const state = await action();
    els.error.hidden = true;
    render(state);
  } catch (error) {
    showError(error);
  } finally {
    busy = false;
    updateControls();
    schedulePoll();
    if (current && current.position !== previousPosition) els.answer.focus();
  }
}

function submit(answer: string): void {
  if (!current || busy) return;
  const position = current.position;
  void run(() => api(`/api/multiplayer/${code}/answer`, { position, answer }));
}

els.form.addEventListener("submit", (event) => {
  event.preventDefault();
  const answer = els.answer.value.trim();
  if (answer) submit(answer);
});
els.skip.addEventListener("click", () => submit(""));
els.playWord.addEventListener("click", () => void playWord());
els.audio.addEventListener("ended", () => {
  if (current && els.audio.ended) els.audioStatus.textContent = "Listen again whenever you need.";
});
els.audio.addEventListener("error", () => {
  if (current && els.audio.error) els.audioStatus.textContent = "The pronunciation could not be played. Press Play word to try again.";
});
window.addEventListener("pagehide", () => {
  stopped = true;
  window.clearTimeout(pollTimer);
  stopAudio();
});
window.addEventListener("pageshow", () => {
  stopped = false;
  schedulePoll();
});

updateControls();
void run(() => api(`/api/multiplayer/${code}`));

export {};
