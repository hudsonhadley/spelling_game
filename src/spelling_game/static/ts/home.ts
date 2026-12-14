import { stats } from "./storage.js";

function byId<T extends HTMLElement>(id: string): T {
  const element = document.getElementById(id);
  if (!element) throw new Error(`Missing element #${id}`);
  return element as T;
}

const rounds = byId<HTMLElement>("rounds");
const total = byId<HTMLElement>("total");
const button = byId<HTMLButtonElement>("show-missed-words");
const panel = byId<HTMLElement>("missed-history-panel");
const status = byId<HTMLElement>("missed-history-status");
const login = byId<HTMLAnchorElement>("missed-history-login");
const practice = byId<HTMLAnchorElement>("missed-history-play");
const list = byId<HTMLOListElement>("missed-history-list");
const selection = byId<HTMLSelectElement>("practice-list");
const missedOption = byId<HTMLOptionElement>("missed-practice-option");
const missedHelp = byId<HTMLElement>("missed-practice-help");
let loading = false;

function updateMissedPractice(count: number, signedIn = true): void {
  missedOption.disabled = count === 0;
  missedOption.textContent = `Recent missed words (${count} ${count === 1 ? "word" : "words"})`;
  if (missedOption.disabled && selection.value === "missed") selection.value = "";
  missedHelp.textContent = !signedIn
    ? "Log in to build your personal missed-word list."
    : count === 0
      ? "Miss a word in a game to unlock your personal practice list."
      : "Practice up to 25 of your most recent missed words.";
}

async function loadMissedWords(): Promise<void> {
  if (loading) return;
  loading = true;
  button.disabled = true;
  status.textContent = "Loading your missed words...";
  login.hidden = true;
  practice.hidden = true;
  list.hidden = true;
  list.replaceChildren();
  try {
    const response = await fetch("/api/game/missed-words", {
      headers: { Accept: "application/json" },
      cache: "no-store",
    });
    if (response.status === 401) {
      updateMissedPractice(0, false);
      status.textContent = "Log in to see the words saved to your account.";
      login.hidden = false;
      return;
    }
    if (!response.ok) throw new Error("Your missed words could not be loaded. Close and reopen the list to try again.");
    const result = await response.json();
    if (!Array.isArray(result.words) || result.words.some((word: unknown) => typeof word !== "string")) {
      throw new Error("Your missed words could not be loaded. Please try again.");
    }
    const words: string[] = result.words.slice(0, 25);
    updateMissedPractice(words.length);
    list.replaceChildren(...words.map((word) => {
      const item = document.createElement("li");
      item.className = "list-group-item text-break";
      item.textContent = word;
      return item;
    }));
    status.textContent = words.length
      ? `${words.length} recent missed ${words.length === 1 ? "word" : "words"}.`
      : "No missed words saved yet. Play a round to start your list!";
    list.hidden = words.length === 0;
    practice.hidden = words.length === 0;
  } catch (error) {
    status.textContent = error instanceof Error ? error.message : "Your missed words could not be loaded. Please try again.";
  } finally {
    loading = false;
    button.disabled = false;
  }
}

function refresh(): void {
  const saved = stats();
  rounds.textContent = String(saved.rounds);
  total.textContent = String(saved.total);
  if (!panel.hidden) void loadMissedWords();
}

button.addEventListener("click", () => {
  if (loading) return;
  panel.hidden = !panel.hidden;
  button.setAttribute("aria-expanded", String(!panel.hidden));
  button.textContent = panel.hidden ? "View recent missed words" : "Hide missed words";
  if (!panel.hidden) void loadMissedWords();
});
window.addEventListener("pageshow", (event) => {
  refresh();
  if (event.persisted && panel.hidden) void loadMissedWords();
});
window.addEventListener("storage", refresh);
refresh();
