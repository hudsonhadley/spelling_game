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

function state({ status = "playing", answered = 0, otherAnswered = 0, scores = [1, 2], isHost = true, rematch = {} } = {}) {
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
    status, answered, players, is_host: isHost,
    ...(status === "complete" ? { rematch: { host_ready: false, guest_ready: false, selection_name: null, game_url: null, ...rematch } } : {}),
    ...(status === "playing" && answered < 2 ? {
      prompt: { position: answered, definition: `Definition ${answered + 1}`, audio_url: `/api/multiplayer/ABCD/audio/${answered}` },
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
    element.leaveGame = /\bdata-leave-game\b/.test(match[1]);
    elements.set(match[2], element);
  }
  elements.get("multiplayer-page").dataset.roomCode = roomCode;
  if (screen === "lobby") elements.get("match-selection").value = "easy";
  else elements.get("rematch-selection").value = "easy";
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
      querySelectorAll: () => [...elements.values()].filter((element) => element.leaveGame),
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
    async click(id) { assert.equal(elements.get(id).disabled, false); elements.get(id).dispatchEvent(Object.assign(new Event("click"), { button: 0 })); await settle(); },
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
  assert.equal(game.elements.get("room-code").focusCalls, 1);
  assert.equal(game.elements.get("match-setup").hidden, true);
  assert.equal(game.elements.get("match-room").hidden, false);
  assert.equal(game.location.pathname, "/multiplayer/ABCD");
  assert.equal(game.elements.has("match-play"), false);
  game.setState(state());
  await game.poll();
  assert.equal(game.location.pathname, "/multiplayer/ABCD/play");
  assert.equal(game.timers.size, 0);
  game.events.dispatchEvent(new Event("pagehide"));
  assert.equal(game.calls.some(({ url }) => url.endsWith("/leave")), false);
});

test("named-list creation sends the selected list instead of a difficulty", async (t) => {
  const game = await start(t);
  game.elements.get("match-selection").value = "list:7";
  await game.submit("create-match");
  assert.deepEqual(JSON.parse(game.calls[0].init.body), { list_id: 7 });
});

test("a stalled create request times out, explains the failure and allows a retry", async (t) => {
  const game = await start(t, { respond: (_url, init, count) => {
    if (count > 1) return Response.json(state({ status: "waiting" }));
    return new Promise((_resolve, reject) => {
      init.signal.addEventListener("abort", () => reject(new DOMException("Aborted", "AbortError")), { once: true });
    });
  } });
  await game.submit("create-match");
  await game.submit("create-match");
  assert.equal(game.calls.length, 1);
  assert.equal(game.elements.get("create-match-button").disabled, true);
  assert.match(game.elements.get("create-match-status").textContent, /Getting definitions/);
  const timeout = [...game.timers.values()].find((timer) => timer.delay > 2000);
  assert.ok(timeout, "a stalled request needs a deadline");
  timeout.callback();
  await settle();
  assert.equal(game.elements.get("create-match-button").disabled, false);
  assert.equal(game.elements.get("create-match-button").textContent, "Create game");
  assert.equal(game.elements.get("create-match-status").textContent, "");
  assert.equal(game.elements.get("match-error").hidden, false);
  assert.match(game.elements.get("match-error").textContent, /too long to respond/);
  assert.equal(game.elements.get("match-setup").hidden, false);
  await game.submit("create-match");
  assert.equal(game.calls.length, 2);
  assert.equal(game.elements.get("room-code").textContent, "ABCD");
  assert.equal(game.elements.get("match-error").hidden, true);
});

test("a create error restores the button and shows the server's explanation", async (t) => {
  const game = await start(t, { respond: () => Response.json({ error: "The dictionary service is unavailable." }, { status: 502 }) });
  await game.submit("create-match");
  assert.equal(game.elements.get("create-match-button").disabled, false);
  assert.equal(game.elements.get("match-error").hidden, false);
  assert.match(game.elements.get("match-error").textContent, /dictionary service is unavailable/);
  assert.equal(game.elements.get("match-room").hidden, true);
});

test("a guest joining an invite opens the same separate game page", async (t) => {
  const game = await start(t, { roomCode: "abcd", initial: state() });
  assert.equal(game.calls[0].url, "/api/multiplayer/ABCD/join");
  assert.equal(game.calls[0].init.method, "POST");
  assert.equal(game.location.pathname, "/multiplayer/ABCD/play");
  assert.equal(game.timers.size, 0);
});

