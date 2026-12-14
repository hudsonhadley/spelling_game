interface LibraryWord {
  id: number;
  word: string;
  difficulty: "easy" | "medium" | "hard" | null;
  list_ids: number[];
  has_recording: boolean;
  audio_url: string;
}

interface WordList {
  id: number;
  name: string;
}

interface SaveResponse {
  error?: string;
  errors?: Record<string, string[]>;
  recording_required?: boolean;
  definition_required?: boolean;
}

function byId<T extends HTMLElement>(id: string): T {
  const element = document.getElementById(id);

  if (!element) {
    throw new Error(`Missing element #${id}`);
  }

  return element as T;
}

const page = byId<HTMLElement>("words-page");
const form = byId<HTMLFormElement>("word-form");
const wordInput = byId<HTMLInputElement>("word");
const soundInput = byId<HTMLInputElement>("sound");
const recordingField = byId<HTMLDivElement>("recording-field");
const definitionField = byId<HTMLDivElement>("definition-field");
const definitionInput = byId<HTMLTextAreaElement>("definition");
const saveButton = byId<HTMLButtonElement>("save-word");
const filter = byId<HTMLSelectElement>("filter");
const wordList = byId<HTMLTableSectionElement>("word-list");
const status = byId<HTMLParagraphElement>("status");

const csrfToken = document.querySelector<HTMLMetaElement>(
  'meta[name="csrf-token"]',
)?.content;

if (!csrfToken) {
  throw new Error("Missing CSRF token.");
}

const builtInWords: LibraryWord[] = JSON.parse(
  page.dataset.words ?? "[]",
);

const namedLists: WordList[] = JSON.parse(
  page.dataset.wordLists ?? "[]",
);

function errorMessage(error: unknown): string {
  return error instanceof Error
    ? error.message
    : "Something went wrong.";
}

let activeAudio: HTMLAudioElement | null = null;

function playAudio(url: string): Promise<void> {
  if (activeAudio) {
    return Promise.reject(
      new Error("Wait for the current recording to finish."),
    );
  }

  return new Promise((resolve, reject) => {
    const audio = new Audio(url);
    activeAudio = audio;

    function cleanup(): void {
      audio.onended = null;
      audio.onerror = null;
      activeAudio = null;
    }

    audio.onended = () => {
      cleanup();
      resolve();
    };

    audio.onerror = () => {
      cleanup();
      reject(new Error("The pronunciation could not be loaded."));
    };

    audio.play().catch(() => {
      cleanup();
      reject(new Error("The pronunciation could not be played."));
    });
  });
}

function render(): void {
  wordList.replaceChildren();

  const words = builtInWords.filter(
    item => filter.value === "all" || (filter.value.startsWith("list:")
      ? item.list_ids.includes(Number(filter.value.slice(5)))
      : item.difficulty === filter.value),
  );

  for (const item of words) {
    const row = document.createElement("tr");
    const locations = namedLists
      .filter(list => item.list_ids.includes(list.id))
      .map(list => list.name);

    if (item.difficulty) {
      locations.unshift(
        item.difficulty.charAt(0).toUpperCase() + item.difficulty.slice(1),
      );
    }

    for (const text of [item.word, locations.join(", ") || "No list"]) {
      const cell = document.createElement("td");
      cell.textContent = text;
      row.append(cell);
    }

    const cell = document.createElement("td");
    const button = document.createElement("button");

    button.type = "button";
    button.className = "btn btn-outline-success btn-sm";
    button.textContent = item.has_recording ? "Play recording" : "Play pronunciation";
    button.setAttribute(
      "aria-label",
      `Play pronunciation of ${item.word}`,
    );

    button.addEventListener("click", async () => {
      button.disabled = true;
      status.textContent = `Playing ${item.word}...`;

      try {
        await playAudio(item.audio_url);
        status.textContent = "Playback finished.";
      } catch (error) {
        status.textContent = errorMessage(error);
      } finally {
        button.disabled = false;
      }
    });

    cell.append(button);
    row.append(cell);
    wordList.append(row);
  }
}

wordInput.addEventListener("input", () => {
  recordingField.hidden = true;
  soundInput.required = false;
  soundInput.value = "";

  definitionField.hidden = true;
  definitionInput.required = false;
  definitionInput.value = "";
});

form.addEventListener("submit", async event => {
  event.preventDefault();

  if (saveButton.disabled) return;

  saveButton.disabled = true;
  status.textContent = "Checking pronunciation and saving word...";

  try {
    const payload = new FormData(form);

    // Omit the file field when no recording was selected.
    if (!soundInput.files?.length) {
      payload.delete("sound");
    }

    const response = await fetch(form.action, {
      method: "POST",
      headers: {
        Accept: "application/json",
        "X-CSRFToken": csrfToken,
      },
      body: payload,
    });

    if (response.status === 401) {
      const next = window.location.pathname + window.location.search;
      window.location.href = `/login?next=${encodeURIComponent(next)}`;
      return;
    }

    let result: SaveResponse;

    try {
      result = await response.json();
    } catch {
      throw new Error(
        `Request failed (${response.status}). Refresh and try again.`,
      );
    }

    if (response.status === 422 && (result.recording_required || result.definition_required)) {
      if (result.definition_required) {
        definitionField.hidden = false;
        definitionInput.required = true;
        definitionInput.focus();
      }

      if (result.recording_required) {
        recordingField.hidden = false;
        soundInput.required = true;
        soundInput.value = "";
      }

      const missing: string[] = [];

      if (result.definition_required) missing.push("a definition");
      if (result.recording_required) missing.push("a pronounciation recording");

      status.textContent = `Please provide ${missing.join(" and ")}.`;

      if (result.definition_required) {
        definitionInput.focus();
      } else {
        soundInput.focus();
      }

      return;
    }

    if (!response.ok) {
      const messages = Object.values(result.errors ?? {})
        .flat()
        .join(" ");

      throw new Error(
        messages || result.error || "Could not save the word.",
      );
    }

    window.location.reload();
  } catch (error) {
    status.textContent = errorMessage(error);
  } finally {
    saveButton.disabled = false;
  }
});

filter.addEventListener("change", render);
window.addEventListener("pageshow", render);
window.addEventListener("storage", render);

render();

export {};
