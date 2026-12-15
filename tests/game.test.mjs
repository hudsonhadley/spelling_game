// Exercise the compiled game and real event handlers with browser/API substitutes.
// Uses Node's test runner; no browser packages or extra dependencies are required.
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

class Element extends EventTarget {
  disabled = false;
  hidden = false;
  value = "";
  textContent = "";
  children = [];
  playCalls = 0;
  playError = null;
  focus() {}
  select() {}
  pause() {}
  play() {
    this.playCalls += 1;
    return this.playError ? Promise.reject(this.playError) : Promise.resolve();
  }
  removeAttribute(name) { delete this[name]; }
  replaceChildren(...children) { this.children = children; }
}

let scenario = 0;
const settle = () => new Promise((resolve) => setImmediate(resolve));

async function startGame(t, { words = ["apple", "banana", "candle"], difficulty = "easy", usable = words.length, storageFails = false, audio = false, autoplayError = null, listId = null, listName = "Weekly words", missedPractice = false } = {}) {
  const html = await readFile(new URL("../src/spelling_game/templates/game.html", import.meta.url), "utf8");
  const elements = new Map();
  for (const match of html.matchAll(/<[a-z][a-z0-9-]*\b([^>]*\bid="([^"]+)"[^>]*)>/g)) {
    const element = new Element();
    element.hidden = /\bhidden\b/.test(match[1]);
    element.disabled = /\bdisabled\b/.test(match[1]);
    elements.set(match[2], element);
  }
  const saved = new Map();
  const calls = [];
  const apiFailures = new Map();
  const missedHistory = new Set(missedPractice ? words.map((_, index) => index + 1) : []);
  const timers = new Map();
  let timerId = 0;
  let reloads = 0;
  elements.get("word-audio").playError = autoplayError;
  let activeId = null;
  const globals = {
    document: {
      getElementById: (id) => elements.get(id),
      querySelector: () => ({ content: "test-csrf-token" }),
      createElement: () => new Element(),
    },
    window: {
      location: { search: missedPractice ? "?practice=missed" : listId !== null ? `?list_id=${listId}` : `?difficulty=${difficulty}`, pathname: "/game", reload() { reloads += 1; } },
      addEventListener() {},
      setTimeout(callback, duration) {
        const id = ++timerId;
        timers.set(id, { callback, duration });
        return id;
      },
      clearTimeout(id) { timers.delete(id); },
    },
    localStorage: {
      getItem: (key) => saved.get(key) ?? null,
      setItem(key, value) {
        if (storageFails) throw new Error("Storage blocked");
        saved.set(key, value);
      },
    },
    fetch: async (url, init = {}) => {
      calls.push({ url, init });
      assert.equal(init.headers.get("X-CSRFToken"), "test-csrf-token");
      const path = new URL(url, "http://localhost");
      const failure = apiFailures.get(path.pathname);
      if (failure) {
        apiFailures.delete(path.pathname);
        return Response.json({ error: "Temporary server error" }, { status: 502 });
      }
      if (path.pathname === "/api/game/word") {
        if (missedPractice) {
          assert.equal(path.searchParams.get("practice"), "missed");
          assert.equal(path.searchParams.get("list_id"), null);
          assert.equal(path.searchParams.get("difficulty"), null);
        } else if (listId !== null) {
          assert.equal(path.searchParams.get("list_id"), String(listId));
          assert.equal(path.searchParams.get("difficulty"), null);
        } else {
          assert.equal(path.searchParams.get("difficulty"), difficulty);
        }
        const excluded = new Set(path.searchParams.get("exclude").split(",").filter(Boolean).map(Number));
        const id = words.findIndex((_, index) => index < usable && !excluded.has(index + 1) && (!missedPractice || missedHistory.has(index + 1))) + 1;
        const available = missedPractice ? missedHistory.size : words.length;
        if (!id) return Response.json({ done: true, available });
        activeId = id;
        return Response.json({
          id, available,
          ...(missedPractice ? { list_name: "Recent missed words" } : listId !== null ? { list_name: listName } : {}),
          definitions: [`Definition ${id}`], part_of_speech: "noun", audio_url: audio ? `/api/game/audio/${id}` : null,
        });
      }
      const body = JSON.parse(init.body);
      activeId = body.id;
      const word = words[body.id - 1];
      if (path.pathname === "/api/game/reveal") {
        missedHistory.add(body.id);
        return Response.json({ word });
      }
      assert.equal(path.pathname, "/api/game/answer");
      const correct = body.answer.trim().toLowerCase() === word.toLowerCase();
      if (!correct) missedHistory.add(body.id);
      if (missedPractice) {
        assert.equal(body.practice, "missed");
        assert.equal(typeof body.had_mistake, "boolean");
        if (correct && !body.had_mistake) missedHistory.delete(body.id);
      } else {
        assert.equal(body.practice, undefined, "other practice must not clear missed history");
      }
      return Response.json({ correct, word: correct ? word : null });
    },
  };
  for (const [name, value] of Object.entries(globals)) {
    const original = Object.getOwnPropertyDescriptor(globalThis, name);
    Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
    t.after(() => {
      if (original) Object.defineProperty(globalThis, name, original);
      else delete globalThis[name];
    });
  }
  const gameUrl = new URL("../src/spelling_game/static/dist/game.js", import.meta.url);
  gameUrl.searchParams.set("scenario", String(scenario++));
  await import(gameUrl.href);
  await settle();
  return {
    elements, saved, calls, apiFailures, timers, missedHistory,
    get activeId() { return activeId; },
    get reloads() { return reloads; },
    async advance(duration) {
      assert.equal(timers.size, 1, "one automatic advance should be scheduled");
      const [id, timer] = [...timers.entries()][0];
      assert.equal(timer.duration, duration);
      timers.delete(id);
      timer.callback();
      await settle();
    },
    async click(id) {
      const element = elements.get(id);
      assert.equal(element.disabled, false, `${id} should be enabled`);
      element.dispatchEvent(new Event("click"));
      await settle();
    },
    async answer(text) {
      assert.equal(elements.get("answer").disabled, false);
      elements.get("answer").value = text;
      elements.get("spelling-form").dispatchEvent(new Event("submit", { cancelable: true }));
      await settle();
    },
  };
}