test("the game page resumes with a GET and has no letter count or invite controls", async (t) => {
  const game = await start(t, { screen: "game", roomCode: "ABCD", initial: state() });
  assert.equal(game.calls[0].url, "/api/multiplayer/ABCD");
  assert.equal(game.calls[0].init.method, "GET");
  assert.equal(game.elements.has("invite-link"), false);
  assert.equal(game.elements.has("room-code"), false);
  assert.equal(game.elements.has("match-setup"), false);
  assert.equal(game.elements.get("match-play").hidden, false);
  assert.equal(game.elements.get("match-definition").textContent, "Definition 1");
  assert.equal(game.elements.has("match-length"), false);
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
  assert.equal(game.elements.has("match-length"), false);
  assert.doesNotMatch(game.elements.get("match-status").textContent, /correct|wrong/i);
  game.setState(state({ answered: 2 }));
  await game.click("match-skip");
  assert.deepEqual(JSON.parse(game.calls[2].init.body), { position: 1, answer: "" });
  assert.equal(game.elements.get("match-play").hidden, true);
  assert.equal(game.elements.get("match-results").hidden, true);
  assert.match(game.elements.get("match-status").textContent, /Waiting for your friend/);
  assert.equal(game.calls.every(({ url }) => !url.startsWith("/api/game/")), true);
});

test("both finishing reveals scores and answer review and polls for the next round", async (t) => {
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
  assert.equal(game.timers.size, 1);
  const titleFocusCount = game.elements.get("match-results-title").focusCalls;
  const firstScoreCard = game.elements.get("match-scores").children[0];
  await game.poll();
  assert.equal(game.elements.get("match-results-title").focusCalls, titleFocusCount);
  assert.equal(game.elements.get("match-scores").children[0], firstScoreCard, "polling must not rebuild the results");
});

test("only the host selects a new list and both move to the new game after the guest is ready", async (t) => {
  const game = await start(t, { screen: "game", roomCode: "ABCD", initial: state({ status: "complete" }) });
  assert.equal(game.elements.get("rematch-host").hidden, false);
  assert.equal(game.elements.get("rematch-guest").hidden, true);
  game.elements.get("rematch-selection").value = "list:7";
  game.setState(state({ status: "complete", rematch: { host_ready: true, selection_name: "Weekly words" } }));
  await game.submit("rematch-host");
  assert.equal(game.calls[1].url, "/api/multiplayer/ABCD/rematch");
  assert.deepEqual(JSON.parse(game.calls[1].init.body), { list_id: 7 });
  assert.equal(game.elements.get("rematch-start").disabled, true);
  assert.match(game.elements.get("rematch-status").textContent, /Weekly words.*Waiting for your friend/);
  await game.submit("rematch-host");
  assert.equal(game.calls.length, 2);
  game.setState(state({ status: "complete", rematch: { host_ready: true, guest_ready: true, game_url: "/multiplayer/WXYZ/play" } }));
  await game.poll();
  assert.equal(game.location.pathname, "/multiplayer/WXYZ/play");
  assert.equal(game.timers.size, 0);
  game.events.dispatchEvent(new Event("pagehide"));
  assert.equal(game.calls.some(({ url }) => url.endsWith("/leave")), false);
});

test("the guest can click Play again before the host chooses and wait without another invite", async (t) => {
  const game = await start(t, { screen: "game", roomCode: "ABCD", initial: state({ status: "complete", isHost: false }) });
  assert.equal(game.elements.get("rematch-host").hidden, true);
  assert.equal(game.elements.get("rematch-guest").hidden, false);
  game.setState(state({ status: "complete", isHost: false, rematch: { guest_ready: true } }));
  await game.click("rematch-guest");
  assert.equal(game.calls[1].url, "/api/multiplayer/ABCD/play-again");
  assert.equal(game.elements.get("rematch-guest").disabled, true);
  assert.match(game.elements.get("rematch-status").textContent, /Waiting for the host/);
  game.setState(state({ status: "complete", isHost: false, rematch: { host_ready: true, guest_ready: true, game_url: "/multiplayer/WXYZ/play" } }));
  await game.poll();
  assert.equal(game.location.pathname, "/multiplayer/WXYZ/play");
  assert.equal(game.timers.size, 0);
});

test("a guest clicking Play again after the host is ready opens the next game immediately", async (t) => {
  const game = await start(t, { screen: "game", roomCode: "ABCD", initial: state({ status: "complete", isHost: false, rematch: { host_ready: true, selection_name: "Hard" } }) });
  game.setState(state({ status: "complete", isHost: false, rematch: { host_ready: true, guest_ready: true, game_url: "/multiplayer/WXYZ/play" } }));
  await game.click("rematch-guest");
  assert.equal(game.location.pathname, "/multiplayer/WXYZ/play");
});

