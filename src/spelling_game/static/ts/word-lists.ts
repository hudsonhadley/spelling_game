// Save the whole list in one request; keep the input when a lookup fails.
function byId<T extends HTMLElement>(id: string): T {
  const element = document.getElementById(id);
  if (!element) throw new Error(`Missing element #${id}`);
  return element as T;
}

interface ListResponse {
  error?: string;
  word_errors?: { word: string; error: string }[];
}

const form = byId<HTMLFormElement>("list-form");
const name = byId<HTMLInputElement>("list-name");
const words = byId<HTMLTextAreaElement>("list-words");
const button = byId<HTMLButtonElement>("save-list");
const status = byId<HTMLElement>("list-status");
const errors = byId<HTMLUListElement>("list-errors");
const deleteButtons = [...document.querySelectorAll<HTMLButtonElement>("[data-delete-list]")];
const csrfToken = document.querySelector<HTMLMetaElement>('meta[name="csrf-token"]')?.content ?? "";

function setBusy(busy: boolean): void {
  button.disabled = busy;
  name.readOnly = busy;
  words.readOnly = busy;
  for (const deleteButton of deleteButtons) deleteButton.disabled = busy;
}

form.addEventListener("submit", async (event) => {
  event.preventDefault();
  if (button.disabled) return;
  setBusy(true);
  status.textContent = "Finding definitions and pronunciations for your words. This may take a moment...";
  errors.replaceChildren();
  errors.hidden = true;
  try {
    const response = await fetch(form.action, {
      method: form.dataset.method ?? "POST",
      headers: { "Content-Type": "application/json", Accept: "application/json", "X-CSRFToken": csrfToken },
      body: JSON.stringify({ name: name.value, words: words.value }),
    });
    if (response.status === 401) {
      const back = window.location.pathname + window.location.search;
      window.location.href = `/login?next=${encodeURIComponent(back)}`;
      return;
    }
    let result: ListResponse;
    try {
      result = await response.json();
    } catch {
      throw new Error(`Request failed (${response.status}). Your list has been kept here so you can try again.`);
    }
    if (!response.ok) {
      for (const problem of result.word_errors ?? []) {
        const item = document.createElement("li");
        item.textContent = `${problem.word}: ${problem.error}`;
        errors.append(item);
      }
      errors.hidden = errors.childElementCount === 0;
      throw new Error(result.error ?? "The list could not be saved. Please try again.");
    }
    status.textContent = "Word list saved!";
    window.location.reload();
  } catch (error) {
    status.textContent = error instanceof Error ? error.message : "The list could not be saved.";
  } finally {
    setBusy(false);
  }
});

for (const deleteButton of deleteButtons) {
  deleteButton.addEventListener("click", async () => {
    if (button.disabled) return;
    const url = deleteButton.dataset.deleteList;
    if (!url || !window.confirm(`Delete "${deleteButton.dataset.listName}"? The list will be removed for everyone who can access it. Its words stay saved. This cannot be undone.`)) return;
    setBusy(true);
    status.textContent = "Deleting word list...";
    errors.replaceChildren();
    errors.hidden = true;
    try {
      const response = await fetch(url, {
        method: "DELETE",
        headers: { Accept: "application/json", "X-CSRFToken": csrfToken },
        cache: "no-store",
      });
      if (response.status === 401) {
        const back = window.location.pathname + window.location.search;
        window.location.href = `/login?next=${encodeURIComponent(back)}`;
        return;
      }
      let result: ListResponse;
      try {
        result = await response.json();
      } catch {
        throw new Error(`Request failed (${response.status}). The list could not be deleted. Please try again.`);
      }
      if (!response.ok) throw new Error(result.error ?? "The list could not be deleted. Please try again.");
      status.textContent = "Word list deleted.";
      window.location.href = window.location.pathname === "/words" ? "/words" : "/word-lists";
    } catch (error) {
      status.textContent = error instanceof Error ? error.message : "The list could not be deleted. Please try again.";
    } finally {
      setBusy(false);
    }
  });
}

export {};