test("automatic advancement and audio allow immediate retries without repeating missed words", async (t) => {
  const game = await startGame(t, { audio: true });
  const el = (id) => game.elements.get(id);
  assert.equal(el("word-audio").playCalls, 1);
  assert.equal(game.elements.has("letter-count"), false);
  await game.answer("aple");
  assert.equal(game.timers.size, 0);
  assert.equal(el("answer").disabled, false);
  await game.answer("apple");
  assert.equal(el("score").textContent, "0");
  await game.advance(1200);
  assert.equal(el("definitions").children[0].textContent, "Definition 2");
  await game.click("reveal-word");
  await game.advance(3500);
  await game.answer("candle");
  await game.advance(1200);
  assert.equal(el("game-title").textContent, "Practice complete!");
  assert.equal(el("word-audio").playCalls, 3);
  assert.equal(game.timers.size, 0);
  assert.deepEqual(JSON.parse(game.saved.get("spelling.stats")), { rounds: 1, correct: 1, total: 3 });
  assert.deepEqual([...game.missedHistory], [1, 2]);
});

test("manual advancement cancels the automatic timer", async (t) => {
  const game = await startGame(t);
  await game.answer("apple");
  assert.equal(game.timers.size, 1);
  await game.click("next-word");
  assert.equal(game.timers.size, 0);
  assert.equal(game.elements.get("definitions").children[0].textContent, "Definition 2");
  assert.equal(game.elements.get("answer").disabled, false);
});

test("blocked autoplay still lets the player start audio manually", async (t) => {
  const game = await startGame(t, { audio: true, autoplayError: new DOMException("Autoplay blocked", "NotAllowedError") });
  const audio = game.elements.get("word-audio");
  assert.match(game.elements.get("audio-status").textContent, /Press Play word/);
  assert.equal(game.elements.get("play-word").disabled, false);
  assert.equal(game.elements.get("answer").disabled, false);
  audio.playError = null;
  await game.click("play-word");
  assert.equal(audio.playCalls, 2);
  audio.ended = true;
  audio.dispatchEvent(new Event("ended"));
  assert.match(game.elements.get("audio-status").textContent, /Listen again/);
});

