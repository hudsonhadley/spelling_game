import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

class Element extends EventTarget {
  value = "";
  disabled = false;
  hidden = false;
  readOnly = false;
  textContent = "";
  children = [];
  dataset = {};
  get childElementCount() { return this.children.length; }
  replaceChildren(...children) { this.children = children; }
  append(...children) { this.children.push(...children); }
  setAttribute(name, value) { this[name] = value; }
}

const settle = () => new Promise((resolve) => setImmediate(resolve));
let scenario = 0;

async function startForm(t, response = Response.json({ id: 7, name: "Week one", word_count: 2 }, { status: 201 }), libraryWords = null, wordLists = [], page = "admin", confirmed = true) {
  const template = page === "admin" ? "words.html" : "word-lists.html";
  const html = await readFile(new URL(`../src/spelling_game/templates/${template}`, import.meta.url), "utf8");
  const elements = new Map();
  for (const match of html.matchAll(/<[a-z][a-z0-9-]*\b([^>]*\bid="([^"]+)"[^>]*)>/g)) {
    const element = new Element();
    element.hidden = /\bhidden\b/.test(match[1]);
    elements.set(match[2], element);
  }
  elements.get("list-form").action = page === "edit" ? "/api/word-lists/7" : "/api/word-lists";
  if (page !== "admin") elements.get("list-form").dataset.method = page === "edit" ? "PUT" : "POST";
  elements.get("list-name").value = "Week one";
  elements.get("list-words").value = "butterfly\nforest";
  const calls = [];
  const confirmations = [];
  const deleteButtons = [7, 8].map((id) => {
    const element = new Element();
    element.dataset.deleteList = `/api/word-lists/${id}`;
    element.dataset.listName = id === 7 ? "Week one" : "Week two";
    return element;
  });
  let reloads = 0;
  const location = { pathname: page === "admin" ? "/words" : page === "edit" ? "/word-lists/7/edit" : "/word-lists", search: "", href: "", reload() { reloads += 1; } };
  const globals = {
    document: {
      getElementById: (id) => elements.get(id),
      querySelector: () => ({ content: "form-csrf-token" }),
      querySelectorAll: () => deleteButtons,
      createElement: () => new Element(),
    },
    window: { location, addEventListener() {}, confirm(message) { confirmations.push(message); return confirmed; } },
    fetch: async (url, init) => {
      calls.push({ url, init });
      return typeof response === "function" ? await response(url, init, calls.length) : await response;
    },
  };
  for (const [name, value] of Object.entries(globals)) {
    const original = Object.getOwnPropertyDescriptor(globalThis, name);
    Object.defineProperty(globalThis, name, { value, writable: true, configurable: true });
    t.after(() => {
      if (original) Object.defineProperty(globalThis, name, original);
      else delete globalThis[name];
    });
  }
  const url = new URL("../src/spelling_game/static/dist/word-lists.js", import.meta.url);
  url.searchParams.set("scenario", String(scenario++));
  await import(url.href);
  if (libraryWords) {
    elements.get("words-page").dataset.words = JSON.stringify(libraryWords);
    elements.get("words-page").dataset.wordLists = JSON.stringify(wordLists);
    elements.get("filter").value = "all";
    const libraryUrl = new URL("../src/spelling_game/static/dist/words.js", import.meta.url);
    libraryUrl.searchParams.set("scenario", String(scenario++));
    await import(libraryUrl.href);
  }
  return {
    elements, calls, location, confirmations, deleteButtons,
    get reloads() { return reloads; },
    async submit() {
      elements.get("list-form").dispatchEvent(new Event("submit", { cancelable: true }));
      await settle();
    },
    async delete(index = 0) {
      deleteButtons[index].dispatchEvent(new Event("click"));
      await settle();
    },
    async deleteWord(index = 0) {
      const row = elements.get("word-list").children[index];
      row.children[3].children[0].dispatchEvent(new Event("click"));
      await settle();
    },
  };
}

test("bulk creation submits all words once and prevents duplicate submissions", async (t) => {
  let finish;
  const response = new Promise((resolve) => { finish = resolve; });
  const form = await startForm(t, response);
  await form.submit();
  await form.submit();
  assert.equal(form.calls.length, 1);
  assert.equal(form.elements.get("save-list").disabled, true);
  assert.equal(form.elements.get("list-words").readOnly, true);
  const { url, init } = form.calls[0];
  assert.equal(url, "/api/word-lists");
  assert.equal(init.headers["X-CSRFToken"], "form-csrf-token");
  assert.deepEqual(JSON.parse(init.body), { name: "Week one", words: "butterfly\nforest" });
  finish(Response.json({ id: 7, word_count: 2 }, { status: 201 }));
  await settle();
  assert.equal(form.reloads, 1);
  assert.equal(form.elements.get("save-list").disabled, false);
});

