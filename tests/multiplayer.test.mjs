import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

class Element extends EventTarget {
  disabled = false;
  hidden = false;
  value = "";
  textContent = "";
  children = [];
  dataset = {};
  playCalls = 0;
  focusCalls = 0;
  focus() { if (!this.disabled) this.focusCalls += 1; }
  select() { this.selected = true; }
  pause() {}
  play() { this.playCalls += 1; return Promise.resolve(); }
  replaceChildren(...children) { this.children = children; }
  append(...children) { this.children.push(...children); }
}

const settle = () => new Promise((resolve) => setImmediate(resolve));
const textOf = (element) => [element.textContent, ...element.children.map(textOf)].join(" ");
let scenario = 0;

function state({ status = "playing", answered = 0, otherAnswered = 0, scores = [1, 2] } = {}) {
  const players = [
    { name: "Host", is_you: true, answered },
    { name: "Guest", is_you: false, answered: otherAnswered },
  ];
  if (status === "complete") {
    for (const [index, player] of players.entries()) {
      player.answered = 2;
      player.score = scores[index];
      player.answers = ["apple", "banana"].map((word, position) => {
        const correct = position >= 2 - player.score;
        return { word, answer: correct ? word : position === 0 ? "aple" : "bananna", correct };
      });
    }
  }
  return {
    code: "ABCD", invite_url: "http://localhost/multiplayer/ABCD", game_url: "/multiplayer/ABCD/play", selection_name: "Easy", total: 2,
    status, answered, players,
    ...(status === "playing" && answered < 2 ? {
      prompt: { position: answered, length: 5 + answered, definition: `Definition ${answered + 1}`, audio_url: `/api/multiplayer/ABCD/audio/${answered}` },
    } : {}),
  };
}