for (const difficulty of ["easy", "medium", "hard"]) {
  test(`${difficulty}: retry or reveal the current word, save misses and never repeat them`, async (t) => {
    const game = await startGame(t, { difficulty });
    const el = (id) => game.elements.get(id);
    await game.answer("aple");
    assert.equal(el("answer").disabled, false);
    assert.equal(el("check-answer").disabled, false);
    assert.equal(el("next-word").disabled, true);
    await game.answer("appel");
    await game.answer("apple");
    assert.match(el("feedback").textContent, /stays in your missed-word list/);
    assert.equal(el("score").textContent, "0");
    assert.equal(el("game-error").hidden, true);
    assert.equal(el("round-review").hidden, true);
    await game.click("next-word");
    await game.click("reveal-word");
    await game.click("next-word");
    await game.answer("candle");
    assert.equal(el("next-word").disabled, true);
    assert.equal(el("word-actions").hidden, true);
    assert.equal(el("play-again").hidden, true);
    await game.advance(1200);
    assert.equal(el("game-title").textContent, "Practice complete!");
    assert.equal(el("score").textContent, "1");
    assert.equal(el("word-total").textContent, "3");
    assert.equal(el("round-review").hidden, false);
    assert.deepEqual(el("missed-words").children.map((item) => item.textContent), ["apple", "banana"]);
    assert.deepEqual(JSON.parse(game.saved.get("spelling.stats")), { rounds: 1, correct: 1, total: 3 });
    assert.deepEqual([...game.missedHistory], [1, 2]);
    assert.equal(game.calls.filter(({ url }) => url.startsWith("/api/game/word?")).length, 3);
  });
}

test("an eight-word set saves misses and ends after eight distinct prompts", async (t) => {
  const words = ["apple", "banana", "candle", "dragon", "eagle", "forest", "garden", "honey"];
  const game = await startGame(t, { words });
  for (const [index, word] of words.entries()) {
    assert.equal(game.elements.get("definitions").children[0].textContent, `Definition ${index + 1}`);
    assert.doesNotMatch(game.elements.get("round").textContent, /Review/);
    if (index === 0) {
      await game.answer("aple");
      await game.answer(word);
    } else if (index === 1) {
      await game.click("reveal-word");
    } else {
      await game.answer(word);
    }
    assert.equal(game.elements.get("round-review").hidden, true);
    if (index === words.length - 1) await game.advance(1200);
    else await game.click("next-word");
  }
  assert.equal(game.calls.filter(({ url }) => url.startsWith("/api/game/word?")).length, 8);
  assert.equal(game.elements.get("game-title").textContent, "Practice complete!");
  assert.deepEqual(game.elements.get("missed-words").children.map((item) => item.textContent), ["apple", "banana"]);
  assert.deepEqual(JSON.parse(game.saved.get("spelling.stats")), { rounds: 1, correct: 6, total: 8 });
});

test("a named list practices all ten words once and saves corrected mistakes", async (t) => {
  const words = ["apple", "banana", "candle", "dragon", "eagle", "forest", "garden", "honey", "island", "jungle"];
  const game = await startGame(t, { words, listId: 7, listName: "Weekly spelling" });
  for (const [index, word] of words.entries()) {
    assert.equal(game.elements.get("definitions").children[0].textContent, `Definition ${index + 1}`);
    assert.match(game.elements.get("round").textContent, /^Weekly spelling/);
    if (index === 0) await game.answer("aple");
    await game.answer(word);
    if (index === words.length - 1) await game.advance(1200);
    else await game.click("next-word");
  }
  assert.equal(game.elements.get("word-total").textContent, "10");
  assert.equal(game.elements.get("game-title").textContent, "Practice complete!");
  assert.equal(game.calls.filter(({ url }) => url.startsWith("/api/game/word?")).length, 10);
  assert.deepEqual([...game.missedHistory], [1]);
  assert.deepEqual(JSON.parse(game.saved.get("spelling.stats")), { rounds: 1, correct: 9, total: 10 });
});

