"""Persistent two-player matches. Correctness is returned only after both finish."""

import random
import re
import secrets
import sqlite3
import string
from time import time as current_time

from flask import Response, abort, jsonify, redirect, render_template, request, url_for

from spelling_game import dictionary, word_bank, word_lists
from spelling_game.db import game_database, get_word_list, get_word_lists, parse_list_id, remember_missed_words
from spelling_game.routes import api_bp, core_bp
from spelling_game.routes.api import MAX_ANSWER_LENGTH, _dictionary_failure, _error, api_login_required
from spelling_game.routes.auth import get_current_user, login_required

ROUND_LENGTH = 8
HOST_TIMEOUT = 90
HOST_LEAVE_GRACE = 5


def _set_host_presence(db, code, *, last_seen=None, departed_at=None, left=False):
    # A prepared rematch still belongs to the current results page until the
    # guest accepts it. Keep its presence in step with that page.
    db.execute("""
        UPDATE multiplayer_games SET
            host_last_seen = COALESCE(?, host_last_seen),
            host_departed_at = ?, host_left = ?
        WHERE host_left = 0 AND (code = ? OR code = (
            SELECT next_code FROM multiplayer_rematches WHERE previous_code = ? AND guest_ready = 0
        ))
    """, (last_seen, departed_at, left, code, code))


def _host_has_left(db, game):
    now = current_time()
    departed = game["host_departed_at"]
    if (game["host_left"] or now - game["host_last_seen"] >= HOST_TIMEOUT
            or (departed is not None and now - departed >= HOST_LEAVE_GRACE)):
        _set_host_presence(db, game["code"], left=True)
        return True
    return False


def _host_left_response():
    return jsonify(error="The host left.", reason="host_left"), 410


def _host_left_page(is_host=False):
    return redirect(url_for("core.multiplayer", **({} if is_host else {"notice": "host-left"})))


def _normalize_code(code):
    if not isinstance(code, str):
        return None
    code = code.strip().upper()
    return code if re.fullmatch(r"[A-Z]{4}", code) else None


@core_bp.get("/multiplayer")
@core_bp.get("/multiplayer/<code>")
@login_required
def multiplayer(code=None):
    normalized = _normalize_code(code)
    if normalized is not None:
        with game_database() as db:
            response = _state(db, normalized, get_current_user()["id"])
        if isinstance(response, Response) and response.get_json()["status"] == "host_left":
            return _host_left_page(response.get_json()["is_host"])
        if isinstance(response, Response) and response.get_json()["status"] != "waiting":
            return redirect(url_for("core.multiplayer_game", code=normalized))
    return render_template("multiplayer.html", word_lists=get_word_lists(user_id=get_current_user()["id"]),
                           room_code=code or ""), {"Cache-Control": "no-store"}


@core_bp.get("/multiplayer/<code>/play")
@login_required
def multiplayer_game(code):
    code = _normalize_code(code)
    if code is None:
        abort(404)
    with game_database() as db:
        response = _state(db, code, get_current_user()["id"])
    if not isinstance(response, Response):
        abort(response[1])
    if response.get_json()["status"] == "host_left":
        return _host_left_page(response.get_json()["is_host"])
    if response.get_json()["status"] == "waiting":
        return redirect(url_for("core.multiplayer", code=code))
    return render_template("multiplayer-game.html", room_code=code,
                           word_lists=get_word_lists(user_id=get_current_user()["id"])), {"Cache-Control": "no-store"}