test("word lookup errors preserve the list and display each problem as text", async (t) => {
  const form = await startForm(t, Response.json({
    error: "Nothing was saved. Fix these words and try again.",
    word_errors: [{ word: "butterfly", error: "No pronunciation" }],
  }, { status: 422 }));
  await form.submit();
  assert.equal(form.reloads, 0);
  assert.equal(form.elements.get("list-name").value, "Week one");
  assert.equal(form.elements.get("list-words").value, "butterfly\nforest");
  assert.equal(form.elements.get("list-words").readOnly, false);
  assert.equal(form.elements.get("list-errors").hidden, false);
  assert.equal(form.elements.get("list-errors").children[0].textContent, "butterfly: No pronunciation");
  assert.match(form.elements.get("list-status").textContent, /Nothing was saved/);
});

test("a non-JSON server failure keeps the form editable for retry", async (t) => {
  const form = await startForm(t, new Response("Server unavailable", { status: 502 }));
  await form.submit();
  assert.match(form.elements.get("list-status").textContent, /502/);
  assert.equal(form.elements.get("save-list").disabled, false);
  assert.equal(form.elements.get("list-words").value, "butterfly\nforest");
  assert.equal(form.reloads, 0);
});

test("an expired login returns to the admin page after signing in", async (t) => {
  const form = await startForm(t, Response.json({ error: "Log in" }, { status: 401 }));
  await form.submit();
  assert.equal(form.location.href, "/login?next=%2Fwords");
});

test("the personal editor saves the complete edited list with PUT and a CSRF token", async (t) => {
  const form = await startForm(t, Response.json({ id: 7, name: "Week two", word_count: 2 }), null, [], "edit");
  form.elements.get("list-name").value = "Week two";
  form.elements.get("list-words").value = "forest\ncandle";
  await form.submit();
  assert.equal(form.calls.length, 1);
  assert.equal(form.calls[0].url, "/api/word-lists/7");
  assert.equal(form.calls[0].init.method, "PUT");
  assert.equal(form.calls[0].init.headers["X-CSRFToken"], "form-csrf-token");
  assert.deepEqual(JSON.parse(form.calls[0].init.body), { name: "Week two", words: "forest\ncandle" });
  assert.equal(form.reloads, 1);
});

test("the personal create page posts a new list", async (t) => {
  const form = await startForm(t, undefined, null, [], "personal");
  await form.submit();
  assert.equal(form.calls[0].url, "/api/word-lists");
  assert.equal(form.calls[0].init.method, "POST");
  assert.equal(form.reloads, 1);
});

test("a rejected edit preserves input and an expired login returns to the edit page", async (t) => {
  const form = await startForm(t, Response.json({ error: "You can only edit word lists you created." }, { status: 403 }), null, [], "edit");
  await form.submit();
  assert.equal(form.reloads, 0);
  assert.equal(form.elements.get("list-name").value, "Week one");
  assert.equal(form.elements.get("list-words").value, "butterfly\nforest");
  assert.equal(form.elements.get("list-words").readOnly, false);
  assert.match(form.elements.get("list-status").textContent, /only edit word lists you created/);
});

test("an expired login returns to the personal edit page", async (t) => {
  const form = await startForm(t, Response.json({ error: "Log in" }, { status: 401 }), null, [], "edit");
  await form.submit();
  assert.equal(form.location.href, "/login?next=%2Fword-lists%2F7%2Fedit");
});

test("deleting a custom list confirms its name and sends one authenticated DELETE", async (t) => {
  const form = await startForm(t, Response.json({ deleted: true }), null, [], "edit");
  await form.delete();
  assert.match(form.confirmations[0], /Delete "Week one"/);
  assert.equal(form.calls.length, 1);
  assert.equal(form.calls[0].url, "/api/word-lists/7");
  assert.equal(form.calls[0].init.method, "DELETE");
  assert.equal(form.calls[0].init.headers["X-CSRFToken"], "form-csrf-token");
  assert.equal(form.calls[0].init.cache, "no-store");
  assert.equal(form.location.href, "/word-lists", "deleting the open list must not reload its missing edit page");
});