test("repeated wrong guesses followed by a reveal finish the word and save it once", async (t) => {
  const game = await startGame(t, { words: ["apple"] });
  await game.answer("aple");
  await game.answer("appel");
  await game.click("reveal-word");
  assert.equal(game.elements.get("score").textContent, "0");
  assert.equal(game.elements.get("next-word").disabled, true);
  await game.advance(3500);
  assert.deepEqual(game.elements.get("missed-words").children.map((item) => item.textContent), ["apple"]);
  assert.deepEqual([...game.missedHistory], [1]);
  assert.deepEqual(JSON.parse(game.saved.get("spelling.stats")), { rounds: 1, correct: 0, total: 1 });
});

test("correcting the only word after a mistake finishes the set without bringing it back", async (t) => {
  const game = await startGame(t, { words: ["apple"] });
  await game.answer("aple");
  await game.answer("apple");
  assert.equal(game.elements.get("score").textContent, "0");
  assert.equal(game.elements.get("next-word").disabled, true);
  assert.equal(game.elements.get("round-review").hidden, true);
  await game.advance(1200);
  assert.equal(game.elements.get("game-title").textContent, "Practice complete!");
  assert.deepEqual([...game.missedHistory], [1]);
  assert.equal(game.calls.filter(({ url }) => url.startsWith("/api/game/word?")).length, 1);
});

test("a perfect set displays a first-try message and no missed words", async (t) => {
  const game = await startGame(t, { words: ["apple"] });
  assert.equal(game.elements.get("play-again").hidden, true);
  assert.equal(game.elements.get("home-after-game").hidden, true);
  await game.answer("apple");
  assert.equal(game.elements.get("next-word").textContent, "Next word");
  assert.equal(game.elements.get("word-actions").hidden, true);
  await game.advance(1200);
  assert.match(game.elements.get("review-message").textContent, /first try/);
  assert.equal(game.elements.get("missed-words").hidden, true);
  assert.equal(game.elements.get("round-review").hidden, false);
  assert.equal(game.elements.get("play-again").hidden, false);
  assert.equal(game.elements.get("home-after-game").hidden, false);
  assert.equal(game.elements.get("spelling-form").hidden, true);
  assert.equal(game.timers.size, 0);
  assert.equal(game.reloads, 0);
  await game.click("play-again");
  assert.equal(game.reloads, 1);
});

test("running out of usable words after a reveal finishes with that word saved as missed", async (t) => {
  const game = await startGame(t, { usable: 1 });
  await game.click("reveal-word");
  await game.click("next-word");
  assert.equal(game.elements.get("game-title").textContent, "Practice complete!");
  assert.equal(game.elements.get("round-review").hidden, false);
  assert.equal(game.elements.get("word-total").textContent, "1");
  assert.deepEqual(JSON.parse(game.saved.get("spelling.stats")), { rounds: 1, correct: 0, total: 1 });
});

test("results use the actual set size when the server runs out of usable words", async (t) => {
  const game = await startGame(t, { usable: 1 });
  await game.answer("apple");
  await game.click("next-word");
  assert.equal(game.elements.get("game-title").textContent, "Practice complete!");
  assert.equal(game.elements.get("word-total").textContent, "1");
  assert.equal(game.elements.get("score").textContent, "1");
});

test("a failed answer request can be retried without falsely counting a mistake", async (t) => {
  const game = await startGame(t, { words: ["apple"] });
  game.apiFailures.set("/api/game/answer", true);
  await game.answer("apple");
  assert.equal(game.elements.get("game-error").hidden, false);
  assert.equal(game.elements.get("check-answer").disabled, false);
  await game.answer("apple");
  await game.advance(1200);
  assert.match(game.elements.get("review-message").textContent, /first try/);
});

test("stats storage failure still shows completed results", async (t) => {
  const game = await startGame(t, { words: ["apple"], storageFails: true });
  await game.click("reveal-word");
  await game.advance(3500);
  assert.equal(game.elements.get("round-review").hidden, false);
  assert.match(game.elements.get("audio-status").textContent, /could not be saved/);
});