test("failed rematch preparation preserves the selection and allows the host to try again", async (t) => {
  const game = await start(t, { screen: "game", roomCode: "ABCD", respond: (_url, _init, count) => count === 2
    ? Response.json({ error: "The dictionary service is unavailable." }, { status: 502 })
    : Response.json(state({ status: "complete" })) });
  game.elements.get("rematch-selection").value = "hard";
  await game.submit("rematch-host");
  assert.equal(game.elements.get("rematch-start").disabled, false);
  assert.equal(game.elements.get("rematch-selection").value, "hard");
  assert.match(game.elements.get("match-error").textContent, /dictionary service/);
  assert.equal(game.elements.get("match-results").hidden, false);
  await game.poll();
  assert.match(game.elements.get("rematch-status").textContent, /dictionary service/);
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
  assert.equal(game.timers.size, 1, "only the request deadline is active; polling is paused");
  assert.ok([...game.timers.values()][0].delay > 2000);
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

for (const screen of ["lobby", "game"]) {
  test(`the ${screen} returns the guest to the lobby when the host leaves`, async (t) => {
    const game = await start(t, { screen, roomCode: "ABCD", initial: state({ status: screen === "lobby" ? "waiting" : "playing", isHost: false }) });
    game.setState(state({ status: "host_left", isHost: false }));
    await game.poll();
    assert.equal(game.location.href, "/multiplayer?notice=host-left");
    assert.equal(game.timers.size, 0);
    if (screen === "game") {
      assert.equal(game.elements.get("match-play").hidden, true);
      assert.equal(game.elements.get("match-results").hidden, true);
      assert.equal(game.elements.get("match-answer").disabled, true);
    }
  });

  test(`closing or refreshing the host's ${screen} sends a request with a reconnection grace period`, async (t) => {
    const game = await start(t, { screen, roomCode: "ABCD", initial: state({ status: screen === "lobby" ? "waiting" : "playing" }) });
    game.events.dispatchEvent(new Event("pagehide"));
    const departure = game.calls.at(-1);
    assert.equal(departure.url, "/api/multiplayer/ABCD/leave");
    assert.equal(departure.init.keepalive, true);
    assert.deepEqual(JSON.parse(departure.init.body), { immediate: false });
    assert.equal(game.timers.size, 0);
    game.events.dispatchEvent(new Event("pageshow"));
    assert.equal(game.timers.size, 1);
  });

  test(`a guest leaving the ${screen} does not close the host's game`, async (t) => {
    const game = await start(t, { screen, roomCode: "ABCD", initial: state({ status: screen === "lobby" ? "waiting" : "playing", isHost: false }) });
    const count = game.calls.length;
    await game.click("leave-match");
    assert.equal(game.location.href, "/multiplayer");
    game.events.dispatchEvent(new Event("pagehide"));
    assert.equal(game.calls.length, count);
  });

  test(`the host can explicitly leave the ${screen} without waiting for a timeout`, async (t) => {
    const game = await start(t, { screen, roomCode: "ABCD", initial: state({ status: screen === "lobby" ? "waiting" : "playing" }) });
    game.setState(state({ status: "host_left" }));
    await game.click("leave-match");
    const departure = game.calls.at(-1);
    assert.equal(departure.url, "/api/multiplayer/ABCD/leave");
    assert.deepEqual(JSON.parse(departure.init.body), { immediate: true });
    assert.equal(game.location.href, "/multiplayer");
    assert.equal(game.timers.size, 0);
  });
}

test("Home and the brand link notify that the host is leaving immediately", async (t) => {
  const game = await start(t, { screen: "game", roomCode: "ABCD", initial: state() });
  for (const id of ["multiplayer-home", "multiplayer-brand"]) {
    await game.click(id);
    assert.equal(game.calls.at(-1).url, "/api/multiplayer/ABCD/leave");
    assert.equal(game.calls.at(-1).init.keepalive, true);
    assert.deepEqual(JSON.parse(game.calls.at(-1).init.body), { immediate: true });
  }
  const count = game.calls.length;
  game.elements.get("multiplayer-home").dispatchEvent(Object.assign(new Event("click"), { button: 0, ctrlKey: true }));
  assert.equal(game.calls.length, count, "opening Home in another tab should keep this game open");
});

test("a closed invite returns to the two-player page with the host-left message", async (t) => {
  const game = await start(t, { roomCode: "ABCD", respond: () => Response.json({ error: "The host left.", reason: "host_left" }, { status: 410 }) });
  assert.equal(game.location.href, "/multiplayer?notice=host-left");
  assert.equal(game.timers.size, 0);
});

test("a rejected answer after the host leaves returns the guest to the lobby", async (t) => {
  const game = await start(t, { screen: "game", roomCode: "ABCD", respond: (_url, _init, count) => count === 1
    ? Response.json(state({ isHost: false }))
    : Response.json({ error: "The host left.", reason: "host_left" }, { status: 410 }) });
  game.elements.get("match-answer").value = "apple";
  await game.submit("match-answer-form");
  assert.equal(game.location.href, "/multiplayer?notice=host-left");
  assert.equal(game.timers.size, 0);
});