test("canceling deletion leaves the list and the form untouched", async (t) => {
  const form = await startForm(t, undefined, null, [], "personal", false);
  await form.delete();
  assert.equal(form.calls.length, 0);
  assert.equal(form.location.href, "");
  assert.equal(form.elements.get("list-name").value, "Week one");
  assert.equal(form.elements.get("list-words").value, "butterfly\nforest");
  assert.equal(form.elements.get("save-list").disabled, false);
});

test("an in-flight deletion blocks duplicate deletes and saving", async (t) => {
  let finish;
  const response = new Promise((resolve) => { finish = resolve; });
  const form = await startForm(t, response, null, [], "personal");
  await form.delete();
  await form.delete();
  await form.delete(1);
  await form.submit();
  assert.equal(form.calls.length, 1);
  assert.equal(form.elements.get("save-list").disabled, true);
  assert.equal(form.deleteButtons.every((button) => button.disabled), true);
  assert.equal(form.elements.get("list-words").readOnly, true);
  finish(Response.json({ deleted: true }));
  await settle();
  assert.equal(form.location.href, "/word-lists");
});

test("saving blocks deletion until the save request finishes", async (t) => {
  let finish;
  const form = await startForm(t, new Promise((resolve) => { finish = resolve; }), null, [], "edit");
  await form.submit();
  await form.delete();
  assert.equal(form.calls.length, 1);
  assert.equal(form.calls[0].init.method, "PUT");
  assert.equal(form.confirmations.length, 0);
  finish(Response.json({ id: 7 }));
  await settle();
  assert.equal(form.deleteButtons.every((button) => !button.disabled), true);
});

test("a failed deletion preserves the editor and can be retried", async (t) => {
  const form = await startForm(t, (_url, _init, count) => count === 1
    ? Response.json({ error: "The list could not be deleted." }, { status: 500 })
    : Response.json({ deleted: true }), null, [], "edit");
  await form.delete();
  assert.equal(form.location.href, "");
  assert.match(form.elements.get("list-status").textContent, /could not be deleted/);
  assert.equal(form.elements.get("list-words").value, "butterfly\nforest");
  assert.equal(form.elements.get("list-words").readOnly, false);
  assert.equal(form.deleteButtons.every((button) => !button.disabled), true);
  await form.delete();
  assert.equal(form.calls.length, 2);
  assert.equal(form.location.href, "/word-lists");
});

test("a deletion with an expired session returns to the editor after login", async (t) => {
  const form = await startForm(t, Response.json({ error: "Log in" }, { status: 401 }), null, [], "edit");
  await form.delete();
  assert.equal(form.location.href, "/login?next=%2Fword-lists%2F7%2Fedit");
});

test("a non-JSON delete failure restores the controls without navigating", async (t) => {
  const form = await startForm(t, new Response("Unavailable", { status: 502 }), null, [], "personal");
  await form.delete();
  assert.equal(form.location.href, "");
  assert.match(form.elements.get("list-status").textContent, /502/);
  assert.equal(form.deleteButtons.every((button) => !button.disabled), true);
});

test("an admin deleting a shared list returns to the word library", async (t) => {
  const form = await startForm(t, Response.json({ deleted: true }));
  await form.delete();
  assert.match(form.confirmations[0], /words stay saved/);
  assert.equal(form.calls[0].init.method, "DELETE");
  assert.equal(form.location.href, "/words");
});

const deletableWords = [
  { id: 1, word: "friend", difficulty: "easy", list_ids: [7], has_recording: true, audio_url: "/audio/1", can_delete: true },
  { id: 2, word: "calendar", difficulty: "medium", list_ids: [7], has_recording: true, audio_url: "/audio/2", can_delete: true },
];

test("an admin confirms global word deletion and sends an authenticated DELETE", async (t) => {
  const form = await startForm(t, Response.json({ deleted: true }), deletableWords);
  await form.deleteWord();
  assert.match(form.confirmations[0], /Delete "friend"/);
  assert.match(form.confirmations[0], /every word list/);
  assert.equal(form.calls.length, 1);
  assert.equal(form.calls[0].url, "/api/words/1");
  assert.equal(form.calls[0].init.method, "DELETE");
  assert.equal(form.calls[0].init.headers["X-CSRFToken"], "form-csrf-token");
  assert.equal(form.reloads, 1);
});