def _state(db, code, user_id):
    """Only opaque positions identify prompts; practice word ids never leave here."""
    game = db.execute("SELECT * FROM multiplayer_games WHERE code = ?", (code,)).fetchone()
    if game is None:
        return _error("Game not found. Check the four-letter code.", 404)
    players = db.execute("""
        SELECT p.user_id, p.name, p.seat, COUNT(a.position) AS answered
        FROM multiplayer_players AS p
        LEFT JOIN multiplayer_answers AS a ON a.code = p.code AND a.user_id = p.user_id
        WHERE p.code = ? GROUP BY p.user_id ORDER BY p.seat
    """, (code,)).fetchall()
    me = next((player for player in players if player["user_id"] == user_id), None)
    if me is None:
        return _error("Join this game to see it.", 403)
    host_left = _host_has_left(db, game)
    if not host_left and me["seat"] == 1:
        _set_host_presence(db, code, last_seen=current_time())
    total = db.execute("SELECT COUNT(*) FROM multiplayer_words WHERE code = ?", (code,)).fetchone()[0]
    complete = len(players) == 2 and all(player["answered"] == total for player in players)
    result = {
        "code": code,
        "invite_url": url_for("core.multiplayer", code=code, _external=True),
        "game_url": url_for("core.multiplayer_game", code=code),
        "selection_name": game["selection_name"],
        "status": "host_left" if host_left else "complete" if complete else "playing" if len(players) == 2 else "waiting",
        "total": total,
        "answered": me["answered"],
        "is_host": me["seat"] == 1,
        "players": [
            {"name": player["name"], "is_you": player["user_id"] == user_id, "answered": player["answered"]}
            for player in players
        ],
    }
    if host_left:
        response = jsonify(result)
        response.headers["Cache-Control"] = "no-store"
        return response
    if complete:
        rematch = db.execute("""
            SELECT r.next_code, r.guest_ready, g.selection_name
            FROM multiplayer_rematches AS r
            LEFT JOIN multiplayer_games AS g ON g.code = r.next_code
            WHERE r.previous_code = ?
        """, (code,)).fetchone()
        ready = rematch is not None and rematch["next_code"] is not None and rematch["guest_ready"]
        result["rematch"] = {
            "host_ready": bool(rematch and rematch["next_code"]),
            "guest_ready": bool(rematch and rematch["guest_ready"]),
            "selection_name": rematch["selection_name"] if rematch else None,
            "game_url": url_for("core.multiplayer_game", code=rematch["next_code"]) if ready else None,
        }
        words = db.execute("SELECT position, spelling FROM multiplayer_words WHERE code = ? ORDER BY position", (code,)).fetchall()
        for player, public in zip(players, result["players"]):
            answers = {row["position"]: row["answer"] for row in db.execute(
                "SELECT position, answer FROM multiplayer_answers WHERE code = ? AND user_id = ?",
                (code, player["user_id"]),
            )}
            public["answers"] = [
                {"word": word["spelling"], "answer": answers[word["position"]],
                 "correct": answers[word["position"]].strip().lower() == word["spelling"].lower()}
                for word in words
            ]
            public["score"] = sum(item["correct"] for item in public["answers"])
    elif len(players) == 2 and me["answered"] < total:
        word = db.execute("SELECT position, spelling, definition FROM multiplayer_words WHERE code = ? AND position = ?",
                          (code, me["answered"])).fetchone()
        result["prompt"] = {
            "position": word["position"],
            "definition": word["definition"],
            "audio_url": url_for("api.multiplayer_audio", code=code, position=word["position"]),
        }
    response = jsonify(result)
    response.headers["Cache-Control"] = "no-store"
    return response


