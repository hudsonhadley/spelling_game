"""Missed-word history belongs to one account and never reveals an active match."""

import json
import re
import tempfile
import unittest
from html import unescape
from pathlib import Path
from urllib.parse import parse_qs, urlsplit

from spelling_game import create_app
from spelling_game.db import game_database
from spelling_game.routes.auth import _accounts


class MissedWordTests(unittest.TestCase):
    def setUp(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        root = Path(directory.name)

        class Config:
            TESTING = True
            SECRET_KEY = "history-test-key"
            AUTH_DATABASE = str(root / "accounts.sqlite3")
            GAME_DATABASE = str(root / "game.sqlite3")

        self.config = Config
        self.app = create_app(Config)
        self.clients = [self.app.test_client(), self.app.test_client()]
        with self.app.app_context(), _accounts() as db:
            self.user_ids = [db.execute(
                "INSERT INTO users (username, email, password_hash) VALUES (?, ?, 'unused')",
                (f"Player {index}", f"player{index}@example.com"),
            ).lastrowid for index in range(2)]
        self.tokens = []
        for client, user_id in zip(self.clients, self.user_ids):
            with client.session_transaction() as session:
                session["user_id"] = user_id
            html = client.get("/game").get_data(as_text=True)
            self.tokens.append(re.search(r'name="csrf-token" content="([^"]+)"', html).group(1))
        self.words = []
        with self.app.app_context(), game_database() as db:
            self.list_id = db.execute("INSERT INTO word_lists (name) VALUES ('History words')").lastrowid
            for position, spelling in enumerate(["testapple", "testbanana", "testcandle"]):
                word_id = db.execute("""
                    INSERT INTO words (spelling, definition, recording_audio, recording_mimetype)
                    VALUES (?, 'A definition', ?, 'audio/mpeg')
                """, (spelling, b"audio")).lastrowid
                self.words.append({"id": word_id, "spelling": spelling})
                db.execute("INSERT INTO word_list_words VALUES (?, ?, ?)", (self.list_id, word_id, position))

    def post(self, path, data, player=0):
        return self.clients[player].post(path, json=data, headers={"X-CSRFToken": self.tokens[player]})

    def history(self, player=0):
        response = self.clients[player].get("/api/game/missed-words")
        self.assertEqual(response.status_code, 200)
        self.assertEqual(response.headers["Cache-Control"], "no-store")
        return response.get_json()["words"]

    def test_wrong_guesses_and_reveals_persist_but_correct_guesses_do_not(self):
        self.assertEqual(self.history(), [])
        self.assertEqual(self.post("/api/game/answer", {"id": self.words[0]["id"], "answer": " TESTAPPLE "}).status_code, 200)
        self.assertEqual(self.history(), [])
        response = self.post("/api/game/answer", {"id": self.words[0]["id"], "answer": "wrong"})
        self.assertEqual(response.get_json(), {"correct": False, "word": None})
        self.post("/api/game/reveal", {"id": self.words[1]["id"]})
        self.post("/api/game/answer", {"id": self.words[0]["id"], "answer": "testapple"})
        self.assertEqual(self.history(), ["testbanana", "testapple"])
        self.post("/api/game/answer", {"id": self.words[0]["id"], "answer": "wrong again"})
        self.assertEqual(self.history(), ["testapple", "testbanana"])

    def test_only_the_latest_25_distinct_words_are_retained_in_recency_order(self):
        extra = []
        with self.app.app_context(), game_database() as db:
            for index in range(30):
                spelling = "historyword" + chr(97 + index // 26) + chr(97 + index % 26)
                word_id = db.execute("""
                    INSERT INTO words (spelling, definition, recording_audio, recording_mimetype)
                    VALUES (?, 'A definition', ?, 'audio/mpeg')
                """, (spelling, b"audio")).lastrowid
                extra.append({"id": word_id, "spelling": spelling})
                db.execute("INSERT INTO word_list_words VALUES (?, ?, ?)",
                           (self.list_id, word_id, len(self.words) + index))
        for word in extra:
            self.assertEqual(self.post("/api/game/answer", {"id": word["id"], "answer": "wrong"}).status_code, 200)
        self.assertEqual(self.history(), [word["spelling"] for word in reversed(extra[5:])])
        self.post("/api/game/answer", {"id": extra[10]["id"], "answer": "still wrong"})
        expected = [extra[10]["spelling"]] + [word["spelling"] for word in reversed(extra[5:]) if word != extra[10]]
        self.assertEqual(self.history(), expected)
        with self.app.app_context(), game_database() as db:
            self.assertEqual(db.execute("SELECT COUNT(*) FROM missed_word_history").fetchone()[0], 25)
        seen = []
        for _ in range(25):
            response = self.clients[0].get("/api/game/word", query_string={"practice": "missed", "exclude": ",".join(map(str, seen))})
            self.assertEqual(response.status_code, 200)
            prompt = response.get_json()
            self.assertEqual(prompt["available"], 25)
            self.assertNotIn(prompt["id"], seen)
            seen.append(prompt["id"])
        self.assertCountEqual(seen, [word["id"] for word in extra[5:]])
        self.assertIn("Recent missed words (25 words)", self.clients[0].get("/").get_data(as_text=True))

    def test_history_is_private_and_invalid_submissions_add_nothing(self):
        self.assertEqual(self.app.test_client().get("/api/game/missed-words").status_code, 401)
        self.post("/api/game/reveal", {"id": self.words[0]["id"]})
        self.assertEqual(self.history(1), [])
        response = self.clients[1].get("/api/game/missed-words", query_string={"user_id": self.user_ids[0]})
        self.assertEqual(response.get_json()["words"], [])
        for payload in [{"id": self.words[0]["id"], "answer": "x" * 101}, {"id": "bad", "answer": "wrong"}]:
            self.assertEqual(self.post("/api/game/answer", payload, 1).status_code, 400)
        self.assertEqual(self.post("/api/game/reveal", {"id": 999999}, 1).status_code, 404)
        self.assertEqual(self.clients[1].post("/api/game/answer", json={"id": self.words[0]["id"], "answer": "wrong"}).status_code, 400)
        self.assertEqual(self.history(1), [])
        home = self.clients[0].get("/").get_data(as_text=True)
        self.assertIn("View recent missed words", home)
        self.assertNotIn('id="correct"', home)
        self.assertNotIn('id="accuracy"', home)

    def test_history_survives_restart_and_is_available_in_another_browser(self):
        self.post("/api/game/reveal", {"id": self.words[0]["id"]})
        restarted = create_app(self.config).test_client()
        with restarted.session_transaction() as session:
            session["user_id"] = self.user_ids[0]
        self.assertEqual(restarted.get("/api/game/missed-words").get_json()["words"], ["testapple"])

    def test_home_contains_a_native_history_control_and_saved_words_without_fetching(self):
        self.post("/api/game/reveal", {"id": self.words[0]["id"]})
        home = self.clients[0].get("/").get_data(as_text=True)
        self.assertIn('<details id="missed-history"', home)
        self.assertIn('<summary id="show-missed-words"', home)
        history_list = re.search(r'<ol id="missed-history-list"([^>]*)>(.*?)</ol>', home, re.S)
        self.assertNotIn("hidden", history_list.group(1))
        self.assertIn('<li class="list-group-item text-break">testapple</li>', history_list.group(2))
        other_home = self.clients[1].get("/").get_data(as_text=True)
        self.assertNotIn("testapple", other_home)
        self.assertIn("No missed words saved yet", other_home)
        anonymous = self.app.test_client().get("/").get_data(as_text=True)
        self.assertNotIn("testapple", anonymous)
        self.assertIn("Log in to see the words saved to your account", anonymous)

    def test_only_clean_answers_in_missed_practice_remove_words_from_the_current_account(self):
        for player in [0, 1]:
            for word in self.words:
                self.post("/api/game/reveal", {"id": word["id"]}, player)
        # Ordinary solo practice cannot clear a saved miss.
        self.post("/api/game/answer", {"id": self.words[0]["id"], "answer": "testapple"})
        self.assertEqual(len(self.history()), 3)
        response = self.post("/api/game/answer", {
            "id": self.words[0]["id"], "answer": "TESTAPPLE", "practice": "missed",
            "had_mistake": False, "user_id": self.user_ids[1],
        })
        self.assertTrue(response.get_json()["correct"])
        self.assertEqual(self.history(), ["testcandle", "testbanana"])
        self.assertEqual(self.history(1), ["testcandle", "testbanana", "testapple"])
        # A miss and a reveal stay saved through both the correction and later review.
        self.post("/api/game/answer", {
            "id": self.words[1]["id"], "answer": "wrong", "practice": "missed", "had_mistake": False,
        })
        for _ in range(2):
            self.post("/api/game/answer", {
                "id": self.words[1]["id"], "answer": "testbanana", "practice": "missed", "had_mistake": True,
            })
        self.post("/api/game/reveal", {"id": self.words[2]["id"]})
        self.post("/api/game/answer", {
            "id": self.words[2]["id"], "answer": "testcandle", "practice": "missed", "had_mistake": True,
        })
        self.assertCountEqual(self.history(), ["testbanana", "testcandle"])
        # The next practice set can clear the words when answered without mistakes.
        for word in self.words[1:]:
            self.post("/api/game/answer", {
                "id": word["id"], "answer": word["spelling"], "practice": "missed", "had_mistake": False,
            })
        self.assertEqual(self.history(), [])
        self.assertEqual(self.clients[0].get("/game?practice=missed").location, "/")

    def test_missed_practice_bypasses_the_old_cached_round_helper(self):
        self.post("/api/game/reveal", {"id": self.words[0]["id"]})
        response = self.clients[0].get("/game?practice=missed")
        self.assertEqual(response.status_code, 200)
        self.assertEqual(response.headers["Cache-Control"], "no-store")
        html = response.get_data(as_text=True)
        import_map = re.search(r'<script type="importmap">(.*?)</script>', html, re.S)
        entry_script = re.search(r'<script type="module" src="([^"]+)"', html)
        self.assertLess(import_map.start(), entry_script.start())
        helper_url = json.loads(import_map.group(1))["imports"]["/static/dist/practice-round.js"]
        self.assertEqual(urlsplit(helper_url).path, "/static/dist/practice-round.js")
        self.assertTrue(parse_qs(urlsplit(helper_url).query)["v"][0])

        # Use test assets so this check also works before the first npm build.
        with tempfile.TemporaryDirectory() as directory:
            self.app.static_folder = directory
            output = Path(directory) / "dist"
            output.mkdir()
            for filename in ("game.js", "practice-round.js"):
                (output / filename).write_text("export const build = 'current';", encoding="utf-8")
            for url in (unescape(entry_script.group(1)), helper_url):
                with self.clients[0].get(url) as asset:
                    self.assertEqual(asset.status_code, 200)
                    self.assertIn(b"'current'", asset.data)
                    self.assertEqual(asset.headers["Cache-Control"], "no-store")

    def test_invalid_missed_practice_answers_cannot_change_history(self):
        self.post("/api/game/reveal", {"id": self.words[0]["id"]})
        for extra in ({"practice": "unknown"}, {"practice": "missed"},
                      {"practice": "missed", "had_mistake": "false"}):
            response = self.post("/api/game/answer", {
                "id": self.words[0]["id"], "answer": "testapple", **extra,
            })
            self.assertEqual(response.status_code, 400)
            self.assertEqual(self.history(), ["testapple"])

    def test_personal_practice_uses_only_own_misses_and_updates_without_creating_global_lists(self):
        for word in self.words[:2]:
            self.post("/api/game/answer", {"id": word["id"], "answer": "wrong"})
        self.post("/api/game/answer", {"id": self.words[2]["id"], "answer": "wrong"}, 1)
        home = self.clients[0].get("/").get_data(as_text=True)
        self.assertRegex(home, r'<option id="missed-practice-option" value="missed"\s*>Recent missed words \(2 words\)</option>')
        self.assertIn('href="/play?selection=missed"', home)
        self.assertEqual(self.clients[0].get("/play?selection=missed").location, "/game?practice=missed")
        self.assertEqual(self.clients[0].get("/game?practice=missed").status_code, 200)
        seen = []
        for _ in range(2):
            response = self.clients[0].get("/api/game/word", query_string={
                "practice": "missed", "exclude": ",".join(map(str, seen)), "user_id": self.user_ids[1],
            })
            self.assertEqual(response.status_code, 200)
            self.assertEqual(response.headers["Cache-Control"], "no-store")
            prompt = response.get_json()
            self.assertEqual(prompt["available"], 2)
            self.assertEqual(prompt["list_name"], "Recent missed words")
            self.assertNotIn("word", prompt)
            self.assertNotIn("spelling", prompt)
            self.assertNotIn(prompt["id"], seen)
            seen.append(prompt["id"])
            self.assertEqual(self.clients[0].get(prompt["audio_url"]).data, b"audio")
        self.assertCountEqual(seen, [word["id"] for word in self.words[:2]])
        params = {"practice": "missed", "exclude": ",".join(map(str, seen))}
        self.assertTrue(self.clients[0].get("/api/game/word", query_string=params).get_json()["done"])
        self.post("/api/game/answer", {"id": self.words[2]["id"], "answer": "wrong"})
        updated = self.clients[0].get("/api/game/word", query_string=params).get_json()
        self.assertEqual(updated["id"], self.words[2]["id"])
        self.assertEqual(updated["available"], 3)
        with self.app.app_context(), game_database() as db:
            self.assertEqual(db.execute("SELECT COUNT(*) FROM word_lists").fetchone()[0], 1)

    def test_empty_practice_is_disabled_and_blocked_until_the_accounts_first_miss(self):
        # Another player's misses must not unlock this player's personal practice.
        self.post("/api/game/reveal", {"id": self.words[0]["id"]}, 1)
        for path in ("/play?selection=missed", "/game?practice=missed"):
            response = self.clients[0].get(path)
            self.assertEqual(response.status_code, 302)
            self.assertEqual(response.location, "/")
            home = self.clients[0].get(response.location).get_data(as_text=True)
            self.assertIn("No missed words yet. Play another list", home)
            self.assertIn('<option id="missed-practice-option" value="missed" disabled>Recent missed words (0 words)</option>', home)
            self.assertNotIn('id="spelling-input"', home)
        self.post("/api/game/answer", {"id": self.words[1]["id"], "answer": "wrong"})
        home = self.clients[0].get("/").get_data(as_text=True)
        self.assertRegex(home, r'<option id="missed-practice-option" value="missed"\s*>Recent missed words \(1 word\)</option>')
        self.assertEqual(self.clients[0].get("/play?selection=missed").location, "/game?practice=missed")
        self.assertEqual(self.clients[0].get("/game?practice=missed").status_code, 200)

    def test_empty_personal_practice_and_login_redirects_keep_the_selected_mode(self):
        response = self.clients[0].get("/api/game/word?practice=missed")
        self.assertEqual(response.status_code, 200)
        self.assertEqual(response.get_json()["available"], 0)
        self.assertTrue(response.get_json()["done"])
        for query in ({"practice": "unknown"}, {"practice": ""}, {"practice": "missed", "list_id": self.list_id}):
            self.assertEqual(self.clients[0].get("/api/game/word", query_string=query).status_code, 400)
            self.assertEqual(self.clients[0].get("/game", query_string=query).status_code, 400)
        anonymous = self.app.test_client()
        self.assertEqual(anonymous.get("/api/game/word?practice=missed").status_code, 401)
        for path in ("/play?selection=missed", "/game?practice=missed"):
            response = anonymous.get(path)
            self.assertEqual(response.status_code, 302)
            self.assertEqual(parse_qs(urlsplit(response.location).query)["next"], ["/game?practice=missed"])

    def test_multiplayer_misses_are_published_for_both_accounts_only_after_both_finish(self):
        response = self.post("/api/multiplayer", {"list_id": self.list_id})
        self.assertEqual(response.status_code, 201)
        code = response.get_json()["code"]
        self.post(f"/api/multiplayer/{code}/join", {}, 1)
        with self.app.app_context(), game_database() as db:
            order = [row[0] for row in db.execute(
                "SELECT spelling FROM multiplayer_words WHERE code = ? ORDER BY position", (code,),
            )]
        for position, answer in enumerate(["wrong", "", order[2]]):
            self.post(f"/api/multiplayer/{code}/answer", {"position": position, "answer": answer})
        self.assertEqual(self.history(), [])
        self.assertTrue(self.clients[0].get("/api/game/word?practice=missed").get_json()["done"])
        for position, answer in enumerate(["wrong", order[1], "wrong"]):
            response = self.post(f"/api/multiplayer/{code}/answer", {"position": position, "answer": answer}, 1)
            if position < 2:
                self.assertEqual(self.history(), [])
                self.assertEqual(self.history(1), [])
        self.assertEqual(response.get_json()["status"], "complete")
        self.assertEqual(self.history(), [order[1], order[0]])
        self.assertEqual(self.clients[0].get("/api/game/word?practice=missed").get_json()["available"], 2)
        self.assertEqual(self.history(1), [order[2], order[0]])
        # Reopening or retrying a finished match must not move old misses ahead of newer ones.
        newest = next(word for word in self.words if word["spelling"] == order[2])
        self.post("/api/game/answer", {"id": newest["id"], "answer": "wrong"})
        self.post(f"/api/multiplayer/{code}/answer", {"position": 2, "answer": order[2]})
        self.clients[0].get(f"/api/multiplayer/{code}")
        self.assertEqual(self.history(), [order[2], order[1], order[0]])


if __name__ == "__main__":
    unittest.main()