async function start(t, { screen = "lobby", roomCode = "", initial = state({ status: "waiting" }), respond } = {}) {
  const file = screen === "game" ? "multiplayer-game" : "multiplayer";
  const html = await readFile(new URL(`../src/spelling_game/templates/${file}.html`, import.meta.url), "utf8");
  const elements = new Map();
  for (const match of html.matchAll(/<[a-z][a-z0-9-]*\b([^>]*\bid="([^"]+)"[^>]*)>/g)) {
    const element = new Element();
    element.hidden = /\bhidden\b/.test(match[1]);
    elements.set(match[2], element);
  }
  elements.get("multiplayer-page").dataset.roomCode = roomCode;
  if (screen === "lobby") elements.get("match-selection").value = "easy";
  const calls = [];
  const timers = new Map();
  const events = new EventTarget();
  let timerId = 0;
  let nextState = initial;
  const location = {
    pathname: roomCode ? `/multiplayer/${roomCode}${screen === "game" ? "/play" : ""}` : "/multiplayer",
    search: "", href: "",
    replace(path) { this.pathname = path; this.href = path; },
  };
  const globals = {
    document: {
      getElementById: (id) => elements.get(id),
      querySelector: () => ({ content: "match-csrf" }),
      createElement: () => new Element(),
    },
    window: {
      location,
      history: { replaceState(_data, _unused, path) { location.pathname = path; } },
      addEventListener: (...args) => events.addEventListener(...args),
      setTimeout(callback, delay) { const id = ++timerId; timers.set(id, { callback, delay }); return id; },
      clearTimeout(id) { timers.delete(id); },
    },
    navigator: {},
    fetch: async (url, init) => {
      calls.push({ url, init });
      assert.equal(init.headers["X-CSRFToken"], "match-csrf");
      assert.equal(init.cache, "no-store");
      return respond ? respond(url, init, calls.length) : Response.json(nextState);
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
  const url = new URL(`../src/spelling_game/static/dist/${file}.js`, import.meta.url);
  url.searchParams.set("scenario", String(scenario++));
  await import(url.href);
  await settle();
  return {
    elements, calls, location, timers, events,
    setState(value) { nextState = value; },
    async submit(id) { elements.get(id).dispatchEvent(new Event("submit", { cancelable: true })); await settle(); },
    async click(id) { assert.equal(elements.get(id).disabled, false); elements.get(id).dispatchEvent(new Event("click")); await settle(); },
    async poll() {
      assert.equal(timers.size, 1);
      const [id, timer] = [...timers.entries()][0];
      assert.equal(timer.delay, 2000);
      timers.delete(id);
      timer.callback();
      await settle();
    },
  };
}

test("the host shares an invite in the lobby then opens the game page when a friend joins", async (t) => {
  const game = await start(t);
  await game.submit("create-match");
  assert.equal(game.calls[0].url, "/api/multiplayer");
  assert.deepEqual(JSON.parse(game.calls[0].init.body), { difficulty: "easy" });
  assert.equal(game.elements.get("room-code").textContent, "ABCD");
  assert.equal(game.elements.get("invite-link").value, "http://localhost/multiplayer/ABCD");
  assert.equal(game.location.pathname, "/multiplayer/ABCD");
  assert.equal(game.elements.has("match-play"), false);
  game.setState(state());
  await game.poll();
  assert.equal(game.location.pathname, "/multiplayer/ABCD/play");
  assert.equal(game.timers.size, 0);
});

test("named-list creation sends the selected list instead of a difficulty", async (t) => {
  const game = await start(t);
  game.elements.get("match-selection").value = "list:7";
  await game.submit("create-match");
  assert.deepEqual(JSON.parse(game.calls[0].init.body), { list_id: 7 });
});

test("a guest joining an invite opens the same separate game page", async (t) => {
  const game = await start(t, { roomCode: "abcd", initial: state() });
  assert.equal(game.calls[0].url, "/api/multiplayer/ABCD/join");
  assert.equal(game.calls[0].init.method, "POST");
  assert.equal(game.location.pathname, "/multiplayer/ABCD/play");
  assert.equal(game.timers.size, 0);
});

test("the game page resumes with a GET, shows a letter count and has no invite controls", async (t) => {
  const game = await start(t, { screen: "game", roomCode: "ABCD", initial: state() });
  assert.equal(game.calls[0].url, "/api/multiplayer/ABCD");
  assert.equal(game.calls[0].init.method, "GET");
  assert.equal(game.elements.has("invite-link"), false);
  assert.equal(game.elements.has("room-code"), false);
  assert.equal(game.elements.has("match-setup"), false);
  assert.equal(game.elements.get("match-play").hidden, false);
  assert.equal(game.elements.get("match-definition").textContent, "Definition 1");
  assert.equal(game.elements.get("match-length").textContent, "5 letters");
  assert.equal(game.elements.get("match-audio").playCalls, 1);
  assert.equal(game.elements.get("match-answer").focusCalls, 1);
});

test("invalid codes and full-room errors leave a usable join form", async (t) => {
  const game = await start(t, { respond: () => Response.json({ error: "This game already has two players." }, { status: 409 }) });
  game.elements.get("join-code").value = "A12!";
  await game.submit("join-match");
  assert.equal(game.calls.length, 0);
  assert.match(game.elements.get("match-error").textContent, /four-letter/);
  game.elements.get("join-code").value = "abcd";
  await game.submit("join-match");
  assert.match(game.elements.get("match-error").textContent, /two players/);
  assert.equal(game.elements.get("join-match-button").disabled, false);
  assert.equal(game.elements.get("match-setup").hidden, false);
});

test("polling preserves typed answers and does not restart pronunciation", async (t) => {
  const game = await start(t, { screen: "game", roomCode: "ABCD", initial: state() });
  game.elements.get("match-answer").value = "still typing";
  game.setState(state({ otherAnswered: 1 }));
  await game.poll();
  assert.equal(game.elements.get("match-answer").value, "still typing");
  assert.equal(game.elements.get("match-audio").playCalls, 1);
  assert.match(game.elements.get("match-players").children[1].textContent, /1 \/ 2 submitted/);
  assert.equal(game.elements.get("match-results").hidden, true);
});

test("each answer advances once with no correctness feedback or practice requests", async (t) => {
  const game = await start(t, { screen: "game", roomCode: "ABCD", initial: state() });
  game.elements.get("match-answer").value = "wrong";
  game.setState(state({ answered: 1 }));
  await game.submit("match-answer-form");
  assert.equal(game.calls[1].url, "/api/multiplayer/ABCD/answer");
  assert.deepEqual(JSON.parse(game.calls[1].init.body), { position: 0, answer: "wrong" });
  assert.equal(game.elements.get("match-answer").value, "");
  assert.equal(game.elements.get("match-definition").textContent, "Definition 2");
  assert.equal(game.elements.get("match-length").textContent, "6 letters");
  assert.doesNotMatch(game.elements.get("match-status").textContent, /correct|wrong/i);
  game.setState(state({ answered: 2 }));
  await game.click("match-skip");
  assert.deepEqual(JSON.parse(game.calls[2].init.body), { position: 1, answer: "" });
  assert.equal(game.elements.get("match-play").hidden, true);
  assert.equal(game.elements.get("match-results").hidden, true);
  assert.match(game.elements.get("match-status").textContent, /Waiting for your friend/);
  assert.equal(game.calls.every(({ url }) => !url.startsWith("/api/game/")), true);
});

test("both finishing reveals scores and answer review and stops polling", async (t) => {
  const game = await start(t, { screen: "game", roomCode: "ABCD", initial: state({ answered: 2 }) });
  assert.equal(game.elements.get("match-results").hidden, true);
  assert.equal(game.elements.get("match-scores").children.length, 0);
  game.setState(state({ status: "complete", answered: 2 }));
  await game.poll();
  assert.equal(game.elements.get("match-results").hidden, false);
  assert.equal(game.elements.get("match-results-title").textContent, "Guest wins the round!");
  const [host, guest] = game.elements.get("match-scores").children.map(textOf);
  assert.match(host, /Host \(you\).*1 \/ 2.*Missed words.*apple.*Your answer: aple/);
  assert.doesNotMatch(host, /banana/);
  assert.match(guest, /Guest.*2 \/ 2.*Round winner.*No missed words\. Perfect round!/);
  assert.equal(game.elements.get("match-players").hidden, true);
  assert.equal(game.elements.get("match-answer-review").children[0].children[0].textContent, "apple");
  assert.equal(game.elements.get("match-answer-review").children[0].children[1].textContent, "aple — Incorrect");
  assert.equal(game.timers.size, 0);
});

for (const [scores, title] of [[[2, 2], "It's a tie!"], [[2, 1], "Host wins the round!"]]) {
  test(`results display ${title}`, async (t) => {
    const game = await start(t, { screen: "game", roomCode: "ABCD", initial: state({ status: "complete", answered: 2, scores }) });
    assert.equal(game.elements.get("match-results-title").textContent, title);
    assert.match(game.elements.get("match-winner-message").textContent, /2 of 2 correct/);
    if (scores[0] === scores[1]) {
      for (const card of game.elements.get("match-scores").children) {
        assert.match(textOf(card), /Tied round/);
        assert.doesNotMatch(textOf(card), /Round winner/);
      }
    }
  });
}

for (const viewer of [0, 1]) {
  test(`player ${viewer + 1} sees each opponent mistake and skip under the correct name`, async (t) => {
    const final = state({ status: "complete", answered: 2, scores: [1, 0] });
    for (const [index, player] of final.players.entries()) player.is_you = index === viewer;
    final.players[1].answers[0].answer = "appel";
    final.players[1].answers[1].answer = "";
    const game = await start(t, { screen: "game", roomCode: "ABCD", initial: final });
    const [host, guest] = game.elements.get("match-scores").children.map(textOf);
    assert.match(host, /Host.*1 \/ 2.*Round winner.*Missed words.*apple/);
    assert.doesNotMatch(host, /banana|Skipped/);
    assert.match(guest, /Guest.*0 \/ 2.*Missed words.*apple.*appel.*banana.*Skipped/);
    assert.match(viewer === 0 ? guest : host, /Their answer:/);
    assert.equal(game.elements.get("match-results-title").textContent, "Host wins the round!");
  });
}

test("in-flight submission blocks duplicate answers, skipping and overlapping polls", async (t) => {
  let finish;
  const pending = new Promise((resolve) => { finish = resolve; });
  const game = await start(t, { screen: "game", roomCode: "ABCD", respond: (_url, _init, count) => count === 1 ? Response.json(state()) : pending });
  game.elements.get("match-answer").value = "apple";
  await game.submit("match-answer-form");
  await game.submit("match-answer-form");
  assert.equal(game.calls.length, 2);
  assert.equal(game.elements.get("match-submit").disabled, true);
  assert.equal(game.elements.get("match-skip").disabled, true);
  assert.equal(game.timers.size, 0);
  finish(Response.json(state({ answered: 1 })));
  await settle();
  assert.equal(game.elements.get("match-submit").disabled, false);
  assert.equal(game.timers.size, 1);
});

test("failed submissions keep the typed answer and can retry", async (t) => {
  const game = await start(t, { screen: "game", roomCode: "ABCD", respond: (_url, _init, count) => {
    if (count === 1) return Response.json(state());
    if (count === 2) throw new Error("Connection lost");
    return Response.json(state({ answered: 1 }));
  } });
  game.elements.get("match-answer").value = "apple";
  await game.submit("match-answer-form");
  assert.equal(game.elements.get("match-answer").value, "apple");
  assert.equal(game.elements.get("match-submit").disabled, false);
  assert.match(game.elements.get("match-error").textContent, /Connection lost/);
  await game.submit("match-answer-form");
  assert.equal(game.elements.get("match-definition").textContent, "Definition 2");
  assert.equal(game.elements.get("match-error").hidden, true);
});

test("a slow background poll keeps input enabled and cannot restore a submitted word", async (t) => {
  let finishPoll;
  const pending = new Promise((resolve) => { finishPoll = resolve; });
  const game = await start(t, { screen: "game", roomCode: "ABCD", respond: (_url, init, count) => {
    if (count === 1) return Response.json(state());
    if (init.method === "GET") return pending;
    return Response.json(state({ answered: 1 }));
  } });
  game.elements.get("match-answer").value = "apple";
  await game.poll();
  assert.equal(game.elements.get("match-answer").disabled, false);
  assert.equal(game.elements.get("match-answer").value, "apple");
  await game.submit("match-answer-form");
  assert.equal(game.elements.get("match-definition").textContent, "Definition 2");
  finishPoll(Response.json(state()));
  await settle();
  assert.equal(game.elements.get("match-definition").textContent, "Definition 2");
  assert.equal(game.elements.get("match-answer").disabled, false);
});

test("expired sessions return to the invite after logging in", async (t) => {
  const game = await start(t, { roomCode: "ABCD", respond: () => Response.json({ error: "Please log in." }, { status: 401 }) });
  assert.equal(game.location.href, "/login?next=%2Fmultiplayer%2FABCD");
  assert.equal(game.timers.size, 0);
});

test("expired game sessions return to the game page after logging in", async (t) => {
  const game = await start(t, { screen: "game", roomCode: "ABCD", respond: () => Response.json({ error: "Please log in." }, { status: 401 }) });
  assert.equal(game.location.href, "/login?next=%2Fmultiplayer%2FABCD%2Fplay");
  assert.equal(game.timers.size, 0);
});

test("clipboard fallback selects the shareable invite and pagehide stops polling", async (t) => {
  const game = await start(t, { roomCode: "ABCD" });
  await game.click("copy-invite");
  assert.equal(game.elements.get("invite-link").selected, true);
  assert.match(game.elements.get("copy-status").textContent, /copy the link/);
  game.events.dispatchEvent(new Event("pagehide"));
  assert.equal(game.timers.size, 0);
  game.events.dispatchEvent(new Event("pageshow"));
  assert.equal(game.timers.size, 1);
});