test("canceling word deletion keeps the library and sends no request", async (t) => {
  const form = await startForm(t, undefined, deletableWords, [], "admin", false);
  await form.deleteWord();
  assert.equal(form.calls.length, 0);
  assert.equal(form.elements.get("word-list").children.length, 2);
  assert.equal(form.reloads, 0);
});

test("an in-flight word deletion blocks duplicate deletes and restores controls on failure", async (t) => {
  let finish;
  const form = await startForm(t, new Promise((resolve) => { finish = resolve; }), deletableWords);
  await form.deleteWord();
  await form.deleteWord();
  await form.deleteWord(1);
  assert.equal(form.calls.length, 1);
  assert.equal(form.confirmations.length, 1);
  assert.equal(form.elements.get("save-word").disabled, true);
  assert.equal(form.elements.get("filter").disabled, true);
  assert.equal(form.elements.get("word-list").children.every(row => row.children[3].children[0].disabled), true);
  finish(Response.json({ error: "Admin access required." }, { status: 403 }));
  await settle();
  assert.equal(form.reloads, 0);
  assert.match(form.elements.get("status").textContent, /Admin access required/);
  assert.equal(form.elements.get("save-word").disabled, false);
  assert.equal(form.elements.get("filter").disabled, false);
  assert.equal(form.elements.get("word-list").children.every(row => !row.children[3].children[0].disabled), true);
});

test("failed word deletion leaves the row available for retry", async (t) => {
  const form = await startForm(t, (_url, _init, count) => count === 1
    ? new Response("Unavailable", { status: 502 })
    : Response.json({ deleted: true }), deletableWords);
  await form.deleteWord();
  assert.match(form.elements.get("status").textContent, /502/);
  assert.equal(form.reloads, 0);
  await form.deleteWord();
  assert.equal(form.calls.length, 2);
  assert.equal(form.reloads, 1);
});

test("word deletion redirects an expired session back to the admin library after login", async (t) => {
  const form = await startForm(t, Response.json({ error: "Log in" }, { status: 401 }), deletableWords);
  await form.deleteWord();
  assert.equal(form.location.href, "/login?next=%2Fwords");
  assert.equal(form.reloads, 0);
});

test("words available only through private practice history have no global delete control", async (t) => {
  const form = await startForm(t, undefined, [{ ...deletableWords[0], can_delete: false }]);
  assert.equal(form.elements.get("word-list").children[0].children[3].children.length, 0);
});

test("the admin library shows every membership once per word and preserves list filters", async (t) => {
  const form = await startForm(t, undefined, [
    { id: 1, word: "butterfly", difficulty: null, list_ids: [7, 8], has_recording: true, audio_url: "/audio/1" },
    { id: 2, word: "friend", difficulty: "easy", list_ids: [8], has_recording: false, audio_url: "/audio/2" },
    { id: 3, word: "candle", difficulty: "medium", list_ids: [], has_recording: false, audio_url: "/audio/3" },
  ], [
    { id: 8, name: "IE & <other> words" },
    { id: 7, name: "Week one" },
  ]);
  const table = form.elements.get("word-list");
  const filter = form.elements.get("filter");
  assert.equal(form.elements.get("manager").hidden, false);
  assert.equal(table.children.length, 3);
  assert.equal(table.children[0].children[1].textContent, "IE & <other> words, Week one");
  assert.equal(table.children[0].children[1].children.length, 0, "list names are plain text");
  assert.equal(table.children[1].children[1].textContent, "Easy, IE & <other> words");
  assert.equal(table.children[2].children[1].textContent, "Medium");
  filter.value = "list:7";
  filter.dispatchEvent(new Event("change"));
  assert.equal(table.children.length, 1);
  assert.equal(table.children[0].children[0].textContent, "butterfly");
  assert.equal(table.children[0].children[1].textContent, "IE & <other> words, Week one");
  filter.value = "list:8";
  filter.dispatchEvent(new Event("change"));
  assert.deepEqual(table.children.map(row => row.children[0].textContent), ["butterfly", "friend"]);
  filter.value = "easy";
  filter.dispatchEvent(new Event("change"));
  assert.equal(table.children.length, 1);
  assert.equal(table.children[0].children[0].textContent, "friend");
  assert.equal(table.children[0].children[1].textContent, "Easy, IE & <other> words");
  filter.value = "all";
  filter.dispatchEvent(new Event("change"));
  assert.deepEqual(table.children.map(row => row.children[0].textContent), ["butterfly", "friend", "candle"]);
});
