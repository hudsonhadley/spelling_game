// The game page contains prompts and results; invites stay on the lobby page.
import { api, ApiError, byId, playerName, trackHostPresence } from "./multiplayer-api.js";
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
  rematchHost: byId<HTMLFormElement>("rematch-host"),
  rematchSelection: byId<HTMLSelectElement>("rematch-selection"),
  rematchStart: byId<HTMLButtonElement>("rematch-start"),
  rematchGuest: byId<HTMLButtonElement>("rematch-guest"),
  rematchStatus: byId<HTMLElement>("rematch-status"),
  leave: byId<HTMLButtonElement>("leave-match"),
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
let rematchError: string | null = null;
const presence = trackHostPresence(() => match);

function showError(error: unknown): void {
  if (error instanceof ApiError && [401, 410].includes(error.status)) stopped = true;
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
  const firstResults = match?.status !== "complete";
  match = state;
  if (state.status === "host_left") {
    stopped = true;
    stopAudio();
    current = null;
    els.play.hidden = true;
    els.results.hidden = true;
    presence.navigate(state.is_host ? "/multiplayer" : "/multiplayer?notice=host-left");
    return;
  }
  if (state.status === "waiting") {
    stopped = true;
    presence.navigate(`/multiplayer/${state.code}`);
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
    if (firstResults) renderResults(state);
    renderRematch(state);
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
    els.audio.src = current.audio_url;
    els.answer.value = "";
    void playWord();
  }
}

function renderRematch(state: Match): void {
  els.rematchHost.hidden = !state.is_host;
  els.rematchGuest.hidden = state.is_host;
  const next = state.rematch;
  if (next?.game_url) {
    stopped = true;
    presence.navigate(next.game_url);
    return;
  }
  if (state.is_host ? next?.host_ready : next?.guest_ready) rematchError = null;
  if (rematchError) {
    els.rematchStatus.textContent = rematchError;
    return;
  }
  els.rematchStatus.textContent = next?.host_ready
    ? `${next.selection_name} is ready. ${state.is_host ? 'Waiting for your friend to click Play again.' : 'Click Play again to start the next round.'}`
    : next?.guest_ready
      ? state.is_host ? "Your friend is ready! Choose the next word list and start the round." : "Waiting for the host to choose the next words."
      : state.is_host ? "Choose the next words. Your friend only needs to click Play again." : "Click Play again when you're ready. The host chooses the next words.";
}

function updateControls(): void {
  els.answer.disabled = busy || current === null;
  els.submit.disabled = busy || current === null;
  els.skip.disabled = busy || current === null;
  els.rematchSelection.disabled = busy || !!match?.rematch?.host_ready;
  els.rematchStart.disabled = busy || !!match?.rematch?.host_ready;
  els.rematchGuest.disabled = busy || !!match?.rematch?.guest_ready;
  els.leave.disabled = busy;
  els.rematchStart.textContent = busy && match?.status === "complete" ? "Preparing words..." : "Start next round";
  els.rematchGuest.textContent = match?.rematch?.guest_ready ? "Ready for the next round" : "Play again";
}

function schedulePoll(): void {
  window.clearTimeout(pollTimer);
  if (!stopped && code) {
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
  rematchError = null;
  els.error.hidden = true;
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
    if (match?.status === "complete") {
      rematchError = error instanceof Error ? error.message : "The next round could not be started. Please try again.";
      els.rematchStatus.textContent = rematchError;
    }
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
els.leave.addEventListener("click", () => {
  if (busy) return;
  if (match?.is_host) void run(() => api(`/api/multiplayer/${code}/leave`, { immediate: true }));
  else presence.navigate("/multiplayer");
});
els.rematchHost.addEventListener("submit", (event) => {
  event.preventDefault();
  if (busy || match?.status !== "complete" || !match.is_host || match.rematch?.host_ready) return;
  const selection = els.rematchSelection.value;
  const payload = selection.startsWith("list:") ? { list_id: Number(selection.slice(5)) } : { difficulty: selection };
  void run(() => api(`/api/multiplayer/${code}/rematch`, payload));
});
els.rematchGuest.addEventListener("click", () => {
  if (busy || match?.status !== "complete" || match.is_host || match.rematch?.guest_ready) return;
  void run(() => api(`/api/multiplayer/${code}/play-again`, {}));
});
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
