"""Named lists use temporary databases and mocked dictionary/audio requests."""

import json
import re
import sqlite3
import tempfile
import unittest
from contextlib import closing
from html import unescape
from pathlib import Path
from unittest.mock import patch

from flask import current_app, url_for

from spelling_game import create_app, dictionary
from spelling_game.db import game_database, init_game_database
from spelling_game.routes.auth import _accounts


class WordListTests(unittest.TestCase):
    def setUp(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        root = Path(directory.name)

        class Config:
            TESTING = True
            SECRET_KEY = "list-test-key"
            AUTH_DATABASE = str(root / "accounts.sqlite3")
            GAME_DATABASE = str(root / "game.sqlite3")
            MW_API_KEY = "test-dictionary-key"

        self.app = create_app(Config)
        self.client = self.app.test_client()
        with self.app.app_context(), _accounts() as db:
            self.admin_id = db.execute(
                "INSERT INTO users (username, email, password_hash, role) VALUES (?, ?, ?, ?)",
                ("Admin", "admin@example.com", "not-used", "admin"),
            ).lastrowid
            self.player_id = db.execute(
                "INSERT INTO users (username, email, password_hash, role) VALUES (?, ?, ?, ?)",
                ("Player", "player@example.com", "not-used", "player"),
            ).lastrowid
            self.other_id = db.execute(
                "INSERT INTO users (username, email, password_hash, role) VALUES (?, ?, ?, ?)",
                ("Other", "other@example.com", "not-used", "player"),
            ).lastrowid
        self.login(self.admin_id)
        html = self.client.get("/words").get_data(as_text=True)
        self.token = re.search(r'name="csrf-token" content="([^"]+)"', html).group(1)

        def lookup(word):
            # The concurrent workers must have a Flask application context.
            self.assertEqual(current_app.config["MW_API_KEY"], "test-dictionary-key")
            return {"definitions": [f"Definition of {word}"], "part_of_speech": "noun", "audio": word.replace("-", "") + "01"}

        lookup_patch = patch("spelling_game.dictionary.lookup", side_effect=lookup)
        audio_patch = patch("spelling_game.dictionary.fetch_audio", return_value=b"ID3-test-pronunciation")
        self.lookup = lookup_patch.start()
        self.audio = audio_patch.start()
        self.addCleanup(lookup_patch.stop)
        self.addCleanup(audio_patch.stop)

    def login(self, user_id):
        with self.client.session_transaction() as session:
            session.clear()
            if user_id is not None:
                session["user_id"] = user_id

    def create_list(self, name="Week one", words="butterfly, calendar\nfriend"):
        return self.client.post("/api/word-lists", json={"name": name, "words": words},
                                headers={"X-CSRFToken": self.token})

    def use_account(self, user_id):
        self.login(user_id)
        html = self.client.get("/word-lists").get_data(as_text=True)
        self.token = re.search(r'name="csrf-token" content="([^"]+)"', html).group(1)

    def update_list(self, list_id, name, words, **extra):
        return self.client.put(f"/api/word-lists/{list_id}", json={"name": name, "words": words, **extra},
                               headers={"X-CSRFToken": self.token})

    def delete_list(self, list_id):
        return self.client.delete(f"/api/word-lists/{list_id}", headers={"X-CSRFToken": self.token})

    def delete_word(self, word_id):
        return self.client.delete(f"/api/words/{word_id}", headers={"X-CSRFToken": self.token})

    def saved_list(self, list_id):
        with self.app.app_context(), game_database() as db:
            selected = dict(db.execute("SELECT * FROM word_lists WHERE id = ?", (list_id,)).fetchone())
            members = [dict(row) for row in db.execute("""
                SELECT words.*, members.position FROM words
                JOIN word_list_words AS members ON members.word_id = words.id
                WHERE members.list_id = ? ORDER BY members.position
            """, (list_id,))]
        return selected, members

    def counts(self):
        with self.app.app_context(), game_database() as db:
            return tuple(db.execute(f"SELECT count(*) FROM {table}").fetchone()[0]
                         for table in ("words", "word_lists", "word_list_words"))

    def test_bulk_create_normalizes_deduplicates_and_saves_audio_together(self):
        before = self.counts()[0]
        response = self.create_list("  Week   one  ", " Butterfly, calendar\nFRIEND; butterfly ")
        self.assertEqual(response.status_code, 201)
        result = response.get_json()
        self.assertEqual(result["name"], "Week one")
        self.assertEqual(result["word_count"], 3)
        self.assertEqual(self.counts(), (before + 1, 1, 3))
        self.assertEqual(self.lookup.call_count, 3)
        self.assertEqual(self.audio.call_count, 3)
        with self.app.app_context(), game_database() as db:
            members = db.execute("""
                SELECT words.* FROM words JOIN word_list_words AS members ON members.word_id = words.id
                WHERE members.list_id = ? ORDER BY members.position
            """, (result["id"],)).fetchall()
        self.assertEqual([row["spelling"] for row in members], ["butterfly", "calendar", "friend"])
        self.assertIsNone(members[0]["difficulty"])
        self.assertEqual(members[1]["difficulty"], "medium")
        for row in members:
            self.assertEqual(row["recording_audio"], b"ID3-test-pronunciation")
            audio = self.client.get(f'/api/words/{row["id"]}/audio')
            self.assertEqual(audio.status_code, 200)
            self.assertEqual(audio.mimetype, "audio/mpeg")
            self.assertEqual(audio.data, b"ID3-test-pronunciation")
        self.assertEqual(self.lookup.call_count, 3, "playing stored audio should not need more lookups")

    def test_named_lists_appear_for_players_and_only_quiz_their_own_members(self):
        result = self.create_list("Science & Nature", ["butterfly", "forest"]).get_json()
        self.login(self.player_id)
        home = self.client.get("/").get_data(as_text=True)
        self.assertIn('id="practice-list" name="selection"', home)
        self.assertIn("Science &amp; Nature (2 words)", home)
        self.assertNotIn("Preview role", home)
        self.assertEqual(self.client.get(f'/play?selection=list:{result["id"]}').location,
                         f'/game?list_id={result["id"]}')
        self.assertEqual(self.client.get(f'/game?list_id={result["id"]}').status_code, 200)
        self.assertEqual(self.client.get("/api/word-lists").get_json()["lists"], [result])

        excluded = []
        for _ in range(2):
            response = self.client.get("/api/game/word", query_string={"list_id": result["id"], "exclude": ",".join(map(str, excluded))})
            self.assertEqual(response.status_code, 200)
            prompt = response.get_json()
            self.assertEqual(prompt["list_name"], "Science & Nature")
            self.assertEqual(prompt["available"], 2)
            self.assertNotIn(prompt["id"], excluded)
            self.assertNotIn("word", prompt)
            self.assertNotIn("spelling", prompt)
            self.assertNotIn("test-dictionary-key", response.get_data(as_text=True))
            excluded.append(prompt["id"])
        done = self.client.get("/api/game/word", query_string={"list_id": result["id"], "exclude": ",".join(map(str, excluded))}).get_json()
        self.assertTrue(done["done"])
        self.assertEqual(self.lookup.call_count, 2, "list practice should use the saved definitions and audio")
        with self.app.app_context(), game_database() as db:
            actual = [row[0] for row in db.execute("SELECT spelling FROM words WHERE id IN (?, ?)", excluded)]
        self.assertCountEqual(actual, ["butterfly", "forest"])

    def test_play_menu_starts_difficulties_and_preserves_selection_through_login(self):
        home = self.client.get("/").get_data(as_text=True)
        self.assertIn('action="/play"', home)
        self.assertNotIn('id="difficulty-title"', home)
        self.assertNotIn("Practice list", home)
        for difficulty in ("easy", "medium", "hard"):
            self.assertIn(f'<option value="{difficulty}">{difficulty.title()}</option>', home)
            destination = f"/game?difficulty={difficulty}"
            response = self.client.get("/play", query_string={"selection": difficulty})
            self.assertEqual(response.location, destination)
            self.assertEqual(self.client.get(destination).status_code, 200)
        for selection in ("", "unknown", "list:", "list:0", "list:bad"):
            self.assertEqual(self.client.get("/play", query_string={"selection": selection}).status_code, 400)
        self.assertEqual(self.client.get("/play?selection=list:9999").status_code, 404)
        selected_list = self.create_list("Weekly challenge", ["butterfly"]).get_json()
        self.login(None)
        for selection, destination in [("hard", "/game?difficulty=hard"),
                                       (f'list:{selected_list["id"]}', f'/game?list_id={selected_list["id"]}')]:
            response = self.client.get("/play", query_string={"selection": selection})
            self.assertEqual(response.status_code, 302)
            with self.app.test_request_context():
                self.assertEqual(response.location, url_for("auth.login", next=destination))

    def test_personal_lists_only_appear_for_their_owner_and_admin_lists_stay_shared(self):
        shared = self.create_list("Shared challenge", ["forest"]).get_json()
        self.use_account(self.player_id)
        private = self.create_list("Private challenge", ["quasar", "forest"]).get_json()
        selected, members = self.saved_list(private["id"])
        self.assertEqual(selected["is_shared"], 0)
        self.assertEqual(self.saved_list(shared["id"])[0]["is_shared"], 1)
        for path in ("/", "/multiplayer", "/word-lists"):
            self.assertIn("Private challenge", self.client.get(path).get_data(as_text=True))
        self.assertCountEqual(self.client.get("/api/word-lists").get_json()["lists"], [private, shared])
        prompt = self.client.get("/api/game/word", query_string={"list_id": private["id"]}).get_json()
        self.assertIn(prompt["id"], [word["id"] for word in members])
        self.assertEqual(prompt["available"], 2)
        for account in (self.other_id, self.admin_id):
            self.use_account(account)
            for path in ("/", "/multiplayer", "/word-lists"):
                response = self.client.get(path)
                self.assertNotIn("Private challenge", response.get_data(as_text=True))
                self.assertEqual(response.headers["Cache-Control"], "no-store")
            response = self.client.get("/api/word-lists")
            self.assertEqual(response.get_json()["lists"], [shared])
            self.assertEqual(response.headers["Cache-Control"], "no-store")
        library = self.client.get("/words").get_data(as_text=True)
        words = json.loads(unescape(re.search(r'data-words="([^"]+)"', library).group(1)))
        self.assertNotIn("quasar", [word["word"] for word in words])
        forest = next(word for word in words if word["word"] == "forest")
        self.assertEqual(forest["list_ids"], [shared["id"]])
        self.assertNotIn("Private challenge", library)
        self.login(None)
        home = self.client.get("/").get_data(as_text=True)
        self.assertIn("Shared challenge", home)
        self.assertNotIn("Private challenge", home)
        self.assertEqual(self.client.get(f'/play?selection=list:{private["id"]}').status_code, 404)

    def test_other_accounts_cannot_use_personal_lists_through_direct_requests(self):
        self.use_account(self.player_id)
        private = self.create_list("Private words", ["quasar"]).get_json()
        word_id = self.saved_list(private["id"])[1][0]["id"]
        before = self.saved_list(private["id"])
        self.lookup.reset_mock()
        for account in (self.other_id, self.admin_id):
            self.use_account(account)
            for path in (f'/play?selection=list:{private["id"]}', f'/game?list_id={private["id"]}',
                         f'/api/game/word?list_id={private["id"]}', f'/api/words/{word_id}/audio',
                         f'/api/game/audio/{word_id}'):
                self.assertEqual(self.client.get(path).status_code, 404, path)
            for path, data in (("/api/game/answer", {"id": word_id, "answer": "quasar"}),
                               ("/api/game/reveal", {"id": word_id}),
                               ("/api/multiplayer", {"list_id": private["id"]})):
                response = self.client.post(path, json=data, headers={"X-CSRFToken": self.token})
                self.assertEqual(response.status_code, 404, path)
            self.assertEqual(self.client.get("/api/game/missed-words").get_json()["words"], [])
        self.assertEqual(self.saved_list(private["id"]), before)
        self.lookup.assert_not_called()

    def test_personal_list_names_do_not_conflict_with_other_accounts_or_shared_lists(self):
        shared = self.create_list("Weekly words", ["forest"]).get_json()
        self.use_account(self.player_id)
        first = self.create_list("Weekly words", ["quasar"]).get_json()
        self.assertIn("id", first)
        self.assertEqual(self.create_list("WEEKLY WORDS", ["forest"]).status_code, 409)
        extra = self.create_list("My other list", ["forest"]).get_json()
        self.assertEqual(self.update_list(extra["id"], "Weekly words", ["forest"]).status_code, 409)
        first_before = self.saved_list(first["id"])
        self.use_account(self.other_id)
        response = self.create_list("weekly WORDS", ["nebula"])
        self.assertEqual(response.status_code, 201)
        second = response.get_json()
        self.assertEqual(self.update_list(second["id"], "My other list", ["nebula"]).status_code, 200)
        self.assertEqual(self.saved_list(first["id"]), first_before)
        self.assertEqual([word["spelling"] for word in self.saved_list(shared["id"])[1]], ["forest"])
        self.assertEqual(self.client.get("/api/word-lists").get_json()["lists"], [
            {**second, "name": "My other list"}, shared,
        ])

    def test_missing_pronunciation_or_unknown_word_does_not_save_a_partial_list(self):
        before = self.counts()
        self.lookup.side_effect = lambda word: (
            {"definitions": ["A definition"], "audio": None if word == "unknown" else "audio01"}
        )
        response = self.create_list(words=["butterfly", "unknown"])
        self.assertEqual(response.status_code, 422)
        self.assertEqual(response.get_json()["word_errors"][0]["word"], "unknown")
        self.assertEqual(self.counts(), before)
        self.lookup.side_effect = dictionary.WordNotFound("No entry")
        self.assertEqual(self.create_list(words=["butterfly"]).status_code, 422)
        self.assertEqual(self.counts(), before)

    def test_service_failure_does_not_save_anything(self):
        before = self.counts()
        self.audio.side_effect = dictionary.DictionaryError("Audio service unavailable")
        self.assertEqual(self.create_list().status_code, 502)
        self.assertEqual(self.counts(), before)
        self.lookup.side_effect = dictionary.DictionaryNotConfigured("Set MW_API_KEY")
        self.assertEqual(self.create_list().status_code, 503)
        self.assertEqual(self.counts(), before)

    def test_existing_words_can_belong_to_multiple_lists_without_more_lookups(self):
        first = self.create_list("First", ["butterfly", "forest"]).get_json()
        second = self.create_list("Second", ["forest", "butterfly"]).get_json()
        self.assertNotEqual(first["id"], second["id"])
        self.assertEqual(self.lookup.call_count, 2)
        self.assertEqual(self.audio.call_count, 2)
        self.assertEqual(self.counts()[1:], (2, 4))
        html = self.client.get("/words").get_data(as_text=True)
        words = json.loads(unescape(re.search(r'data-words="([^"]+)"', html).group(1)))
        lists = json.loads(unescape(re.search(r'data-word-lists="([^"]+)"', html).group(1)))
        self.assertEqual([(item["id"], item["name"]) for item in lists],
                         [(first["id"], "First"), (second["id"], "Second")])
        for spelling in ("butterfly", "forest"):
            entries = [word for word in words if word["word"] == spelling]
            self.assertEqual(len(entries), 1)
            self.assertCountEqual(entries[0]["list_ids"], [first["id"], second["id"]])
        duplicate = self.create_list("  FIRST ", ["another"])
        self.assertEqual(duplicate.status_code, 409)
        self.assertEqual(self.lookup.call_count, 2)

    def test_validation_runs_before_network_requests(self):
        before = self.counts()
        cases = [("", "apple"), ("x" * 81, "apple"), ("Valid", ""), ("Valid", [5]),
                 ("Valid", "apple<script>"), ("Valid", ["word" + chr(97 + n // 26) + chr(97 + n % 26) for n in range(51)])]
        for name, words in cases:
            with self.subTest(name=name, words=words):
                self.assertEqual(self.create_list(name, words).status_code, 400)
        self.lookup.assert_not_called()
        self.assertEqual(self.counts(), before)

    def test_logged_in_players_can_create_lists_but_admin_word_tools_stay_protected(self):
        self.assertEqual(self.client.post("/api/word-lists", json={"name": "No token", "words": "apple"}).status_code, 400)
        self.login(self.player_id)
        html = self.client.get("/").get_data(as_text=True)
        self.assertIn('href="/word-lists"', html)
        player_token = re.search(r'name="csrf_token" value="([^"]+)"', html).group(1)
        response = self.client.post("/api/word-lists", json={"name": "My words", "words": "apple", "owner_id": self.admin_id, "is_shared": True}, headers={"X-CSRFToken": player_token})
        self.assertEqual(response.status_code, 201)
        list_id = response.get_json()["id"]
        self.assertEqual(self.saved_list(list_id)[0]["owner_id"], self.player_id)
        self.assertEqual(self.saved_list(list_id)[0]["is_shared"], 0)
        self.assertEqual(self.client.get("/words").status_code, 403)
        self.assertEqual(self.client.post("/api/words", headers={"X-CSRFToken": player_token}).status_code, 403)
        self.assertEqual(self.client.get("/api/word-lists").status_code, 200)
        self.assertEqual(self.client.put(f"/api/word-lists/{list_id}", json={"name": "No token", "words": "apple"}).status_code, 400)
        self.lookup.reset_mock()
        self.login(None)
        self.assertEqual(self.client.get("/api/word-lists").status_code, 401)
        anonymous = self.app.test_client()
        html = anonymous.get("/login").get_data(as_text=True)
        token = re.search(r'name="login-csrf_token"[^>]*value="([^"]+)"', html).group(1)
        for method, path in (("post", "/api/word-lists"), ("put", f"/api/word-lists/{list_id}")):
            self.assertEqual(getattr(anonymous, method)(path, json={"name": "Anonymous", "words": "forest"}, headers={"X-CSRFToken": token}).status_code, 401)
        self.assertEqual(anonymous.get("/word-lists").status_code, 302)
        self.assertEqual(anonymous.get(f"/word-lists/{list_id}/edit").status_code, 302)
        self.lookup.assert_not_called()

    def test_owner_can_rename_add_remove_and_reorder_words_without_changing_other_lists(self):
        shared_id = self.create_list("Shared challenge", ["butterfly", "forest"]).get_json()["id"]
        shared_before = self.saved_list(shared_id)
        self.login(self.player_id)
        html = self.client.get("/word-lists").get_data(as_text=True)
        self.token = re.search(r'name="csrf-token" content="([^"]+)"', html).group(1)
        list_id = self.create_list("Player challenge", ["butterfly", "forest"]).get_json()["id"]
        response = self.update_list(list_id, "  My   next challenge  ", ["FOREST", "candle", "forest"], owner_id=self.admin_id)
        self.assertEqual(response.status_code, 200)
        self.assertEqual(response.get_json(), {"id": list_id, "name": "My next challenge", "word_count": 2})
        selected, members = self.saved_list(list_id)
        self.assertEqual(selected["owner_id"], self.player_id)
        self.assertEqual([word["spelling"] for word in members], ["forest", "candle"])
        self.assertEqual([word["position"] for word in members], [0, 1])
        self.assertEqual(self.saved_list(shared_id), shared_before)
        self.assertEqual(self.lookup.call_count, 3, "only the added word needs a lookup")
        # Keeping the same list name is allowed, and saved data can be reused.
        self.assertEqual(self.update_list(list_id, "My next challenge", ["candle", "forest"]).status_code, 200)
        self.assertEqual(self.lookup.call_count, 3)
        page = self.client.get(f"/word-lists/{list_id}/edit")
        self.assertEqual(page.status_code, 200)
        self.assertEqual(page.headers["Cache-Control"], "no-store")
        html = page.get_data(as_text=True)
        self.assertIn(f'action="/api/word-lists/{list_id}"', html)
        self.assertIn('data-method="PUT"', html)
        self.assertIn('value="My next challenge"', html)
        self.assertIn("candle\nforest</textarea>", html)
        self.assertNotIn("Shared challenge", html)
        self.assertIn("My next challenge (2 words)", self.client.get("/").get_data(as_text=True))
        self.assertEqual(self.client.get("/api/game/word", query_string={"list_id": list_id}).get_json()["available"], 2)
        with self.app.app_context():
            init_game_database()
        self.assertEqual(self.saved_list(list_id)[0]["owner_id"], self.player_id)

    def test_other_accounts_cannot_edit_lists_even_with_a_forged_owner(self):
        list_id = self.create_list().get_json()["id"]
        before = self.saved_list(list_id)
        self.lookup.reset_mock()
        self.login(self.player_id)
        html = self.client.get("/word-lists").get_data(as_text=True)
        self.token = re.search(r'name="csrf-token" content="([^"]+)"', html).group(1)
        self.assertNotIn(f'href="/word-lists/{list_id}/edit"', html)
        self.assertEqual(self.client.get(f"/word-lists/{list_id}/edit").status_code, 403)
        self.assertEqual(self.update_list(list_id, "Taken over", ["another"], owner_id=self.player_id).status_code, 403)
        self.assertEqual(self.saved_list(list_id), before)
        self.lookup.assert_not_called()
        self.assertEqual(self.update_list(999999, "Missing", ["another"]).status_code, 404)
        self.assertEqual(self.client.get("/word-lists/999999/edit").status_code, 404)
        player_list = self.create_list("Player's own list", ["butterfly"]).get_json()["id"]
        self.login(self.admin_id)
        html = self.client.get("/words").get_data(as_text=True)
        self.token = re.search(r'name="csrf-token" content="([^"]+)"', html).group(1)
        self.assertNotIn(f'href="/word-lists/{player_list}/edit"', html)
        self.assertEqual(self.update_list(player_list, "Other creator", ["another"]).status_code, 403)

    def test_failed_edits_preserve_the_existing_list(self):
        list_id = self.create_list().get_json()["id"]
        self.create_list("Name already used", ["forest"])
        before = self.saved_list(list_id)
        counts = self.counts()
        for name, words, status in (("", ["butterfly"], 400), ("Valid", [], 400),
                                    ("Valid", ["<script>"], 400), ("NAME ALREADY USED", ["another"], 409)):
            self.assertEqual(self.update_list(list_id, name, words).status_code, status)
            self.assertEqual(self.saved_list(list_id), before)
        self.lookup.side_effect = dictionary.WordNotFound("No entry")
        response = self.update_list(list_id, "New name", ["butterfly", "unknown"])
        self.assertEqual(response.status_code, 422)
        self.assertEqual(response.get_json()["word_errors"][0]["word"], "unknown")
        self.assertEqual(self.saved_list(list_id), before)
        self.lookup.side_effect = dictionary.DictionaryError("Dictionary unavailable")
        self.assertEqual(self.update_list(list_id, "New name", ["another"]).status_code, 502)
        self.assertEqual(self.saved_list(list_id), before)
        self.assertEqual(self.counts(), counts)

    def test_owner_can_delete_a_list_without_removing_other_lists_history_or_active_matches(self):
        shared = self.create_list("Shared challenge", ["forest", "calendar"]).get_json()["id"]
        shared_before = self.saved_list(shared)
        self.use_account(self.player_id)
        personal = self.create_list("My custom words", ["quasar", "forest", "calendar"]).get_json()["id"]
        members = self.saved_list(personal)[1]
        unique = next(word for word in members if word["spelling"] == "quasar")
        self.client.post("/api/game/reveal", json={"id": unique["id"]}, headers={"X-CSRFToken": self.token})
        created = self.client.post("/api/multiplayer", json={"list_id": personal}, headers={"X-CSRFToken": self.token})
        self.assertEqual(created.status_code, 201)
        code = created.get_json()["code"]
        before = self.counts()
        self.lookup.reset_mock()
        self.audio.reset_mock()
        for path in ("/word-lists", f"/word-lists/{personal}/edit"):
            self.assertIn(f'data-delete-list="/api/word-lists/{personal}"', self.client.get(path).get_data(as_text=True))
        response = self.delete_list(personal)
        self.assertEqual(response.status_code, 200)
        self.assertEqual(response.get_json(), {"deleted": True})
        self.assertEqual(self.counts(), (before[0], before[1] - 1, before[2] - len(members)))
        self.assertEqual(self.saved_list(shared), shared_before)
        for path in (f"/word-lists/{personal}/edit", f"/game?list_id={personal}", f"/api/game/word?list_id={personal}"):
            self.assertEqual(self.client.get(path).status_code, 404)
        self.assertNotIn("My custom words", self.client.get("/").get_data(as_text=True))
        self.assertEqual([item["id"] for item in self.client.get("/api/word-lists").get_json()["lists"]], [shared])
        self.assertEqual(self.client.get("/api/game/missed-words").get_json()["words"], ["quasar"])
        missed = self.client.get("/api/game/word?practice=missed").get_json()
        self.assertEqual(missed["id"], unique["id"])
        self.assertEqual(self.client.get(missed["audio_url"]).data, b"ID3-test-pronunciation")
        self.assertEqual(self.client.get(f"/api/multiplayer/{code}").get_json()["total"], 3)
        self.assertEqual(self.delete_list(personal).status_code, 404)
        self.assertEqual(self.create_list("My custom words", ["quasar", "forest", "calendar"]).status_code, 201)
        self.lookup.assert_not_called()
        self.audio.assert_not_called()
        self.use_account(self.other_id)
        joined = self.client.post(f"/api/multiplayer/{code}/join", json={}, headers={"X-CSRFToken": self.token})
        self.assertEqual(joined.status_code, 200)
        self.assertEqual(joined.get_json()["status"], "playing")
        self.assertEqual(self.client.get(joined.get_json()["prompt"]["audio_url"]).data, b"ID3-test-pronunciation")

    def test_other_accounts_cannot_delete_a_list_even_admins_or_with_a_forged_owner(self):
        self.use_account(self.player_id)
        list_id = self.create_list("Private challenge", ["quasar"]).get_json()["id"]
        before = self.saved_list(list_id)
        counts = self.counts()
        self.lookup.reset_mock()
        for account in (self.other_id, self.admin_id):
            self.use_account(account)
            html = self.client.get("/word-lists").get_data(as_text=True)
            self.assertNotIn(f'data-delete-list="/api/word-lists/{list_id}"', html)
            response = self.client.delete(f"/api/word-lists/{list_id}", json={"owner_id": account}, headers={"X-CSRFToken": self.token})
            self.assertEqual(response.status_code, 403)
            self.assertEqual(self.saved_list(list_id), before)
        self.assertEqual(self.client.delete(f"/api/word-lists/{list_id}").status_code, 400)
        for raw in ("0", "999999", "9999999999999999999999999", "bad", "-1"):
            self.assertEqual(self.delete_list(raw).status_code, 404)
        with self.client.session_transaction() as session:
            session.pop("user_id")
        self.assertEqual(self.delete_list(list_id).status_code, 401)
        self.assertEqual(self.counts(), counts)
        self.lookup.assert_not_called()

    def test_admins_can_delete_owned_legacy_and_other_admins_shared_lists(self):
        owned = self.create_list("My shared list", ["forest"]).get_json()["id"]
        with self.app.app_context(), _accounts() as accounts:
            second_admin = accounts.execute("""
                INSERT INTO users (username, email, password_hash, role)
                VALUES ('Second admin', 'second-admin@example.com', 'unused', 'admin')
            """).lastrowid
        with self.app.app_context(), game_database() as db:
            legacy = db.execute("INSERT INTO word_lists (name) VALUES ('Legacy shared list')").lastrowid
            other_shared = db.execute("INSERT INTO word_lists (name, owner_id) VALUES ('Other admin list', ?)",
                                      (second_admin,)).lastrowid
        html = self.client.get("/word-lists").get_data(as_text=True)
        self.assertIn(f'data-delete-list="/api/word-lists/{owned}"', html)
        self.assertIn(f'data-delete-list="/api/word-lists/{legacy}"', html)
        library = self.client.get("/words").get_data(as_text=True)
        self.assertIn(f'data-delete-list="/api/word-lists/{other_shared}"', library)
        self.assertIn(f'data-delete-list="/api/word-lists/{legacy}"', library)
        self.use_account(self.player_id)
        for list_id in (owned, legacy, other_shared):
            self.assertEqual(self.delete_list(list_id).status_code, 403)
        self.use_account(self.admin_id)
        self.assertEqual(self.delete_list(legacy).status_code, 200)
        self.assertEqual(self.delete_list(other_shared).status_code, 200)
        self.assertEqual(self.delete_list(owned).status_code, 200)
        self.assertEqual(self.client.get("/api/word-lists").get_json()["lists"], [])

    def test_admin_word_deletion_removes_memberships_and_history_but_preserves_frozen_matches(self):
        shared = self.create_list("Shared challenge", ["calendar", "forest"]).get_json()["id"]
        other_shared = self.create_list("Another challenge", ["calendar", "candle"]).get_json()["id"]
        word_id = next(word["id"] for word in self.saved_list(shared)[1] if word["spelling"] == "calendar")
        self.client.post("/api/game/reveal", json={"id": word_id}, headers={"X-CSRFToken": self.token})
        created = self.client.post("/api/multiplayer", json={"list_id": shared}, headers={"X-CSRFToken": self.token})
        self.assertEqual(created.status_code, 201)
        code = created.get_json()["code"]
        self.use_account(self.player_id)
        personal = self.create_list("Private challenge", ["calendar", "quasar"]).get_json()["id"]
        self.client.post("/api/game/reveal", json={"id": word_id}, headers={"X-CSRFToken": self.token})
        self.use_account(self.admin_id)
        html = self.client.get("/words").get_data(as_text=True)
        rows = json.loads(unescape(re.search(r'data-words="([^"]+)"', html).group(1)))
        self.assertTrue(next(row["can_delete"] for row in rows if row["id"] == word_id))
        before = self.counts()
        self.lookup.reset_mock()
        self.audio.reset_mock()
        self.assertEqual(self.delete_word(word_id).get_json(), {"deleted": True})
        self.assertEqual(self.counts(), (before[0] - 1, before[1], before[2] - 3))
        for list_id in (shared, other_shared, personal):
            self.assertNotIn("calendar", [word["spelling"] for word in self.saved_list(list_id)[1]])
        with self.app.app_context(), game_database() as db:
            self.assertIsNone(db.execute("SELECT * FROM words WHERE id = ?", (word_id,)).fetchone())
            self.assertEqual(db.execute("SELECT COUNT(*) FROM missed_word_history WHERE spelling = 'calendar'").fetchone()[0], 0)
            self.assertEqual(db.execute("PRAGMA foreign_key_check").fetchall(), [])
            frozen = [dict(row) for row in db.execute("SELECT * FROM multiplayer_words WHERE code = ? ORDER BY position", (code,))]
        self.assertIn("calendar", [word["spelling"] for word in frozen])
        self.assertEqual(self.delete_word(word_id).status_code, 404)
        # Startup seeding must not restore a deliberately deleted built-in word.
        with self.app.app_context():
            init_game_database()
            with game_database() as db:
                self.assertIsNone(db.execute("SELECT id FROM words WHERE spelling = 'calendar'").fetchone())
        for account in (self.other_id, self.admin_id):
            self.use_account(account)
            if account == self.other_id:
                joined = self.client.post(f"/api/multiplayer/{code}/join", json={}, headers={"X-CSRFToken": self.token})
                self.assertEqual(joined.status_code, 200)
                audio_url = joined.get_json()["prompt"]["audio_url"]
                self.assertEqual(self.client.get(audio_url).data, b"ID3-test-pronunciation")
            for position, word in enumerate(frozen):
                answered = self.client.post(f"/api/multiplayer/{code}/answer", json={"position": position, "answer": word["spelling"]}, headers={"X-CSRFToken": self.token})
                self.assertEqual(answered.status_code, 200)
        self.assertEqual(answered.get_json()["status"], "complete")
        self.lookup.assert_not_called()
        self.audio.assert_not_called()
        self.assertEqual(self.create_list("Explicitly re-added", ["calendar"]).status_code, 201)

    def test_global_word_deletion_requires_admin_csrf_and_shared_library_access(self):
        self.use_account(self.player_id)
        private = self.create_list("Personal words", ["quasar"]).get_json()["id"]
        private_word = self.saved_list(private)[1][0]["id"]
        self.assertEqual(self.delete_word(private_word).status_code, 403)
        with self.app.app_context(), game_database() as db:
            builtin = db.execute("SELECT id FROM words WHERE spelling = 'friend'").fetchone()[0]
            # An invited admin may have a private word saved in practice history.
            db.execute("INSERT INTO missed_word_history (user_id, spelling) VALUES (?, 'quasar')", (self.admin_id,))
        self.assertEqual(self.delete_word(builtin).status_code, 403)
        self.use_account(self.admin_id)
        before = self.counts()
        self.assertEqual(self.client.delete(f"/api/words/{builtin}").status_code, 400)
        self.assertEqual(self.delete_word(private_word).status_code, 404)
        html = self.client.get("/words").get_data(as_text=True)
        rows = json.loads(unescape(re.search(r'data-words="([^"]+)"', html).group(1)))
        self.assertFalse(next(row["can_delete"] for row in rows if row["id"] == private_word))
        for raw in ("0", "999999", "9999999999999999999999999", "bad", "-1"):
            self.assertEqual(self.delete_word(raw).status_code, 404)
        with self.client.session_transaction() as session:
            session.pop("user_id")
        self.assertEqual(self.delete_word(builtin).status_code, 401)
        self.assertEqual(self.counts(), before)
        self.assertEqual(self.saved_list(private)[1][0]["spelling"], "quasar")

    def test_admin_can_delete_a_word_with_no_difficulty_and_empty_its_shared_list(self):
        list_id = self.create_list("One word", ["quasar"]).get_json()["id"]
        word_id = self.saved_list(list_id)[1][0]["id"]
        response = self.delete_word(word_id)
        self.assertEqual(response.status_code, 200)
        self.assertEqual(self.saved_list(list_id)[1], [])
        self.assertEqual(self.client.get(f"/api/game/word?list_id={list_id}").get_json()["available"], 0)
        self.assertEqual(self.delete_list(list_id).status_code, 200)

    def test_invalid_or_unknown_list_ids_do_not_fall_back_to_easy(self):
        for raw in ("", "bad", "0", "-1", "9999999999999999999999999"):
            with self.subTest(raw=raw):
                self.assertEqual(self.client.get("/api/game/word", query_string={"list_id": raw}).status_code, 400)
                self.assertEqual(self.client.get("/game", query_string={"list_id": raw}).status_code, 400)
        self.assertEqual(self.client.get("/api/game/word?list_id=99").status_code, 404)
        self.assertEqual(self.client.get("/game?list_id=99").status_code, 404)

    def test_admin_forms_use_actual_login_and_list_names_are_escaped(self):
        self.create_list('<script>alert("test")</script>', ["butterfly"])
        html = self.client.get("/words").get_data(as_text=True)
        self.assertIn('id="manager">', html)
        self.assertIn('id="list-form"', html)
        self.assertNotIn("Preview role", html)
        self.assertNotIn('<script>alert("test")</script>', html)
        self.assertIn("&lt;script&gt;", html)

    def test_legacy_database_migration_preserves_words_ids_and_recordings(self):
        old_path = Path(self.app.config["GAME_DATABASE"]).with_name("legacy.sqlite3")
        with closing(sqlite3.connect(old_path)) as db, db:
            db.execute("""CREATE TABLE words (
                id INTEGER PRIMARY KEY, spelling TEXT NOT NULL UNIQUE COLLATE NOCASE,
                difficulty TEXT NOT NULL CHECK (difficulty IN ('easy', 'medium', 'hard')),
                definition TEXT, recording_audio BLOB, recording_mimetype TEXT
            )""")
            db.execute("INSERT INTO words VALUES (?, ?, ?, ?, ?, ?)", (99, "legacy", "medium", "Saved definition", b"OggS-saved", "audio/ogg"))
            db.execute("CREATE TABLE word_lists (id INTEGER PRIMARY KEY, name TEXT NOT NULL UNIQUE COLLATE NOCASE)")
            db.execute("CREATE TABLE word_list_words (list_id INTEGER, word_id INTEGER, position INTEGER, PRIMARY KEY(list_id, word_id))")
            db.execute("INSERT INTO word_lists VALUES (12, 'Legacy list')")
            db.execute("INSERT INTO word_list_words VALUES (12, 99, 0)")
        self.app.config["GAME_DATABASE"] = str(old_path)
        with self.app.app_context():
            init_game_database()
            init_game_database() # Restarting is safe and does not duplicate data.
            with game_database() as db:
                saved = db.execute("SELECT * FROM words WHERE id = 99").fetchone()
                self.assertEqual(saved["spelling"], "legacy")
                self.assertEqual(saved["recording_audio"], b"OggS-saved")
                self.assertEqual(saved["difficulty"], "medium")
                self.assertEqual(saved["definition"], "Saved definition")
                self.assertIsNone(db.execute("SELECT owner_id FROM word_lists WHERE id = 12").fetchone()[0])
                self.assertEqual(db.execute("SELECT is_shared FROM word_lists WHERE id = 12").fetchone()[0], 1)
                self.assertEqual(tuple(db.execute("SELECT * FROM word_list_words WHERE list_id = 12").fetchone()), (12, 99, 0))
                self.assertEqual(db.execute("PRAGMA foreign_key_check").fetchall(), [])
        self.assertEqual(self.client.get("/word-lists/12/edit").status_code, 200)
        self.assertEqual(self.update_list(12, "Updated legacy list", ["legacy"]).status_code, 200)
        self.assertEqual(self.client.get("/api/words/99/audio").data, b"OggS-saved")
        self.assertEqual(self.create_list("Migrated", ["butterfly"]).status_code, 201)
        self.login(self.player_id)
        self.assertEqual(self.client.get("/word-lists/12/edit").status_code, 403)
        self.assertEqual(self.client.get("/api/words/99/audio").data, b"OggS-saved")

    def test_existing_owned_lists_migrate_to_personal_without_losing_members_or_audio(self):
        old_path = Path(self.app.config["GAME_DATABASE"]).with_name("owned-legacy.sqlite3")
        with closing(sqlite3.connect(old_path)) as db, db:
            db.execute("PRAGMA foreign_keys = ON")
            db.execute("""CREATE TABLE words (
                id INTEGER PRIMARY KEY, spelling TEXT NOT NULL UNIQUE COLLATE NOCASE,
                difficulty TEXT, definition TEXT, recording_audio BLOB, recording_mimetype TEXT
            )""")
            db.execute("INSERT INTO words VALUES (99, 'quasar', NULL, 'Saved definition', ?, 'audio/ogg')", (b"OggS-saved",))
            db.execute("CREATE TABLE word_lists (id INTEGER PRIMARY KEY, name TEXT NOT NULL UNIQUE COLLATE NOCASE, owner_id INTEGER)")
            db.execute("""CREATE TABLE word_list_words (
                list_id INTEGER NOT NULL REFERENCES word_lists(id) ON DELETE CASCADE,
                word_id INTEGER NOT NULL REFERENCES words(id) ON DELETE CASCADE,
                position INTEGER NOT NULL, PRIMARY KEY (list_id, word_id)
            )""")
            db.executemany("INSERT INTO word_lists VALUES (?, ?, ?)", [
                (21, "Existing admin list", self.admin_id), (22, "Existing personal list", self.player_id),
                (23, "Older shared list", None),
            ])
            db.executemany("INSERT INTO word_list_words VALUES (?, 99, 0)", [(21,), (22,), (23,)])
        self.app.config["GAME_DATABASE"] = str(old_path)
        with self.app.app_context():
            init_game_database()
            init_game_database()
            with game_database() as db:
                self.assertEqual([tuple(row) for row in db.execute("SELECT id, owner_id, is_shared FROM word_lists ORDER BY id")], [
                    (21, self.admin_id, 1), (22, self.player_id, 0), (23, None, 1),
                ])
                self.assertEqual([tuple(row) for row in db.execute("SELECT * FROM word_list_words ORDER BY list_id")], [
                    (21, 99, 0), (22, 99, 0), (23, 99, 0),
                ])
                self.assertEqual(db.execute("SELECT recording_audio FROM words WHERE id = 99").fetchone()[0], b"OggS-saved")
                self.assertEqual(db.execute("PRAGMA foreign_key_check").fetchall(), [])
                # The old global name constraint is gone and cascading deletes
                # still point to the upgraded parent tables.
                db.execute("INSERT INTO word_lists (name, owner_id, is_shared) VALUES ('EXISTING PERSONAL LIST', ?, 0)", (self.other_id,))
        self.use_account(self.other_id)
        self.assertEqual([item["id"] for item in self.client.get("/api/word-lists").get_json()["lists"]], [21, 24, 23])
        self.assertEqual(self.client.get("/game?list_id=22").status_code, 404)
        self.use_account(self.player_id)
        self.assertEqual([item["id"] for item in self.client.get("/api/word-lists").get_json()["lists"]], [21, 22, 23])
        self.assertEqual(self.client.get("/game?list_id=22").status_code, 200)
        self.assertEqual(self.client.get("/api/words/99/audio").data, b"OggS-saved")
        with self.app.app_context(), game_database() as db:
            db.execute("DELETE FROM word_lists WHERE id = 22")
            self.assertEqual(db.execute("SELECT count(*) FROM word_list_words WHERE list_id = 22").fetchone()[0], 0)
            self.assertEqual(db.execute("SELECT count(*) FROM word_list_words").fetchone()[0], 2)
            self.assertEqual(db.execute("PRAGMA foreign_key_check").fetchall(), [])


if __name__ == "__main__":
    unittest.main()