test("an empty set offers a retry and does not save a completed round", async (t) => {
  const game = await startGame(t, { words: [] });
  assert.equal(game.elements.get("game-title").textContent, "No words available");
  assert.equal(game.elements.get("next-word").disabled, false);
  assert.equal(game.saved.size, 0);
});

test("a wrong answer in missed-word practice allows a retry and keeps the word saved", async (t) => {
  const game = await startGame(t, { words: ["apple"], missedPractice: true });
  const el = (id) => game.elements.get(id);
  await game.answer("aple");
  assert.equal(el("game-error").hidden, true);
  assert.match(el("feedback").textContent, /Try again/);
  assert.equal(el("answer").disabled, false);
  assert.equal(el("check-answer").disabled, false);
  assert.equal(game.timers.size, 0);
  await game.answer("apple");
  assert.equal(el("game-error").hidden, true);
  assert.match(el("feedback").textContent, /stays in your missed-word list/);
  const answers = game.calls.filter(({ url }) => url === "/api/game/answer");
  assert.deepEqual(answers.map(({ init }) => JSON.parse(init.body).had_mistake), [false, true]);
  await game.advance(1200);
  assert.deepEqual([...game.missedHistory], [1]);
  assert.equal(el("score").textContent, "0");
  assert.equal(el("game-title").textContent, "Practice complete!");
});

test("personal practice plays all 25 words once and retains only new mistakes", async (t) => {
  const words = Array.from({ length: 25 }, (_, index) => "review" + String.fromCharCode(97 + index));
  const game = await startGame(t, { words, missedPractice: true });
  for (const [index, word] of words.entries()) {
    assert.equal(game.elements.get("definitions").children[0].textContent, `Definition ${index + 1}`);
    assert.match(game.elements.get("round").textContent, /^Recent missed words/);
    assert.doesNotMatch(game.elements.get("round").textContent, /Review/);
    if (index === 0) await game.answer("wrong");
    await game.answer(word);
    if (index === words.length - 1) await game.advance(1200);
    else await game.click("next-word");
  }
  assert.equal(game.elements.get("word-total").textContent, "25");
  assert.equal(game.calls.filter(({ url }) => url.startsWith("/api/game/word?")).length, 25);
  assert.equal(game.elements.get("game-title").textContent, "Practice complete!");
  assert.deepEqual(game.elements.get("missed-words").children.map((item) => item.textContent), [words[0]]);
  assert.deepEqual([...game.missedHistory], [1], "correcting a word after a mistake must retain it for next time");
  assert.match(game.elements.get("review-message").textContent, /stay in your recent missed words/);
  assert.deepEqual(JSON.parse(game.saved.get("spelling.stats")), { rounds: 1, correct: 24, total: 25 });
});

test("a perfect missed-word set plays every remaining word as the saved list shrinks to empty", async (t) => {
  const game = await startGame(t, { words: ["apple", "banana", "candle"], missedPractice: true });
  for (const [index, word] of ["apple", "banana", "candle"].entries()) {
    assert.equal(game.activeId, index + 1);
    assert.equal(game.elements.get("word-total").textContent, "3");
    await game.answer(word);
    if (index === 2) await game.advance(1200);
    else await game.click("next-word");
  }
  assert.equal(game.elements.get("game-title").textContent, "Practice complete!");
  assert.equal(game.missedHistory.size, 0);
  assert.match(game.elements.get("review-message").textContent, /cleared this missed-word set/);
});

test("revealed words stay in missed history without returning later in the set", async (t) => {
  const game = await startGame(t, { words: ["apple", "banana"], missedPractice: true });
  await game.click("reveal-word");
  await game.click("next-word");
  await game.answer("banana");
  await game.advance(1200);
  assert.equal(game.elements.get("game-title").textContent, "Practice complete!");
  assert.deepEqual([...game.missedHistory], [1]);
});

test("an empty missed-word list explains how to fill it without starting easy practice", async (t) => {
  const game = await startGame(t, { words: [], missedPractice: true });
  assert.equal(game.elements.get("game-title").textContent, "No missed words yet");
  assert.match(game.elements.get("audio-status").textContent, /fills up automatically/);
  assert.equal(game.saved.size, 0);
  assert.equal(game.calls.length, 1);
});