def _prepare_match(data):
    """Resolve the entire word set before publishing a game or rematch."""
    if not isinstance(data, dict):
        return None, None, _error("Send a JSON body.", 400)
    difficulty = data.get("difficulty", "easy")
    list_id = None
    if "list_id" in data:
        raw_id = data["list_id"]
        if isinstance(raw_id, bool) or not isinstance(raw_id, (int, str)) or (list_id := parse_list_id(raw_id)) is None:
            return None, None, _error("Invalid word list.", 400)
    elif not isinstance(difficulty, str) or difficulty not in word_bank.DIFFICULTIES:
        return None, None, _error("Unknown difficulty.", 400)

    with game_database() as db:
        if list_id is not None:
            selected = get_word_list(db, list_id, get_current_user()["id"])
            if selected is None:
                return None, None, _error("Word list not found.", 404)
            name = selected["name"]
            pool = db.execute("""
                SELECT w.* FROM words AS w JOIN word_list_words AS m ON m.word_id = w.id
                WHERE m.list_id = ? ORDER BY m.position
            """, (list_id,)).fetchall()
        else:
            name = difficulty.title()
            pool = db.execute("SELECT * FROM words WHERE difficulty = ? ORDER BY id", (difficulty,)).fetchall()
    if not pool:
        return None, None, _error("There are no words in this set yet.", 422)
    # Freeze the order, definitions, spellings and audio once for both players.
    random.shuffle(pool)
    if list_id is None:
        pool = pool[:ROUND_LENGTH]
    existing = {row["spelling"].lower(): dict(row) for row in pool}
    try:
        prepared = word_lists.prepare_words(list(existing), existing)
    except dictionary.DictionaryError as error:
        return None, None, _dictionary_failure(error)
    if any("error" in word for word in prepared):
        return None, None, _error("This set has words without a definition or pronunciation. Choose another set or ask an admin to complete it.", 422)
    return name, prepared, None


def _insert_match(db, code, name, prepared, host):
    db.execute("INSERT INTO multiplayer_games (code, selection_name, host_last_seen) VALUES (?, ?, ?)",
               (code, name, current_time()))
    db.execute("INSERT INTO multiplayer_players (code, user_id, name, seat) VALUES (?, ?, ?, 1)",
               (code, host["id"], host["username"]))
    for position, word in enumerate(prepared):
        definition = re.sub(rf"\b{re.escape(word['word'])}\w*", "_____", word["definition"], flags=re.IGNORECASE)
        db.execute("""
            INSERT INTO multiplayer_words (code, position, spelling, definition, audio, mimetype)
            VALUES (?, ?, ?, ?, ?, ?)
        """, (code, position, word["word"], definition, word["audio"], word["mimetype"]))


@api_bp.post("/multiplayer")
@api_login_required
def create_multiplayer():
    name, prepared, error = _prepare_match(request.get_json(silent=True))
    if error is not None:
        return error

    user = get_current_user()
    for _ in range(20):
        code = "".join(secrets.choice(string.ascii_uppercase) for _ in range(4))
        try:
            with game_database() as db:
                _insert_match(db, code, name, prepared, user)
                response = _state(db, code, user["id"])
            return response, 201
        except sqlite3.IntegrityError:
            # A simultaneous creation may have claimed this four-letter code.
            continue
    return _error("Could not reserve a game code. Please try again.", 503)


def _completed_state(db, code, user_id, *, host):
    response = _state(db, code, user_id)
    if not isinstance(response, Response):
        return response
    state = response.get_json()
    if state["is_host"] != host:
        return _error("Only the host can choose the next word list." if host else "The host must choose a word list to start the next round.", 403)
    if state["status"] == "host_left":
        return _host_left_response()
    if state["status"] != "complete":
        return _error("Both players must finish this game before playing again.", 409)
    return response


@api_bp.post("/multiplayer/<code>/rematch")
@api_login_required
def create_rematch(code):
    code = _normalize_code(code)
    if code is None:
        return _error("Enter a four-letter game code.", 400)
    user = get_current_user()
    with game_database() as db:
        response = _completed_state(db, code, user["id"], host=True)
        if not isinstance(response, Response):
            return response
        if response.get_json()["rematch"]["host_ready"]:
            return response
    name, prepared, error = _prepare_match(request.get_json(silent=True))
    if error is not None:
        return error
    for _ in range(20):
        try:
            with game_database() as db:
                db.execute("BEGIN IMMEDIATE")
                response = _completed_state(db, code, user["id"], host=True)
                if not isinstance(response, Response):
                    return response
                state = response.get_json()
                if state["rematch"]["host_ready"]:
                    return response
                next_code = "".join(secrets.choice(string.ascii_uppercase) for _ in range(4))
                _insert_match(db, next_code, name, prepared, user)
                db.execute("""
                    INSERT INTO multiplayer_rematches (previous_code, next_code) VALUES (?, ?)
                    ON CONFLICT(previous_code) DO UPDATE SET next_code = excluded.next_code
                """, (code, next_code))
                if state["rematch"]["guest_ready"]:
                    guest = db.execute("SELECT user_id, name FROM multiplayer_players WHERE code = ? AND seat = 2", (code,)).fetchone()
                    db.execute("INSERT INTO multiplayer_players (code, user_id, name, seat) VALUES (?, ?, ?, 2)",
                               (next_code, guest["user_id"], guest["name"]))
                response = _state(db, code, user["id"])
            return response, 201
        except sqlite3.IntegrityError:
            continue
    return _error("Could not reserve a game code. Please try again.", 503)


