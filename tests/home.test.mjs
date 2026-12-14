import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

class Element extends EventTarget {
  disabled = false;
  open = false;
  hidden = false;
  textContent = "";
  value = "";
  children = [];
  replaceChildren(...children) { this.children = children; }
  setAttribute(name, value) { this[name] = value; }
}

const settle = () => new Promise((resolve) => setImmediate(resolve));
let scenario = 0;

async function start(t, initial = () => Response.json({ words: ["field", "grief"] })) {
  const html = await readFile(new URL("../src/spelling_game/templates/main.html", import.meta.url), "utf8");
  assert.doesNotMatch(html, /^(<<<<<<<|=======|>>>>>>>)/m, "the home page must not contain unresolved merge conflicts");
  const elements = new Map();
  for (const match of html.matchAll(/<[a-z][a-z0-9-]*\b([^>]*\bid="([^"]+)"[^>]*)>/g)) {
    const element = new Element();
    element.hidden = /\bhidden\b/.test(match[1]);
    elements.set(match[2], element);
  }
  const calls = [];
  const events = new EventTarget();
  const timers = new Map();
  let timerId = 0;
  let respond = initial;
  const globals = {
    document: { getElementById: (id) => elements.get(id), createElement: () => new Element() },
    window: {
      addEventListener: (...args) => events.addEventListener(...args),
      setTimeout(callback, delay) { const id = ++timerId; timers.set(id, { callback, delay }); return id; },
      clearTimeout(id) { timers.delete(id); },
    },
    localStorage: { getItem: () => JSON.stringify({ rounds: 3, total: 20, correct: 15 }) },
    fetch: async (url, init) => { calls.push({ url, init }); return respond(url, init); },
  };
  for (const [name, value] of Object.entries(globals)) {
    const original = Object.getOwnPropertyDescriptor(globalThis, name);
    Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
    t.after(() => {
      if (original) Object.defineProperty(globalThis, name, original);
      else delete globalThis[name];
    });
  }
  const url = new URL("../src/spelling_game/static/dist/home.js", import.meta.url);
  url.searchParams.set("scenario", String(scenario++));
  await import(url.href);
  return {
    elements, calls, events, timers,
    setResponse(value) { respond = value; },
    async click() {
      const details = elements.get("missed-history");
      details.open = !details.open;
      details.dispatchEvent(new Event("toggle"));
      await settle();
    },
  };
}

test("home retains two counters and opens a fresh missed-word list on request", async (t) => {
  const home = await start(t);
  assert.equal(home.elements.get("rounds").textContent, "3");
  assert.equal(home.elements.get("total").textContent, "20");
  assert.equal(home.elements.has("correct"), false);
  assert.equal(home.elements.has("accuracy"), false);
  assert.equal(home.calls.length, 0);
  await home.click();
  assert.equal(home.calls[0].url, "/api/game/missed-words");
  assert.equal(home.calls[0].init.cache, "no-store");
  assert.equal(home.elements.get("missed-history").open, true);
  assert.deepEqual(home.elements.get("missed-history-list").children.map((item) => item.textContent), ["field", "grief"]);
  assert.equal(home.elements.get("missed-history-play").hidden, false);
  assert.equal(home.elements.get("missed-practice-option").disabled, false);
  assert.equal(home.elements.get("missed-practice-option").textContent, "Recent missed words (2 words)");
  await home.click();
  assert.equal(home.elements.get("missed-history").open, false);
  assert.equal(home.elements.get("show-missed-words").textContent, "View recent missed words");
  home.setResponse(() => Response.json({ words: ["chief", "field", "grief"] }));
  await home.click();
  assert.equal(home.calls.length, 2);
  assert.equal(home.elements.get("missed-history-list").children[0].textContent, "chief");
});

