import * as library from "./word-library.js";

interface LibraryWord {
  word: string;
  difficulty: "easy" | "medium" | "hard";
  audio?: string;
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
const manager = byId<HTMLDivElement>("manager");
const accessNotice = byId<HTMLDivElement>("access-notice");

const csrfToken = document.querySelector<HTMLMetaElement>(
  'meta[name="csrf-token"]',
)?.content;

if (!csrfToken) {
  throw new Error("Missing CSRF token.");
}

const builtInWords: LibraryWord[] = JSON.parse(
  page.dataset.words ?? "[]",
);

function errorMessage(error: unknown): string {
  return error instanceof Error
    ? error.message
    : "Something went wrong.";
}

function render(): void {
  const admin = library.isAdmin();

  manager.hidden = !admin;
  accessNotice.hidden = admin;
  wordList.replaceChildren();

  if (!admin) return;

  const words = library.words(builtInWords).filter(
    item => filter.value === "all" || item.difficulty === filter.value,
  );

  for (const item of words) {
    const row = document.createElement("tr");

    for (const text of [item.word, item.difficulty]) {
      const cell = document.createElement("td");
      cell.textContent = text;
      row.append(cell);
    }

    const cell = document.createElement("td");
    const button = document.createElement("button");

    button.type = "button";
    button.className = "btn btn-outline-success btn-sm";
    button.textContent = item.audio
      ? "Play recording"
      : "Play pronunciation";
    button.setAttribute(
      "aria-label",
      `Play pronunciation of ${item.word}`,
    );

    button.addEventListener("click", async () => {
      button.disabled = true;
      status.textContent = `Playing ${item.word}...`;

      try {
        await library.play(item);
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