@api_bp.post("/multiplayer/<code>/play-again")
@api_login_required
def accept_rematch(code):
    code = _normalize_code(code)
    if code is None:
        return _error("Enter a four-letter game code.", 400)
    user = get_current_user()
    with game_database() as db:
        db.execute("BEGIN IMMEDIATE")
        response = _completed_state(db, code, user["id"], host=False)
        if not isinstance(response, Response):
            return response
        db.execute("""
            INSERT INTO multiplayer_rematches (previous_code, guest_ready) VALUES (?, 1)
            ON CONFLICT(previous_code) DO UPDATE SET guest_ready = 1
        """, (code,))
        next_code = db.execute("SELECT next_code FROM multiplayer_rematches WHERE previous_code = ?", (code,)).fetchone()["next_code"]
        if next_code is not None:
            db.execute("""
                INSERT INTO multiplayer_players (code, user_id, name, seat)
                SELECT ?, ?, ?, 2 WHERE NOT EXISTS (
                    SELECT 1 FROM multiplayer_players WHERE code = ? AND user_id = ?
                )
            """, (next_code, user["id"], user["username"], next_code, user["id"]))
        return _state(db, code, user["id"])


@api_bp.post("/multiplayer/<code>/join")
@api_login_required
def join_multiplayer(code):
    code = _normalize_code(code)
    if code is None:
        return _error("Enter a four-letter game code.", 400)
    user = get_current_user()
    with game_database() as db:
        # Serialize joins so two guests cannot claim the second seat.
        db.execute("BEGIN IMMEDIATE")
        game = db.execute("SELECT * FROM multiplayer_games WHERE code = ?", (code,)).fetchone()
        if game is None:
            return _error("Game not found. Check the four-letter code.", 404)
        if _host_has_left(db, game):
            return _host_left_response()
        members = db.execute("SELECT user_id FROM multiplayer_players WHERE code = ?", (code,)).fetchall()
        if not any(member["user_id"] == user["id"] for member in members):
            invited = db.execute("""
                SELECT p.user_id FROM multiplayer_rematches AS r
                JOIN multiplayer_players AS p ON p.code = r.previous_code AND p.seat = 2
                WHERE r.next_code = ?
            """, (code,)).fetchone()
            if invited is not None and invited["user_id"] != user["id"]:
                return _error("This next round is reserved for the same two players.", 403)
            if len(members) == 2:
                return _error("This game already has two players.", 409)
            db.execute("INSERT INTO multiplayer_players (code, user_id, name, seat) VALUES (?, ?, ?, 2)",
                       (code, user["id"], user["username"]))
            db.execute("UPDATE multiplayer_rematches SET guest_ready = 1 WHERE next_code = ?", (code,))
        return _state(db, code, user["id"])


@api_bp.get("/multiplayer/<code>")
@api_login_required
def multiplayer_state(code):
    code = _normalize_code(code)
    if code is None:
        return _error("Enter a four-letter game code.", 400)
    with game_database() as db:
        return _state(db, code, get_current_user()["id"])


