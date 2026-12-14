export interface Prompt {
  position: number;
  definition: string;
  audio_url: string;
}

export interface Player {
  name: string;
  is_you: boolean;
  answered: number;
  score?: number;
  answers?: { word: string; answer: string; correct: boolean }[];
}

export interface Match {
  code: string;
  invite_url: string;
  game_url: string;
  selection_name: string;
  status: "waiting" | "playing" | "complete";
  total: number;
  answered: number;
  players: Player[];
  is_host: boolean;
  rematch?: {
    host_ready: boolean;
    guest_ready: boolean;
    selection_name: string | null;
    game_url: string | null;
  };
  prompt?: Prompt;
}

export class ApiError extends Error {
  constructor(message: string, readonly status: number) {
    super(message);
  }
}

export function byId<T extends HTMLElement>(id: string): T {
  const element = document.getElementById(id);
  if (!element) throw new Error(`Missing element #${id}`);
  return element as T;
}

export function playerName(player: Player): string {
  return `${player.name}${player.is_you ? " (you)" : ""}`;
}

export async function api(path: string, body?: unknown): Promise<Match> {
  const csrfToken = document.querySelector<HTMLMetaElement>('meta[name="csrf-token"]')?.content ?? "";
  const controller = new AbortController();
  const timeout = window.setTimeout(() => controller.abort(), 45_000);
  try {
    const response = await fetch(path, {
      method: body === undefined ? "GET" : "POST",
      headers: { Accept: "application/json", "Content-Type": "application/json", "X-CSRFToken": csrfToken },
      cache: "no-store",
      signal: controller.signal,
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    if (response.status === 401) {
      const back = window.location.pathname + window.location.search;
      window.location.href = `/login?next=${encodeURIComponent(back)}`;
      throw new ApiError("Please log in to continue.", 401);
    }
    let result;
    try {
      result = await response.json();
    } catch {
      throw new ApiError(`Request failed (${response.status}). Please try again.`, response.status);
    }
    if (!response.ok) throw new ApiError(result.error ?? `Request failed (${response.status}).`, response.status);
    return result as Match;
  } catch (error) {
    if (controller.signal.aborted) {
      throw new ApiError("The game server took too long to respond. Check that Flask is running and try again.", 408);
    }
    throw error;
  } finally {
    window.clearTimeout(timeout);
  }
}
