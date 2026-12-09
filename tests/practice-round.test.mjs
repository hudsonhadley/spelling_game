import assert from "node:assert/strict";
import test from "node:test";
import { PracticeRound } from "../src/spelling_game/static/dist/practice-round.js";

test("a set is capped at eight distinct words and requires every word to be correct", () => {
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

test("a missed word waits until all fresh words have been practiced", () => {
  const round = new PracticeRound(8);
  const missed = { id: 1, definitions: ["A saved prompt"] };
  round.add(missed);
  round.recordAttempt(missed, false);
  round.recordAttempt(missed, false);
  round.recordAttempt(missed, true, "apple");
  assert.equal(round.score, 0);
  assert.equal(round.hasPendingReview(missed.id), true);
  assert.equal(round.takeReview(), null);
  for (let id = 2; id <= 8; id += 1) {
    const prompt = { id };
    round.add(prompt);
    round.recordAttempt(prompt, true, `word${id}`);
    if (id < 8) assert.equal(round.takeReview(), null);
  }
  assert.equal(round.takeReview(), missed);
  round.recordAttempt(missed, true, "apple");
  assert.deepEqual(round.askedIds, [1, 2, 3, 4, 5, 6, 7, 8]);
  assert.equal(round.score, 8);
  assert.deepEqual(round.missedWords, ["apple"]);
  assert.equal(round.complete, true);
});

test("correcting mistakes on the same turn preserves exactly one review until a clean later turn", () => {
  const round = new PracticeRound(1);
  const prompt = { id: 1 };
  round.add(prompt);
  for (let turn = 0; turn < 3; turn += 1) {
    round.recordAttempt(prompt, false);
    round.recordAttempt(prompt, false);
    round.recordAttempt(prompt, true, "apple");
    assert.equal(round.score, 0);
    assert.equal(round.complete, false);
    assert.equal(round.takeReview(), prompt);
    assert.equal(round.takeReview(), null);
  }
  round.recordAttempt(prompt, true, "apple");
  assert.equal(round.score, 1);
  assert.equal(round.complete, true);
  assert.deepEqual(round.missedWords, ["apple"]);
});

test("the last word can be missed or revealed repeatedly and must eventually be spelled correctly", () => {
  const round = new PracticeRound(8);
  round.setAvailable(1);
  const prompt = { id: 42 };
  round.add(prompt);
  round.recordAttempt(prompt, false, "apple");
  for (let attempt = 0; attempt < 5; attempt += 1) {
    assert.equal(round.complete, false);
    assert.equal(round.score, 0);
    assert.equal(round.takeReview(), prompt);
    round.recordAttempt(prompt, false);
  }
  assert.equal(round.takeReview(), prompt);
  round.recordAttempt(prompt, true, "apple");
  assert.equal(round.complete, true);
  assert.equal(round.score, 1);
  assert.deepEqual(round.missedWords, ["apple"]);
  assert.equal(round.takeReview(), null);
});

test("revealing an already missed word remembers its spelling without scheduling a second retry", () => {
  const round = new PracticeRound(1);
  const prompt = { id: 1 };
  round.add(prompt);
  round.recordAttempt(prompt, false);
  round.rememberSpelling(prompt.id, "apple");
  assert.equal(round.score, 0);
  assert.equal(round.takeReview(), prompt);
  assert.equal(round.takeReview(), null);
  round.recordAttempt(prompt, true, "apple");
  assert.deepEqual(round.missedWords, ["apple"]);
  assert.equal(round.complete, true);
});

test("failed reviews go behind the other pending reviews", () => {
  const round = new PracticeRound(3);
  const prompts = [1, 2, 3].map((id) => ({ id }));
  for (const prompt of prompts) {
    round.add(prompt);
    round.recordAttempt(prompt, false, `word${prompt.id}`);
  }
  assert.equal(round.takeReview(), prompts[0]);
  round.recordAttempt(prompts[0], false);
  for (const prompt of [prompts[1], prompts[2], prompts[0]]) {
    assert.equal(round.complete, false);
    assert.equal(round.takeReview(), prompt);
    round.recordAttempt(prompt, true, `word${prompt.id}`);
  }
  assert.equal(round.complete, true);
  assert.deepEqual(round.missedWords, ["word1", "word2", "word3"]);
});

test("running out of usable new words still requires pending reviews", () => {
  const round = new PracticeRound(8);
  const prompt = { id: 1 };
  round.add(prompt);
  round.recordAttempt(prompt, false);
  round.endNewWords();
  assert.equal(round.total, 1);
  assert.equal(round.complete, false);
  assert.equal(round.takeReview(), prompt);
  round.recordAttempt(prompt, true, "apple");
  assert.equal(round.complete, true);

  const empty = new PracticeRound(8);
  empty.endNewWords();
  assert.equal(empty.total, 0);
  assert.equal(empty.complete, false);
});