@api_bp.post("/multiplayer/<code>/leave")
@api_login_required
def leave_multiplayer(code):
    code = _normalize_code(code)
    if code is None:
        return _error("Enter a four-letter game code.", 400)
    data = request.get_json(silent=True)
    if not isinstance(data, dict) or not isinstance(data.get("immediate"), bool):
        return _error("Expected whether the host is leaving immediately.", 400)
    with game_database() as db:
        db.execute("BEGIN IMMEDIATE")
        response = _state(db, code, get_current_user()["id"])
        if not isinstance(response, Response):
            return response
        if not response.get_json()["is_host"]:
            return _error("Only the host can close this game.", 403)
        # Page unload may also be a refresh. Allow a short reconnection window;
        # an explicit Leave game or navigation link closes the room immediately.
        _set_host_presence(db, code, departed_at=None if data["immediate"] else current_time(),
                           left=data["immediate"])
        return _state(db, code, get_current_user()["id"]) if data["immediate"] else jsonify(left=True)


@api_bp.post("/multiplayer/<code>/answer")
@api_login_required
def multiplayer_answer(code):
    code = _normalize_code(code)
    if code is None:
        return _error("Enter a four-letter game code.", 400)
    data = request.get_json(silent=True)
    if not isinstance(data, dict):
        return _error("Send a JSON body.", 400)
    position, answer = data.get("position"), data.get("answer")
    if isinstance(position, bool) or not isinstance(position, int) or not 0 <= position < 2**63:
        return _error("Expected a nonnegative integer 'position'.", 400)
    if not isinstance(answer, str) or len(answer) > MAX_ANSWER_LENGTH:
        return _error(f"Enter an answer of at most {MAX_ANSWER_LENGTH} characters.", 400)
    answer = answer.strip()
    user_id = get_current_user()["id"]
    with game_database() as db:
        # Only the current word can be submitted; accepted answers are immutable.
        db.execute("BEGIN IMMEDIATE")
        response = _state(db, code, user_id)
        if not isinstance(response, Response):
            return response
        state = response.get_json()
        if state["status"] == "host_left":
            return _host_left_response()
        previous = db.execute("SELECT answer FROM multiplayer_answers WHERE code = ? AND user_id = ? AND position = ?",
                              (code, user_id, position)).fetchone()
        if previous is not None:
            if previous["answer"] == answer:
                return response  # Safe to retry after losing a network response.
            return _error("That answer is already submitted and cannot be changed.", 409)
        if state["status"] != "playing" or state["answered"] >= state["total"]:
            return _error("This game is not accepting answers right now.", 409)
        if position != state["answered"]:
            return _error("Submit the current word in order.", 409)
        db.execute("INSERT INTO multiplayer_answers (code, user_id, position, answer) VALUES (?, ?, ?, ?)",
                   (code, user_id, position, answer))
        response = _state(db, code, user_id)
        if response.get_json()["status"] == "complete":
            # Publish both players' misses atomically with the final answer.
            # Never expose an active match's spellings through the history API.
            for player in db.execute("SELECT user_id FROM multiplayer_players WHERE code = ?", (code,)).fetchall():
                missed = db.execute("""
                    SELECT w.spelling FROM multiplayer_answers AS a
                    JOIN multiplayer_words AS w ON w.code = a.code AND w.position = a.position
                    WHERE a.code = ? AND a.user_id = ?
                        AND lower(trim(a.answer)) != lower(w.spelling)
                    ORDER BY a.position
                """, (code, player["user_id"])).fetchall()
                remember_missed_words(db, player["user_id"], [word["spelling"] for word in missed])
        return response


@api_bp.get("/multiplayer/<code>/audio/<int:position>")
@api_login_required
def multiplayer_audio(code, position):
    code = _normalize_code(code)
    if code is None:
        return _error("Enter a four-letter game code.", 400)
    with game_database() as db:
        response = _state(db, code, get_current_user()["id"])
        if not isinstance(response, Response):
            return response
        state = response.get_json()
        if state["status"] != "complete" and (state["status"] != "playing" or position != state["answered"]):
            return _error("Only the current word can be played.", 403)
        word = db.execute("SELECT audio, mimetype FROM multiplayer_words WHERE code = ? AND position = ?",
                          (code, position)).fetchone()
    if word is None:
        return _error("Unknown word.", 404)
    return Response(word["audio"], mimetype=word["mimetype"], headers={"Cache-Control": "private, no-store"})