test("an account with no misses sees an empty-state message", async (t) => {
  const home = await start(t, () => Response.json({ words: [] }));
  home.elements.get("practice-list").value = "missed";
  await home.click();
  assert.match(home.elements.get("missed-history-status").textContent, /No missed words saved yet/);
  assert.equal(home.elements.get("missed-history-list").hidden, true);
  assert.equal(home.elements.get("missed-history-play").hidden, true);
  assert.equal(home.elements.get("missed-practice-option").disabled, true);
  assert.equal(home.elements.get("missed-practice-option").textContent, "Recent missed words (0 words)");
  assert.equal(home.elements.get("practice-list").value, "");
});

test("signed-out visitors get a login link without revealing history", async (t) => {
  const home = await start(t, () => Response.json({ error: "Please log in." }, { status: 401 }));
  await home.click();
  assert.equal(home.elements.get("missed-history-login").hidden, false);
  assert.equal(home.elements.get("missed-history-play").hidden, true);
  assert.equal(home.elements.get("missed-history-list").hidden, true);
  assert.equal(home.elements.get("show-missed-words").disabled, false);
  assert.equal(home.elements.get("missed-practice-option").disabled, true);
});

test("a failed history request can be retried by reopening the list", async (t) => {
  const home = await start(t, () => { throw new Error("Connection lost"); });
  await home.click();
  assert.match(home.elements.get("missed-history-status").textContent, /Connection lost/);
  assert.equal(home.elements.get("show-missed-words").disabled, false);
  await home.click();
  home.setResponse(() => Response.json({ words: ["relief"] }));
  await home.click();
  assert.equal(home.elements.get("missed-history-list").children[0].textContent, "relief");
});

test("loading blocks duplicate requests and returning to the home page refreshes an open list", async (t) => {
  let finish;
  const pending = new Promise((resolve) => { finish = resolve; });
  const home = await start(t, () => pending);
  await home.click();
  await home.click();
  assert.equal(home.calls.length, 1);
  assert.equal(home.elements.get("show-missed-words").disabled, false, "the native control stays usable while refreshing");
  finish(Response.json({ words: ["field"] }));
  await settle();
  await home.click();
  home.setResponse(() => Response.json({ words: ["chief", "field"] }));
  home.events.dispatchEvent(new Event("pageshow"));
  await settle();
  assert.deepEqual(home.elements.get("missed-history-list").children.map((item) => item.textContent), ["chief", "field"]);
});

test("returning to a cached home page unlocks personal practice after the first miss", async (t) => {
  const home = await start(t, () => Response.json({ words: ["field"] }));
  home.elements.get("missed-practice-option").disabled = true;
  const event = new Event("pageshow");
  event.persisted = true;
  home.events.dispatchEvent(event);
  await settle();
  assert.equal(home.elements.get("missed-history").open, false);
  assert.equal(home.elements.get("missed-practice-option").disabled, false);
  assert.equal(home.elements.get("missed-practice-option").textContent, "Recent missed words (1 word)");
  assert.equal(home.calls.length, 1);
});

test("a stalled refresh keeps saved words visible and the list can be closed and retried", async (t) => {
  const home = await start(t, (_url, init) => new Promise((_resolve, reject) => {
    init.signal.addEventListener("abort", () => reject(new DOMException("Aborted", "AbortError")), { once: true });
  }));
  const savedWord = new Element();
  savedWord.textContent = "field";
  home.elements.get("missed-history-list").replaceChildren(savedWord);
  home.elements.get("missed-history-list").hidden = false;
  await home.click();
  assert.equal(home.elements.get("missed-history-list").hidden, false);
  assert.equal(home.elements.get("missed-history-list").children[0].textContent, "field");
  const [timer] = home.timers.values();
  timer.callback();
  await settle();
  assert.match(home.elements.get("missed-history-status").textContent, /took too long/);
  await home.click();
  assert.equal(home.elements.get("missed-history").open, false);
  home.setResponse(() => Response.json({ words: ["grief"] }));
  await home.click();
  assert.equal(home.elements.get("missed-history-list").children[0].textContent, "grief");
});
