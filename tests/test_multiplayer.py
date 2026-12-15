"""Exercise separate accounts, durable rooms, immutable answers and hidden results."""

import re
import tempfile
import unittest
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from unittest.mock import patch

from spelling_game import create_app, dictionary
from spelling_game.db import game_database, init_game_database
from spelling_game.routes.auth import _accounts


class MultiplayerTests(unittest.TestCase):
    def setUp(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        root = Path(directory.name)

        class Config:
            TESTING = True
            SECRET_KEY = "multiplayer-test-key"
            AUTH_DATABASE = str(root / "accounts.sqlite3")
            GAME_DATABASE = str(root / "game.sqlite3")

        self.config = Config
        self.app = create_app(Config)
        self.clients = [self.app.test_client() for _ in range(3)]
        with self.app.app_context(), _accounts() as db:
            ids = [db.execute(
                "INSERT INTO users (username, email, password_hash) VALUES (?, ?, ?)",
                (name, f"player{index}@example.com", "unused"),
            ).lastrowid for index, name in enumerate(["Host", "Guest", "Third player"])]
        self.tokens = []
        for client, user_id in zip(self.clients, ids):
            with client.session_transaction() as session:
                session["user_id"] = user_id
            html = client.get("/multiplayer").get_data(as_text=True)
            self.tokens.append(re.search(r'name="csrf-token" content="([^"]+)"', html).group(1))
        with self.app.app_context(), game_database() as db:
            db.execute("DELETE FROM words")
            for spelling in ["apple", "banana", "candle"]:
                db.execute("""
                    INSERT INTO words (spelling, difficulty, definition, recording_audio, recording_mimetype)
                    VALUES (?, 'easy', ?, ?, 'audio/mpeg')
                """, (spelling, f"Definition of {spelling}", f"audio-{spelling}".encode()))

    def post(self, player, path, data=None):
        return self.clients[player].post(path, json={} if data is None else data,
                                         headers={"X-CSRFToken": self.tokens[player]})

    def create(self, data=None):
        response = self.post(0, "/api/multiplayer", data)
        self.assertEqual(response.status_code, 201, response.get_data(as_text=True))
        return response.get_json()

    def join(self, code, player=1):
        return self.post(player, f"/api/multiplayer/{code}/join")

    def state(self, code, player=0):
        return self.clients[player].get(f"/api/multiplayer/{code}")

    def answer(self, code, position, answer, player=0):
        return self.post(player, f"/api/multiplayer/{code}/answer", {"position": position, "answer": answer})

    def words(self, code):
        with self.app.app_context(), game_database() as db:
            return [row[0] for row in db.execute(
                "SELECT spelling FROM multiplayer_words WHERE code = ? ORDER BY position", (code,),
            )]

    def completed_game(self):
        code = self.create()["code"]
        self.assertEqual(self.join(code).status_code, 200)
        for player in [0, 1]:
            for position in range(len(self.words(code))):
                self.answer(code, position, "wrong", player)
        self.assertEqual(self.state(code).get_json()["status"], "complete")
        return code

    def next_code(self, code):
        with self.app.app_context(), game_database() as db:
            row = db.execute("SELECT next_code FROM multiplayer_rematches WHERE previous_code = ?", (code,)).fetchone()
        return row["next_code"] if row else None

    def assert_hidden(self, value):
        if isinstance(value, dict):
            for forbidden in ["score", "correct", "word", "spelling", "answers", "id", "user_id"]:
                self.assertNotIn(forbidden, value)
            for item in value.values():
                self.assert_hidden(item)
        elif isinstance(value, list):
            for item in value:
                self.assert_hidden(item)

    def test_create_code_link_and_same_prompts_for_separate_players(self):
        created = self.create()
        code = created["code"]
        self.assertRegex(code, r"^[A-Z]{4}$")
        self.assertEqual(created["invite_url"], f"http://localhost/multiplayer/{code}")
        self.assertEqual(created["game_url"], f"/multiplayer/{code}/play")
        self.assertEqual(created["status"], "waiting")
        self.assertNotIn("prompt", created)
        self.assertEqual(len(created["players"]), 1)
        self.assert_hidden(created)
        guest = self.join(code.lower()).get_json()
        self.assertEqual(guest["status"], "playing")
        host = self.state(code).get_json()
        self.assertTrue(host["is_host"])
        self.assertFalse(guest["is_host"])
        self.assertNotIn("length", host["prompt"])
        self.assertEqual(host["prompt"], guest["prompt"])
        self.assertEqual([p["is_you"] for p in host["players"]], [True, False])
        self.assertEqual([p["is_you"] for p in guest["players"]], [False, True])
        self.assert_hidden(host)
        self.assertNotIn(self.words(code)[0], host["prompt"]["definition"])
        for position, word in enumerate(self.words(code)):
            self.assertEqual(self.state(code).get_json()["prompt"], self.state(code, 1).get_json()["prompt"])
            self.assertEqual(self.answer(code, position, word).status_code, 200)
            self.assertEqual(self.answer(code, position, word, 1).status_code, 200)

    def test_wrong_and_skipped_words_never_return_and_results_wait_for_both(self):
        code = self.create()["code"]
        self.join(code)
        words = self.words(code)
        for position, answer in enumerate(["wrong", "", f"  {words[2].upper()}  "]):
            response = self.answer(code, position, answer)
            self.assertEqual(response.status_code, 200)
            self.assert_hidden(response.get_json())
            self.assertEqual(response.headers["Cache-Control"], "no-store")
            self.assertEqual(response.get_json()["answered"], position + 1)
            if position < 2:
                self.assertEqual(response.get_json()["prompt"]["position"], position + 1)
        waiting = self.state(code).get_json()
        self.assertEqual(waiting["status"], "playing")
        self.assertNotIn("prompt", waiting)
        self.assertEqual(self.answer(code, 3, "extra").status_code, 409)
        for position, word in enumerate(words):
            response = self.answer(code, position, word, 1)
            if position < 2:
                self.assert_hidden(response.get_json())
        final = response.get_json()
        self.assertEqual(final["status"], "complete")
        self.assertEqual([p["score"] for p in final["players"]], [1, 3])
        self.assertEqual([item["correct"] for item in final["players"][0]["answers"]], [False, False, True])
        self.assertEqual([item["word"] for item in final["players"][0]["answers"]], words)
        self.assertNotIn("prompt", final)
        self.assertEqual(self.state(code).get_json()["players"][0]["score"], 1)

    def test_ties_are_scored_equally(self):
        code = self.create()["code"]
        self.join(code)
        for player in [0, 1]:
            for position, word in enumerate(self.words(code)):
                result = self.answer(code, position, word, player).get_json()
        self.assertEqual([p["score"] for p in result["players"]], [3, 3])

    def test_answers_are_ordered_immutable_and_safe_to_retry(self):
        code = self.create()["code"]
        self.assertEqual(self.answer(code, 0, "apple").status_code, 409)
        self.join(code)
        self.assertEqual(self.answer(code, 1, "future").status_code, 409)
        self.assertEqual(self.answer(code, -1, "past").status_code, 400)
        first = self.answer(code, 0, "original").get_json()
        self.assertEqual(self.answer(code, 0, "original").get_json(), first)
        self.assertEqual(self.answer(code, 0, "changed").status_code, 409)
        self.assertEqual(self.state(code).get_json()["answered"], 1)

    def test_host_reopening_link_does_not_fill_second_seat_and_third_is_rejected(self):
        code = self.create()["code"]
        self.assertEqual(self.join(code, 0).get_json()["status"], "waiting")
        self.assertEqual(self.join(code).status_code, 200)
        self.assertEqual(self.join(code).status_code, 200)
        self.assertEqual(self.join(code, 2).status_code, 409)
        self.assertEqual(self.state(code, 2).status_code, 403)
        self.assertEqual(self.answer(code, 0, "apple", 2).status_code, 403)
        self.assertEqual(self.clients[2].get(f"/api/multiplayer/{code}/audio/0").status_code, 403)

    def test_simultaneous_joins_allow_only_one_guest(self):
        code = self.create()["code"]
        with ThreadPoolExecutor(max_workers=2) as executor:
            responses = list(executor.map(lambda player: self.join(code, player).status_code, [1, 2]))
        self.assertEqual(sorted(responses), [200, 409])
        self.assertEqual(len(self.state(code).get_json()["players"]), 2)

    def test_simultaneous_duplicate_answers_advance_only_once(self):
        code = self.create()["code"]
        self.join(code)
        # Separate browser sessions for the same logged-in player.
        clone = self.app.test_client()
        with self.clients[0].session_transaction() as source:
            saved_session = dict(source)
        with clone.session_transaction() as target:
            target.update(saved_session)
        with ThreadPoolExecutor(max_workers=2) as executor:
            responses = list(executor.map(lambda client: client.post(
                f"/api/multiplayer/{code}/answer", json={"position": 0, "answer": "wrong"},
                headers={"X-CSRFToken": self.tokens[0]},
            ).status_code, [self.clients[0], clone]))
        self.assertEqual(responses, [200, 200])
        self.assertEqual(self.state(code).get_json()["answered"], 1)

    def test_room_and_answers_survive_application_restart(self):
        code = self.create()["code"]
        self.join(code)
        self.answer(code, 0, "saved answer")
        restarted = create_app(self.config).test_client()
        with self.clients[0].session_transaction() as source:
            saved_session = dict(source)
        with restarted.session_transaction() as target:
            target.update(saved_session)
        result = restarted.get(f"/api/multiplayer/{code}").get_json()
        self.assertEqual(result["answered"], 1)
        self.assertEqual(result["prompt"]["position"], 1)
        self.assert_hidden(result)

    def test_lobby_redirects_members_to_a_separate_game_page_when_play_starts(self):
        code = self.create()["code"]
        path = f"/multiplayer/{code}/play"
        lobby = self.clients[0].get(f"/multiplayer/{code}").get_data(as_text=True)
        self.assertIn('id="invite-link"', lobby)
        self.assertNotIn('id="match-answer-form"', lobby)
        self.assertEqual(self.clients[0].get(path).location, f"/multiplayer/{code}")
        self.join(code)
        for client in self.clients[:2]:
            response = client.get(f"/multiplayer/{code}")
            self.assertEqual(response.status_code, 302)
            self.assertEqual(response.location, path)
            game = client.get(path)
            self.assertEqual(game.status_code, 200)
            html = game.get_data(as_text=True)
            self.assertIn('id="match-answer-form"', html)
            self.assertNotIn('id="match-length"', html)
            self.assertIn('id="rematch-host"', html)
            self.assertIn('id="rematch-guest"', html)
            self.assertNotIn('id="invite-link"', html)
            self.assertNotIn('id="room-code"', html)
            self.assertNotIn('id="create-match"', html)
        self.assertEqual(self.clients[2].get(path).status_code, 403)
        self.assertEqual(self.clients[0].get("/multiplayer/1234/play").status_code, 404)
        anonymous = self.app.test_client()
        response = anonymous.get(path)
        self.assertEqual(response.status_code, 302)
        self.assertIn(f"next=/multiplayer/{code}/play", response.location)

    def test_game_page_resumes_saved_progress_and_keeps_finished_results_accessible(self):
        code = self.create()["code"]
        self.join(code)
        path = f"/multiplayer/{code}/play"
        self.answer(code, 0, "wrong")
        self.assertEqual(self.clients[0].get(path).status_code, 200)
        self.assertEqual(self.state(code).get_json()["prompt"]["position"], 1)
        for player in [0, 1]:
            for position in range(1 if player == 0 else 0, 3):
                self.answer(code, position, "wrong", player)
        self.assertEqual(self.state(code).get_json()["status"], "complete")
        self.assertEqual(self.clients[0].get(f"/multiplayer/{code}").location, path)
        self.assertEqual(self.clients[0].get(path).status_code, 200)

    def test_snapshot_audio_and_definitions_are_shared_even_if_library_changes(self):
        code = self.create()["code"]
        self.assertEqual(self.clients[0].get(f"/api/multiplayer/{code}/audio/0").status_code, 403)
        self.join(code)
        word = self.words(code)[0]
        with self.app.app_context(), game_database() as db:
            db.execute("UPDATE words SET definition = 'Changed', recording_audio = ?", (b"changed",))
        prompt = self.state(code).get_json()["prompt"]
        self.assertEqual(prompt, self.state(code, 1).get_json()["prompt"])
        self.assertNotEqual(prompt["definition"], "Changed")
        for client in self.clients[:2]:
            audio = client.get(prompt["audio_url"])
            self.assertEqual(audio.data, f"audio-{word}".encode())
            self.assertEqual(audio.mimetype, "audio/mpeg")
        self.assertEqual(self.clients[0].get(f"/api/multiplayer/{code}/audio/1").status_code, 403)

    def test_named_lists_use_every_word_and_difficulties_use_at_most_eight(self):
        with self.app.app_context(), game_database() as db:
            for spelling in ["dragon", "eagle", "forest", "garden", "honey", "island", "jungle"]:
                db.execute("""
                    INSERT INTO words (spelling, difficulty, definition, recording_audio, recording_mimetype)
                    VALUES (?, 'easy', 'A definition', ?, 'audio/mpeg')
                """, (spelling, b"audio"))
            list_id = db.execute("INSERT INTO word_lists (name) VALUES ('Weekly words')").lastrowid
            for position, word in enumerate(db.execute("SELECT id FROM words ORDER BY id").fetchall()):
                db.execute("INSERT INTO word_list_words VALUES (?, ?, ?)", (list_id, word["id"], position))
        self.assertEqual(self.create()["total"], 8)
        named = self.create({"list_id": list_id})
        self.assertEqual(named["total"], 10)
        self.assertEqual(named["selection_name"], "Weekly words")
        self.join(named["code"])
        for player in [0, 1]:
            for position in range(10):
                response = self.answer(named["code"], position, "wrong", player)
                self.assertEqual(response.status_code, 200)
        self.assertEqual(response.get_json()["status"], "complete")
        self.assertEqual([p["score"] for p in response.get_json()["players"]], [0, 0])

    def test_code_collision_is_retried_without_overwriting_game(self):
        with patch("spelling_game.routes.multiplayer.secrets.choice", side_effect=list("ABCDABCDWXYZ")):
            self.assertEqual(self.create()["code"], "ABCD")
            self.assertEqual(self.create()["code"], "WXYZ")
        self.assertEqual(self.state("ABCD").get_json()["total"], 3)

    def test_private_lists_allow_invited_matches_but_only_the_owner_can_select_them(self):
        with self.app.app_context(), game_database() as db:
            db.execute("""
                INSERT INTO words (spelling, definition, recording_audio, recording_mimetype)
                VALUES ('quasar', 'A distant bright object', ?, 'audio/mpeg')
            """, (b"private-word-audio",))
        own = self.post(0, "/api/word-lists", {"name": "Host personal words", "words": ["quasar"]})
        self.assertEqual(own.status_code, 201)
        own_id = own.get_json()["id"]
        guest_list = self.post(1, "/api/word-lists", {"name": "Guest personal words", "words": ["candle"]})
        self.assertEqual(guest_list.status_code, 201)
        guest_id = guest_list.get_json()["id"]
        for player in (1, 2):
            self.assertEqual(self.post(player, "/api/multiplayer", {"list_id": own_id}).status_code, 404)
        code = self.create({"list_id": own_id})["code"]
        self.assertEqual(self.join(code).status_code, 200)
        for player, visible_id, hidden_id in ((0, own_id, guest_id), (1, guest_id, own_id)):
            for path in ("/", f"/multiplayer/{code}/play"):
                html = self.clients[player].get(path).get_data(as_text=True)
                self.assertIn(f'<option value="list:{visible_id}"', html)
                self.assertNotIn(f'<option value="list:{hidden_id}"', html)
            prompt = self.state(code, player).get_json()["prompt"]
            self.assertEqual(self.clients[player].get(prompt["audio_url"]).data, b"private-word-audio")
            self.assertEqual(self.answer(code, 0, "wrong", player).status_code, 200)
        # An invite shares the match, not independent access to the saved list.
        self.assertEqual(self.clients[1].get(f"/api/game/word?list_id={own_id}").status_code, 404)
        missed = self.clients[1].get("/api/game/word?practice=missed").get_json()
        self.assertEqual(self.clients[1].get(missed["audio_url"]).data, b"private-word-audio")
        self.assertEqual(self.post(0, f"/api/multiplayer/{code}/rematch", {"list_id": guest_id}).status_code, 404)
        self.assertIsNone(self.next_code(code))
        self.assertEqual(self.post(0, f"/api/multiplayer/{code}/rematch", {"list_id": own_id}).status_code, 201)
        ready = self.post(1, f"/api/multiplayer/{code}/play-again").get_json()
        self.assertEqual(ready["rematch"]["game_url"], f"/multiplayer/{self.next_code(code)}/play")
        self.assertEqual(self.state(self.next_code(code), 1).get_json()["status"], "playing")

    def test_host_prepares_a_new_list_and_the_guest_joins_with_one_click(self):
        code = self.completed_game()
        original_scores = self.state(code).get_json()["players"]
        with self.app.app_context(), game_database() as db:
            list_id = db.execute("INSERT INTO word_lists (name) VALUES ('Next challenge')").lastrowid
            for position, row in enumerate(db.execute("SELECT id FROM words WHERE spelling IN ('apple', 'candle')").fetchall()):
                db.execute("INSERT INTO word_list_words VALUES (?, ?, ?)", (list_id, row["id"], position))
        response = self.post(0, f"/api/multiplayer/{code}/rematch", {"list_id": list_id})
        self.assertEqual(response.status_code, 201)
        next_code = self.next_code(code)
        self.assertNotEqual(next_code, code)
        self.assertEqual(response.get_json()["rematch"], {
            "host_ready": True, "guest_ready": False, "selection_name": "Next challenge", "game_url": None,
        })
        waiting = self.state(next_code).get_json()
        self.assertEqual(waiting["status"], "waiting")
        self.assertEqual(waiting["total"], 2)
        self.assertEqual(self.join(next_code, 2).status_code, 403, "a third player cannot take the guest's place")
        self.assertEqual(self.state(next_code, 1).status_code, 403)
        with self.app.app_context():
            init_game_database()
        self.assertTrue(self.state(code).get_json()["rematch"]["host_ready"])
        response = self.post(1, f"/api/multiplayer/{code}/play-again")
        self.assertEqual(response.status_code, 200)
        self.assertEqual(response.get_json()["rematch"]["game_url"], f"/multiplayer/{next_code}/play")
        host, guest = [self.state(next_code, player).get_json() for player in [0, 1]]
        self.assertEqual(host["status"], "playing")
        self.assertEqual(host["prompt"], guest["prompt"])
        self.assertEqual(host["answered"], 0)
        self.assertEqual(guest["answered"], 0)
        self.assertTrue(host["is_host"])
        self.assertFalse(guest["is_host"])
        self.assert_hidden(host)
        self.assertCountEqual(self.words(next_code), ["apple", "candle"])
        self.assertEqual(self.state(code).get_json()["players"], original_scores)
        # Retrying either request must keep the same round and its progress.
        self.answer(next_code, 0, "wrong")
        self.assertEqual(self.post(0, f"/api/multiplayer/{code}/rematch", {"difficulty": "hard"}).status_code, 200)
        self.assertEqual(self.post(1, f"/api/multiplayer/{code}/play-again").status_code, 200)
        self.assertEqual(self.next_code(code), next_code)
        self.assertEqual(self.state(next_code).get_json()["answered"], 1)

    def test_guest_can_get_ready_first_and_rematches_can_continue_for_multiple_rounds(self):
        code = self.completed_game()
        # A saved list keeps the restart check independent of newly seeded words
        # that would require a real dictionary key in this offline test.
        with self.app.app_context(), game_database() as db:
            list_id = db.execute("INSERT INTO word_lists (name) VALUES ('Replay words')").lastrowid
            for position, row in enumerate(db.execute("SELECT id FROM words ORDER BY id").fetchall()):
                db.execute("INSERT INTO word_list_words VALUES (?, ?, ?)", (list_id, row["id"], position))
        response = self.post(1, f"/api/multiplayer/{code}/play-again")
        self.assertEqual(response.status_code, 200)
        self.assertTrue(response.get_json()["rematch"]["guest_ready"])
        self.assertFalse(response.get_json()["rematch"]["host_ready"])
        with self.app.app_context():
            init_game_database()
        response = self.post(0, f"/api/multiplayer/{code}/rematch", {"list_id": list_id})
        self.assertEqual(response.status_code, 201)
        next_code = self.next_code(code)
        self.assertEqual(response.get_json()["rematch"]["game_url"], f"/multiplayer/{next_code}/play")
        self.assertEqual(self.state(next_code, 1).get_json()["status"], "playing")
        for player in [0, 1]:
            for position in range(len(self.words(next_code))):
                self.answer(next_code, position, "wrong", player)
        next_results = self.state(next_code).get_json()
        self.assertFalse(next_results["rematch"]["guest_ready"])
        self.assertFalse(next_results["rematch"]["host_ready"])
        self.assertEqual(self.post(0, f"/api/multiplayer/{next_code}/rematch", {"list_id": list_id}).status_code, 201)
        self.assertEqual(self.post(1, f"/api/multiplayer/{next_code}/play-again").status_code, 200)
        self.assertEqual(self.state(self.next_code(next_code), 1).get_json()["status"], "playing")

    def test_rematches_require_finished_games_the_original_host_and_the_original_guest(self):
        code = self.create()["code"]
        self.join(code)
        self.assertEqual(self.post(0, f"/api/multiplayer/{code}/rematch").status_code, 409)
        self.assertEqual(self.post(1, f"/api/multiplayer/{code}/play-again").status_code, 409)
        for player in [0, 1]:
            for position in range(3):
                self.answer(code, position, "wrong", player)
        self.assertEqual(self.post(1, f"/api/multiplayer/{code}/rematch").status_code, 403)
        self.assertEqual(self.post(0, f"/api/multiplayer/{code}/play-again").status_code, 403)
        for action in ["rematch", "play-again"]:
            self.assertEqual(self.post(2, f"/api/multiplayer/{code}/{action}").status_code, 403)
            self.assertEqual(self.post(0, f"/api/multiplayer/1234/{action}").status_code, 400)
            self.assertEqual(self.clients[0].post(f"/api/multiplayer/{code}/{action}", json={}).status_code, 400)
        anonymous = self.app.test_client()
        html = anonymous.get("/login").get_data(as_text=True)
        token = re.search(r'name="login-csrf_token"[^>]*value="([^"]+)"', html).group(1)
        for action in ["rematch", "play-again"]:
            response = anonymous.post(f"/api/multiplayer/{code}/{action}", json={}, headers={"X-CSRFToken": token})
            self.assertEqual(response.status_code, 401)
        self.assertIsNone(self.next_code(code))

    def test_failed_rematch_preparation_keeps_old_results_and_does_not_publish_a_new_game(self):
        code = self.completed_game()
        old_results = self.state(code).get_json()
        self.assertEqual(self.post(0, f"/api/multiplayer/{code}/rematch", {"list_id": 9999}).status_code, 404)
        with self.app.app_context(), game_database() as db:
            db.execute("UPDATE words SET definition = NULL, recording_audio = NULL")
        with patch("spelling_game.dictionary.lookup", side_effect=dictionary.DictionaryNotConfigured("Missing key")):
            self.assertEqual(self.post(0, f"/api/multiplayer/{code}/rematch").status_code, 503)
        self.assertEqual(self.state(code).get_json(), old_results)
        self.assertIsNone(self.next_code(code))
        with self.app.app_context(), game_database() as db:
            self.assertEqual(db.execute("SELECT COUNT(*) FROM multiplayer_games").fetchone()[0], 1)

    def test_concurrent_rematch_requests_publish_one_game_and_one_guest_seat(self):
        code = self.completed_game()

        def clone(player):
            client = self.app.test_client()
            with self.clients[player].session_transaction() as source:
                saved = dict(source)
            with client.session_transaction() as target:
                target.update(saved)
            return client

        with ThreadPoolExecutor(max_workers=2) as executor:
            statuses = list(executor.map(lambda client: client.post(
                f"/api/multiplayer/{code}/rematch", json={"difficulty": "easy"},
                headers={"X-CSRFToken": self.tokens[0]},
            ).status_code, [self.clients[0], clone(0)]))
        self.assertEqual(sorted(statuses), [200, 201])
        with ThreadPoolExecutor(max_workers=2) as executor:
            statuses = list(executor.map(lambda client: client.post(
                f"/api/multiplayer/{code}/play-again", json={},
                headers={"X-CSRFToken": self.tokens[1]},
            ).status_code, [self.clients[1], clone(1)]))
        self.assertEqual(statuses, [200, 200])
        with self.app.app_context(), game_database() as db:
            self.assertEqual(db.execute("SELECT COUNT(*) FROM multiplayer_games").fetchone()[0], 2)
            self.assertEqual(db.execute("SELECT COUNT(*) FROM multiplayer_rematches").fetchone()[0], 1)
        self.assertEqual(len(self.state(self.next_code(code)).get_json()["players"]), 2)

    def test_validation_authentication_and_csrf(self):
        anonymous = self.app.test_client()
        target = "/multiplayer/ABCD"
        response = anonymous.get(target)
        self.assertEqual(response.status_code, 302)
        self.assertIn("next=/multiplayer/ABCD", response.location)
        self.assertEqual(anonymous.get("/api/multiplayer/ABCD").status_code, 401)
        self.assertEqual(self.clients[0].post("/api/multiplayer", json={}).status_code, 400)
        for data in [{"difficulty": "unknown"}, {"difficulty": []}, {"list_id": True}, {"list_id": 1.5}, {"list_id": "0"}]:
            self.assertEqual(self.post(0, "/api/multiplayer", data).status_code, 400)
        self.assertEqual(self.post(0, "/api/multiplayer", {"list_id": 9999}).status_code, 404)
        self.assertEqual(self.create({"difficulty": "easy"})["selection_name"], "Easy")
        self.assertEqual(self.join("1234").status_code, 400)
        self.assertEqual(self.join("ABCD").status_code, 404)
        code = self.create()["code"]
        self.join(code)
        for data in [{"position": True, "answer": "word"}, {"position": "0", "answer": "word"},
                     {"position": 2**100, "answer": "word"},
                     {"position": 0, "answer": None}, {"position": 0, "answer": "x" * 101}]:
            self.assertEqual(self.post(0, f"/api/multiplayer/{code}/answer", data).status_code, 400)
        self.assertEqual(self.state(code).get_json()["answered"], 0)

    def test_host_leaving_returns_the_guest_to_the_lobby_and_closes_the_game(self):
        code = self.create()["code"]
        self.join(code)
        self.answer(code, 0, "wrong", 1)
        left = self.post(0, f"/api/multiplayer/{code}/leave", {"immediate": True})
        self.assertEqual(left.status_code, 200)
        self.assertEqual(left.get_json()["status"], "host_left")
        state = self.state(code, 1).get_json()
        self.assertEqual(state["status"], "host_left")
        self.assert_hidden(state)
        self.assertNotIn("prompt", state)
        for path in (f"/multiplayer/{code}", f"/multiplayer/{code}/play"):
            self.assertEqual(self.clients[1].get(path).location, "/multiplayer?notice=host-left")
        lobby = self.clients[1].get("/multiplayer?notice=host-left")
        self.assertEqual(lobby.status_code, 200)
        self.assertIn("The host left. You can create or join another game.", lobby.get_data(as_text=True))
        self.assertEqual(self.clients[0].get(f"/multiplayer/{code}/play").location, "/multiplayer")
        self.assertEqual(self.join(code).status_code, 410)
        self.assertEqual(self.answer(code, 1, "banana", 1).status_code, 410)
        self.assertEqual(self.clients[1].get(f"/api/multiplayer/{code}/audio/1").status_code, 403)
        # An unfinished game never publishes scores or missed words.
        self.assertEqual(self.clients[1].get("/api/game/missed-words").get_json()["words"], [])
        with self.app.app_context(), game_database() as db:
            self.assertEqual(db.execute("SELECT count(*) FROM multiplayer_answers WHERE code = ?", (code,)).fetchone()[0], 1)

    def test_closed_invites_cannot_add_a_new_guest(self):
        code = self.create()["code"]
        self.post(0, f"/api/multiplayer/{code}/leave", {"immediate": True})
        response = self.join(code)
        self.assertEqual(response.status_code, 410)
        self.assertEqual(response.get_json()["reason"], "host_left")
        with self.app.app_context(), game_database() as db:
            self.assertEqual(db.execute("SELECT count(*) FROM multiplayer_players WHERE code = ?", (code,)).fetchone()[0], 1)

    def test_only_the_host_can_leave_and_leave_requests_require_csrf_and_valid_data(self):
        code = self.create()["code"]
        self.join(code)
        path = f"/api/multiplayer/{code}/leave"
        for player in (1, 2):
            self.assertEqual(self.post(player, path, {"immediate": True}).status_code, 403)
        for data in ({}, {"immediate": "true"}, {"immediate": 1}, []):
            self.assertEqual(self.post(0, path, data).status_code, 400)
        self.assertEqual(self.clients[0].post(path, json={"immediate": True}).status_code, 400)
        self.assertEqual(self.post(0, "/api/multiplayer/1234/leave", {"immediate": True}).status_code, 400)
        self.assertEqual(self.post(0, "/api/multiplayer/ZZZZ/leave", {"immediate": True}).status_code, 404)
        with self.clients[2].session_transaction() as session:
            session.pop("user_id")
        self.assertEqual(self.post(2, path, {"immediate": True}).status_code, 401)
        self.assertEqual(self.state(code, 1).get_json()["status"], "playing")

    def test_host_refresh_recovers_within_grace_but_closing_the_tab_ends_the_game(self):
        with patch("spelling_game.routes.multiplayer.current_time", return_value=1000) as clock:
            code = self.create()["code"]
            self.join(code)
            clock.return_value = 1001
            self.assertEqual(self.post(0, f"/api/multiplayer/{code}/leave", {"immediate": False}).status_code, 200)
            clock.return_value = 1005
            self.assertEqual(self.state(code, 1).get_json()["status"], "playing")
            self.assertEqual(self.clients[0].get(f"/multiplayer/{code}/play").status_code, 200)
            clock.return_value = 1007
            self.assertEqual(self.state(code, 1).get_json()["status"], "playing")
            clock.return_value = 1008
            self.post(0, f"/api/multiplayer/{code}/leave", {"immediate": False})
            clock.return_value = 1012
            self.assertEqual(self.state(code, 1).get_json()["status"], "playing")
            clock.return_value = 1013.1
            self.assertEqual(self.state(code, 1).get_json()["status"], "host_left")
            self.assertEqual(self.state(code).get_json()["status"], "host_left", "a closed room cannot be revived")

    def test_host_heartbeat_covers_lost_unload_requests_and_guest_polls_cannot_keep_it_alive(self):
        with patch("spelling_game.routes.multiplayer.current_time", return_value=1000) as clock:
            code = self.create()["code"]
            self.join(code)
            clock.return_value = 1089
            self.assertEqual(self.state(code, 1).get_json()["status"], "playing")
            self.assertEqual(self.state(code).get_json()["status"], "playing")
            clock.return_value = 1178
            self.assertEqual(self.state(code, 1).get_json()["status"], "playing")
            clock.return_value = 1180
            self.assertEqual(self.state(code, 1).get_json()["status"], "host_left")

    def test_leaving_results_closes_the_prepared_rematch_and_preserves_saved_answers(self):
        code = self.completed_game()
        self.post(0, f"/api/multiplayer/{code}/rematch", {"difficulty": "easy"})
        next_code = self.next_code(code)
        self.post(0, f"/api/multiplayer/{code}/leave", {"immediate": True})
        self.assertEqual(self.state(code, 1).get_json()["status"], "host_left")
        self.assertEqual(self.state(next_code).get_json()["status"], "host_left")
        self.assertEqual(self.join(next_code).status_code, 410)
        self.assertEqual(self.post(1, f"/api/multiplayer/{code}/play-again").status_code, 410)
        with self.app.app_context(), game_database() as db:
            self.assertEqual(db.execute("SELECT count(*) FROM multiplayer_answers WHERE code = ?", (code,)).fetchone()[0], 6)

    def test_waiting_on_results_keeps_the_prepared_round_alive_for_the_same_players(self):
        with patch("spelling_game.routes.multiplayer.current_time", return_value=1000) as clock:
            code = self.completed_game()
            self.post(0, f"/api/multiplayer/{code}/rematch", {"difficulty": "easy"})
            next_code = self.next_code(code)
            clock.return_value = 1050
            self.assertEqual(self.state(code).get_json()["status"], "complete")
            clock.return_value = 1100
            ready = self.post(1, f"/api/multiplayer/{code}/play-again")
            self.assertEqual(ready.status_code, 200)
            self.assertEqual(ready.get_json()["rematch"]["game_url"], f"/multiplayer/{next_code}/play")
            self.assertEqual(self.state(next_code, 1).get_json()["status"], "playing")

    def test_presence_migration_preserves_legacy_game_rows_and_runs_only_once(self):
        self.app.config["GAME_DATABASE"] = str(Path(self.config.GAME_DATABASE).with_name("legacy-rooms.sqlite3"))
        with self.app.app_context():
            with game_database() as db:
                db.execute("CREATE TABLE multiplayer_games (code TEXT PRIMARY KEY, selection_name TEXT NOT NULL)")
                db.execute("INSERT INTO multiplayer_games VALUES ('ABCD', 'Saved game')")
            init_game_database()
            with game_database() as db:
                game = dict(db.execute("SELECT * FROM multiplayer_games WHERE code = 'ABCD'").fetchone())
                self.assertEqual(game["selection_name"], "Saved game")
                self.assertGreater(game["host_last_seen"], 0)
                self.assertIsNone(game["host_departed_at"])
                self.assertEqual(game["host_left"], 0)
                db.execute("UPDATE multiplayer_games SET host_left = 1 WHERE code = 'ABCD'")
            init_game_database()
            with game_database() as db:
                self.assertEqual(db.execute("SELECT host_left FROM multiplayer_games WHERE code = 'ABCD'").fetchone()[0], 1)

    def test_dictionary_failure_does_not_publish_a_partial_room(self):
        with self.app.app_context(), game_database() as db:
            db.execute("UPDATE words SET definition = NULL, recording_audio = NULL")
        with patch("spelling_game.dictionary.lookup", side_effect=dictionary.DictionaryNotConfigured("Missing key")):
            self.assertEqual(self.post(0, "/api/multiplayer").status_code, 503)
        with patch("spelling_game.dictionary.lookup", side_effect=dictionary.WordNotFound("No entry")):
            self.assertEqual(self.post(0, "/api/multiplayer").status_code, 422)
        with self.app.app_context(), game_database() as db:
            self.assertEqual(db.execute("SELECT COUNT(*) FROM multiplayer_games").fetchone()[0], 0)

    def test_schema_initialization_preserves_existing_room(self):
        code = self.create()["code"]
        with self.app.app_context():
            init_game_database()
        self.assertEqual(self.state(code).get_json()["total"], 3)


if __name__ == "__main__":
    unittest.main()
