// Create, join and share a room. Both players leave the lobby when play begins.
import { api, ApiError, byId, playerName, trackHostPresence } from "./multiplayer-api.js";
import type { Match } from "./multiplayer-api.js";

const els = {
  page: byId<HTMLElement>("multiplayer-page"),
  error: byId<HTMLElement>("match-error"),
  setup: byId<HTMLElement>("match-setup"),
  create: byId<HTMLFormElement>("create-match"),
  selection: byId<HTMLSelectElement>("match-selection"),
  createButton: byId<HTMLButtonElement>("create-match-button"),
  createStatus: byId<HTMLElement>("create-match-status"),
  join: byId<HTMLFormElement>("join-match"),
  code: byId<HTMLInputElement>("join-code"),
  joinButton: byId<HTMLButtonElement>("join-match-button"),
  room: byId<HTMLElement>("match-room"),
  roomCode: byId<HTMLElement>("room-code"),
  set: byId<HTMLElement>("match-set"),
  invite: byId<HTMLInputElement>("invite-link"),
  copy: byId<HTMLButtonElement>("copy-invite"),
  copyStatus: byId<HTMLElement>("copy-status"),
  players: byId<HTMLElement>("match-players"),
  status: byId<HTMLElement>("match-status"),
  leave: byId<HTMLButtonElement>("leave-match"),
};

let code = "";
let busy = false;
let stopped = false;
let pollTimer: number | undefined;
let match: Match | null = null;
const presence = trackHostPresence(() => match);

function showError(error: unknown): void {
  if (error instanceof ApiError && [401, 410].includes(error.status)) stopped = true;
  els.error.textContent = error instanceof Error ? error.message : "Something went wrong. Please try again.";
  els.error.hidden = false;
}

function render(state: Match): void {
  match = state;
  code = state.code;
  if (state.status === "host_left") {
    stopped = true;
    presence.navigate(state.is_host ? "/multiplayer" : "/multiplayer?notice=host-left");
    return;
  }
  if (state.status !== "waiting") {
    stopped = true;
    presence.navigate(state.game_url);
    return;
  }
  const enteringRoom = els.room.hidden;
  els.setup.hidden = true;
  els.room.hidden = false;
  els.roomCode.textContent = code;
  els.set.textContent = `${state.selection_name} · ${state.total} words`;
  els.invite.value = state.invite_url;
  els.players.replaceChildren(...state.players.map((player) => {
    const item = document.createElement("li");
    item.className = "list-group-item px-0";
    item.textContent = playerName(player);
    return item;
  }));
  els.status.textContent = "Waiting for your friend. Share the link or game code above. The game opens on its own page when they join.";
  if (enteringRoom) els.roomCode.focus();
}

function updateControls(): void {
  els.createButton.disabled = busy;
  els.joinButton.disabled = busy;
  els.selection.disabled = busy;
  els.code.readOnly = busy;
  els.leave.disabled = busy;
}

function schedulePoll(): void {
  window.clearTimeout(pollTimer);
  if (!stopped && code) {
    pollTimer = window.setTimeout(() => void run(() => api(`/api/multiplayer/${code}`)), 2000);
  }
}

async function run(action: () => Promise<Match>, updatePath = false): Promise<void> {
  if (busy) return;
  busy = true;
  els.error.hidden = true;
  window.clearTimeout(pollTimer);
  updateControls();
  try {
    const state = await action();
    els.error.hidden = true;
    render(state);
    if (updatePath && !stopped) window.history.replaceState(null, "", `/multiplayer/${state.code}`);
  } catch (error) {
    showError(error);
  } finally {
    busy = false;
    updateControls();
    schedulePoll();
  }
}

function join(raw: string): void {
  const normalized = raw.trim().toUpperCase();
  if (!/^[A-Z]{4}$/.test(normalized)) {
    showError(new Error("Enter a four-letter game code."));
    return;
  }
  void run(() => api(`/api/multiplayer/${normalized}/join`, {}), true);
}

els.create.addEventListener("submit", (event) => {
  event.preventDefault();
  if (busy) return;
  const selection = els.selection.value;
  const payload = selection.startsWith("list:") ? { list_id: Number(selection.slice(5)) } : { difficulty: selection };
  els.createButton.textContent = "Preparing words...";
  els.createStatus.textContent = "Getting definitions and pronunciation audio. Your invite code will appear when the game is ready.";
  void run(() => api("/api/multiplayer", payload), true).finally(() => {
    els.createButton.textContent = "Create game";
    els.createStatus.textContent = "";
  });
});
els.join.addEventListener("submit", (event) => { event.preventDefault(); join(els.code.value); });
els.leave.addEventListener("click", () => {
  if (busy) return;
  if (match?.is_host) void run(() => api(`/api/multiplayer/${code}/leave`, { immediate: true }));
  else presence.navigate("/multiplayer");
});
els.copy.addEventListener("click", async () => {
  try {
    await navigator.clipboard.writeText(els.invite.value);
    els.copyStatus.textContent = "Invite link copied!";
  } catch {
    els.invite.focus();
    els.invite.select();
    els.copyStatus.textContent = "Select and copy the link above, or share the four-letter code.";
  }
});
window.addEventListener("pagehide", () => {
  stopped = true;
  window.clearTimeout(pollTimer);
});
window.addEventListener("pageshow", () => {
  stopped = false;
  schedulePoll();
});

updateControls();
if (els.page.dataset.roomCode) join(els.page.dataset.roomCode);
