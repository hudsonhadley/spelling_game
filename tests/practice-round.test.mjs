import assert from "node:assert/strict";
import test from "node:test";
import { PracticeRound } from "../src/spelling_game/static/dist/practice-round.js";

test("a perfect set is capped at eight distinct words and counts each first try", () => {
  const round = new PracticeRound(8);
  round.setAvailable(30);
  for (let id = 1; id <= 8; id += 1) {
    const prompt = { id };
    round.add(prompt);
    assert.equal(round.complete, false);
    round.recordAttempt(prompt, true, `word${id}`);
    assert.equal(round.complete, id === 8);
  }
  assert.equal(round.total, 8);
  assert.equal(round.score, 8);
  assert.deepEqual(round.missedWords, []);
});

test("a corrected miss is saved once while the set continues through fresh words", () => {
  const round = new PracticeRound(8);
  const missed = { id: 1, definitions: ["A saved prompt"] };
  round.add(missed);
  round.recordAttempt(missed, false);
  round.recordAttempt(missed, false);
  round.recordAttempt(missed, true, "apple");
  assert.equal(round.score, 0);
  assert.equal(round.hasMissed(missed.id), true);
  for (let id = 2; id <= 8; id += 1) {
    const prompt = { id };
    round.add(prompt);
    round.recordAttempt(prompt, true, `word${id}`);
    assert.equal(round.complete, id === 8);
  }
  assert.deepEqual(round.askedIds, [1, 2, 3, 4, 5, 6, 7, 8]);
  assert.equal(round.score, 7);
  assert.deepEqual(round.missedWords, ["apple"]);
  assert.equal(round.complete, true);
});

test("a wrong guess stays unresolved until corrected, then finishes without another turn", () => {
  const round = new PracticeRound(1);
  const prompt = { id: 1 };
  round.add(prompt);
  round.recordAttempt(prompt, false);
  round.recordAttempt(prompt, false);
  assert.equal(round.complete, false);
  assert.equal(round.hasMissed(prompt.id), true);
  round.recordAttempt(prompt, true, "apple");
  assert.equal(round.score, 0);
  assert.equal(round.complete, true);
  assert.deepEqual(round.missedWords, ["apple"]);
});

test("revealing the last word finishes a set even when no words were correct", () => {
  const round = new PracticeRound(8);
  round.setAvailable(1);
  const prompt = { id: 42 };
  round.add(prompt);
  round.recordReveal(prompt, "apple");
  assert.equal(round.complete, true);
  assert.equal(round.score, 0);
  assert.deepEqual(round.missedWords, ["apple"]);
});

test("revealing an already missed word keeps one saved spelling", () => {
  const round = new PracticeRound(1);
  const prompt = { id: 1 };
  round.add(prompt);
  round.recordAttempt(prompt, false);
  round.recordReveal(prompt, "apple");
  assert.equal(round.score, 0);
  assert.deepEqual(round.missedWords, ["apple"]);
  assert.equal(round.complete, true);
});

test("completed words cannot change the score or duplicate misses through repeated events", () => {
  const round = new PracticeRound(3);
  const prompts = [1, 2, 3].map((id) => ({ id }));
  for (const prompt of prompts) {
    round.add(prompt);
    if (prompt.id === 1) round.recordAttempt(prompt, true, "word1");
    else round.recordReveal(prompt, `word${prompt.id}`);
  }
  round.recordAttempt(prompts[0], false);
  round.recordReveal(prompts[0], "word1");
  for (const prompt of prompts) {
    round.recordAttempt(prompt, true, `word${prompt.id}`);
  }
  assert.equal(round.complete, true);
  assert.equal(round.score, 1);
  assert.deepEqual(round.missedWords, ["word2", "word3"]);
});

test("running out of usable words uses the actual set size and keeps unresolved words open", () => {
  const round = new PracticeRound(8);
  const prompt = { id: 1 };
  round.add(prompt);
  round.recordAttempt(prompt, false);
  round.endNewWords();
  assert.equal(round.total, 1);
  assert.equal(round.complete, false);
  round.recordAttempt(prompt, true, "apple");
  assert.equal(round.complete, true);

  const empty = new PracticeRound(8);
  empty.endNewWords();
  assert.equal(empty.total, 0);
  assert.equal(empty.complete, false);
});
