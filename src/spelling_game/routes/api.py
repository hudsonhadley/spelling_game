"""JSON endpoints called from the browser with fetch().

Game flow:
  GET  /api/game/word?difficulty=&exclude=  -> next prompt (definition + audio),
                                               never the spelling
  GET  /api/game/audio/<id>                 -> pronunciation mp3, proxied so the
                                               API key and the audio file name
                                               (which spells the word) stay on
                                               the server
  POST /api/game/answer                     -> checks a guess; reveals the word
                                               only when the guess is correct
  POST /api/game/reveal                     -> gives up on a word and reveals it
"""

import random
import re
import sqlite3

from typing import cast
from werkzeug.datastructures import FileStorage

from functools import wraps

from flask import Response, jsonify, request, url_for

from spelling_game import dictionary, word_bank, word_lists
from spelling_game.routes import api_bp
from spelling_game.routes.auth import can_delete_word_list, can_edit_word_list, get_current_user
from spelling_game.db import MISSED_WORD_LIMIT, WORD_LIBRARY_ACCESS, game_database, get_recent_missed_words, get_visible_word, get_word_list, get_word_lists, parse_list_id, remember_missed_words
from spelling_game.routes.auth import ADMIN
from spelling_game.forms import AddWordForm

MAX_ANSWER_LENGTH = 100
LOOKUP_ATTEMPTS = 5  # words to try if the dictionary has no entry for some


def _error(message: str, status: int):
    return jsonify(error=message), status


def api_login_required(view):
    """Like login_required, but answers 401 JSON instead of redirecting to a page."""

    @wraps(view)
    def wrapped(*args, **kwargs):
        if get_current_user() is None:
            return _error("Please log in to continue.", 401)
        return view(*args, **kwargs)

    return wrapped


def _dictionary_failure(error: dictionary.DictionaryError):
    if isinstance(error, dictionary.DictionaryNotConfigured):
        return _error(str(error), 503)
    return _error(str(error), 502)


def _parse_ids(raw: str) -> set[int]:
    return {int(part) for part in raw.split(",") if part.strip().isdigit()}


def _prompt_response(**data):
    response = jsonify(**data)
    response.headers["Cache-Control"] = "no-store"
    return response


def _json_word_id():
    """Validate a JSON body containing an integer word "id".

    Returns (word, body, None) on success, or (None, body, error_response).
    """
    data = request.get_json(silent=True)
    if not isinstance(data, dict):
        return None, data, _error("Send a JSON body.", 400)
    word_id = data.get("id")
    if not isinstance(word_id, int) or isinstance(word_id, bool):
        return None, data, _error("Expected an integer 'id'.", 400)
    
    with game_database() as db:
        word = get_visible_word(db, word_id, get_current_user()["id"])

    if word is None:
        return None, data, _error("Unknown word.", 404)
    return word, data, None


@api_bp.get("/game/word")
@api_login_required
def game_word():
    """Pick from ?practice=missed, ?list_id= or ?difficulty=, excluding ?exclude=.

    Returns {"done": true} when the selected pool has been exhausted.
    "available" is the number of words in the selected pool.
    """
    practice = request.args.get("practice")
    if practice is not None and (practice != "missed" or "list_id" in request.args):
        return _error("Unknown practice set.", 400)
    raw_list_id = request.args.get("list_id")
    list_id = parse_list_id(raw_list_id)
    if raw_list_id is not None and list_id is None:
        return _error("Invalid word list.", 400)
    difficulty = request.args.get("difficulty", "easy")
    if practice is None and list_id is None and difficulty not in word_bank.DIFFICULTIES:
        return _error("Unknown difficulty.", 400)

    with game_database() as db:
        if practice == "missed":
            pool = db.execute("""
                SELECT words.id, words.spelling, words.definition,
                       words.recording_audio IS NOT NULL AS has_recording
                FROM missed_word_history AS history
                JOIN words ON words.spelling = history.spelling
                WHERE history.user_id = ?
                ORDER BY history.id DESC LIMIT ?
            """, (get_current_user()["id"], MISSED_WORD_LIMIT)).fetchall()
            metadata = {"available": len(pool), "practice": "missed", "list_name": "Recent missed words"}
        elif list_id is not None:
            selected = get_word_list(db, list_id, get_current_user()["id"])
            if selected is None:
                return _error("Word list not found.", 404)
            pool = db.execute("""
                SELECT words.id, words.spelling, words.definition,
                       words.recording_audio IS NOT NULL AS has_recording
                FROM words
                JOIN word_list_words AS members ON members.word_id = words.id
                WHERE members.list_id = ?
                ORDER BY members.position
            """, (list_id,)).fetchall()
            metadata = {"available": len(pool), "list_id": list_id, "list_name": selected["name"]}
        else:
            pool = db.execute("""
                SELECT id, spelling, definition,
                       recording_audio IS NOT NULL AS has_recording
                FROM words
                WHERE difficulty = ?
                ORDER BY id
            """, (difficulty,)).fetchall()
            metadata = {"available": len(pool), "difficulty": difficulty}

    excluded = _parse_ids(request.args.get("exclude", ""))
    candidates = [word for word in pool if word["id"] not in excluded]

    if not candidates:
        return _prompt_response(done=True, **metadata)
    
    random.shuffle(candidates)

    for word in candidates[:LOOKUP_ATTEMPTS]:
        spelling = word["spelling"]
        saved_definition = (word["definition"] or "").strip()
        has_recording = bool(word["has_recording"])

        entry = {
            "definitions": [],
            "part_of_speech": None,
            "audio": None
        }

        if not saved_definition or not has_recording:
            try:
                entry = dictionary.lookup(spelling)
            except dictionary.WordNotFound:
                pass
            except dictionary.DictionaryError as error:
                return _dictionary_failure(error)

        raw_definitions = entry.get("definitions")

        api_definitions = (
            [
                text.strip()
                for text in raw_definitions
                if isinstance(text, str) and text.strip()
            ]
            if isinstance(raw_definitions, list)
            else []
        )

        definitions = (
            [saved_definition]
            if saved_definition
            else api_definitions
        )

        audio_name = entry.get("audio")
        has_api_audio = isinstance(audio_name, str) and bool(audio_name.strip())

        part_of_speech = entry.get("part_of_speech")
        if not isinstance(part_of_speech, str):
            part_of_speech = None

        if not definitions:
            continue

        definitions = [
            re.sub(
                rf"\b{re.escape(spelling)}\w*",
                "_____",
                text,
                flags=re.IGNORECASE,

            ) for text in definitions
        ]

        has_audio = has_recording or has_api_audio

        return _prompt_response(
            id=word["id"],
            **metadata,
            definitions=definitions,
            part_of_speech=part_of_speech,
            audio_url=(
                url_for("api.word_audio", word_id=word["id"])
                if has_audio
                else None
            ),
        )

    if len(candidates) <= LOOKUP_ATTEMPTS:
        return _prompt_response(done=True, **metadata)

    return _error(
        "Could not find a usable definition. Please try again.",
        502,
    )


@api_bp.get("/game/audio/<int:word_id>")
@api_login_required
def game_audio(word_id: int):
    return word_audio(word_id)


@api_bp.post("/game/answer")
@api_login_required
def game_answer():
    """Body: {"id": int, "answer": str} -> {"correct": bool, "word": str | null}.

    The word is only included when the guess is correct, so a wrong guess can
    be retried without giving the spelling away.
    """
    word, data, error = _json_word_id()

    if error is not None:
        return error

    if word is None or not isinstance(data, dict):
        return _error("Invalid word request.", 400)

    answer = data.get("answer")

    if not isinstance(answer, str):
        return _error("Expected a string 'answer'.", 400)

    if len(answer) > MAX_ANSWER_LENGTH:
        return _error("Answer is too long.", 400)

    practice = data.get("practice")
    if practice is not None and practice != "missed":
        return _error("Unknown practice set.", 400)
    if practice == "missed" and not isinstance(data.get("had_mistake"), bool):
        return _error("Expected whether the word was missed earlier in this set.", 400)

    spelling = word["spelling"]

    if not isinstance(spelling, str) or not spelling:
        return _error("The word has invalid spelling data.", 500)

    correct = answer.strip().lower() == spelling.lower()
    if not correct or practice == "missed":
        with game_database() as db:
            if not correct:
                remember_missed_words(db, get_current_user()["id"], [spelling])
            elif not data["had_mistake"]:
                db.execute("DELETE FROM missed_word_history WHERE user_id = ? AND spelling = ?",
                           (get_current_user()["id"], spelling))

    return jsonify(
        correct=correct,
        word=spelling if correct else None,
    )


@api_bp.post("/game/reveal")
@api_login_required
def game_reveal():
    """Body: {"id": int} -> {"word": str}. For the "Show answer" button."""
    word, _, error = _json_word_id()

    if error is not None:
        return error

    if word is None:
        return _error("Unknown word.", 404)

    with game_database() as db:
        remember_missed_words(db, get_current_user()["id"], [word["spelling"]])
    return jsonify(word=word["spelling"])


@api_bp.get("/game/missed-words")
@api_login_required
def missed_words():
    response = jsonify(words=get_recent_missed_words(get_current_user()["id"]))
    response.headers["Cache-Control"] = "no-store"
    return response


@api_bp.post("/words")
@api_login_required
def add_word():
    user = get_current_user()

    if user is None:
        return _error("Please log in to continue.", 401)

    if user["role"] != ADMIN:
        return _error("Admin access required.", 403)

    form = AddWordForm()

    if not form.validate_on_submit():
        return jsonify(
            error="Please check the submitted fields.",
            errors=form.errors,
        ), 400

    # The form filters already normalize these values.
    spelling = cast(str, form.word.data)
    difficulty = cast(str, form.difficulty.data)
    definition = cast(str, form.definition.data)
    recording = cast(FileStorage | None, form.sound.data)

    with game_database() as db:
        existing = db.execute(
            "SELECT id FROM words WHERE spelling = ?",
            (spelling,),
        ).fetchone()

    if existing:
        return _error("That word is already in the library.", 409)

    try:
        entry = dictionary.lookup(spelling)
    except dictionary.WordNotFound:
        entry = {"definitions": [], "audio": None}
    except dictionary.DictionaryError as error:
        return _dictionary_failure(error)

    has_api_audio = bool(entry["audio"])

    definition = definition or next(
        (
            text.strip()
            for text in entry["definitions"] if isinstance(text, str) and text.strip()
        ),
        ""
    )

    definition_required = not definition
    recording_required = not has_api_audio and not recording

    if definition_required or recording_required:
        return jsonify(
            error="Please provide the missing word details.",
            definition_required=definition_required,
            recording_required=recording_required
        ), 422

    audio = None
    mimetype = None

    if not has_api_audio:
        if recording is None or not recording.filename:
            return jsonify(
                error="Please upload a pronounciation recording.",
                recording_required=True
            ), 422
        
        recording.stream.seek(0)
        audio = recording.stream.read()

        extension = recording.filename.rsplit(".", 1)[-1].lower()
        mimetype = {
            "mp3": "audio/mpeg",
            "wav": "audio/wav",
            "ogg": "audio/ogg",
        }[extension]

    try:
        with game_database() as db:
            cursor = db.execute(
                """
                INSERT INTO words (
                    spelling, difficulty, definition,
                    recording_audio, recording_mimetype
                )
                VALUES (?, ?, ?, ?, ?)
                """,
                (spelling, difficulty, definition, audio, mimetype),
            )
            word_id = cursor.lastrowid

    except sqlite3.IntegrityError:
        return _error("That word is already in the library.", 409)


    return jsonify(
        id=word_id,
        word=spelling,
        difficulty=difficulty,
        pronunciation_source="api" if has_api_audio else "upload",
    ), 201


@api_bp.delete("/words/<int:word_id>")
@api_login_required
def delete_word(word_id):
    user = get_current_user()
    if user["role"] != ADMIN:
        return _error("Admin access required.", 403)
    if parse_list_id(word_id) is None:
        return _error("Word not found.", 404)
    with game_database() as db:
        db.execute("BEGIN IMMEDIATE")
        word = db.execute(f"""
            SELECT words.spelling FROM words
            WHERE words.id = :word_id AND {WORD_LIBRARY_ACCESS}
        """, {"word_id": word_id, "user_id": user["id"]}).fetchone()
        if word is None:
            return _error("Word not found in the shared library or your lists.", 404)
        db.execute("INSERT OR IGNORE INTO deleted_words (spelling) VALUES (?)", (word["spelling"],))
        db.execute("DELETE FROM missed_word_history WHERE spelling = ?", (word["spelling"],))
        # List memberships cascade; frozen multiplayer prompts have their own
        # definitions and recordings and remain playable after library deletion.
        db.execute("DELETE FROM words WHERE id = ?", (word_id,))
    return jsonify(deleted=True)


@api_bp.get("/word-lists")
@api_login_required
def list_word_lists():
    return _prompt_response(lists=get_word_lists(user_id=get_current_user()["id"]))


@api_bp.post("/word-lists")
@api_login_required
def create_word_list():
    return _save_word_list()


@api_bp.put("/word-lists/<int:list_id>")
@api_login_required
def update_word_list(list_id):
    return _save_word_list(list_id)


@api_bp.delete("/word-lists/<int:list_id>")
@api_login_required
def delete_word_list(list_id):
    if parse_list_id(list_id) is None:
        return _error("Word list not found.", 404)
    user = get_current_user()
    with game_database() as db:
        db.execute("BEGIN IMMEDIATE")
        selected = db.execute("SELECT owner_id, is_shared FROM word_lists WHERE id = ?", (list_id,)).fetchone()
        if selected is None:
            return _error("Word list not found.", 404)
        if not can_delete_word_list(user, selected):
            return _error("You can only delete your own lists. Admins can also delete shared lists.", 403)
        # Memberships cascade; reusable words, missed history and frozen matches
        # stay intact when the custom list is removed.
        db.execute("DELETE FROM word_lists WHERE id = ?", (list_id,))
    return jsonify(deleted=True)


def _save_word_list(list_id=None):
    user = get_current_user()
    creating = list_id is None
    if not creating:
        with game_database() as db:
            selected = db.execute("SELECT * FROM word_lists WHERE id = ?", (list_id,)).fetchone()
        if selected is None:
            return _error("Word list not found.", 404)
        if not can_edit_word_list(user, selected):
            return _error("You can only edit word lists you created.", 403)
    is_shared = user["role"] == ADMIN if creating else bool(selected["is_shared"])
    data = request.get_json(silent=True)
    if not isinstance(data, dict):
        return _error("Send a JSON body.", 400)
    name = data.get("name")
    if not isinstance(name, str) or not 1 <= len(name := " ".join(name.split())) <= 80:
        return _error("Enter a list name between 1 and 80 characters.", 400)
    try:
        spellings = word_lists.parse_words(data.get("words"))
    except ValueError as error:
        return _error(str(error), 400)

    with game_database() as db:
        scope = "is_shared = 1" if is_shared else "is_shared = 0 AND owner_id = ?"
        parameters = (name, list_id or 0) if is_shared else (name, list_id or 0, user["id"])
        if db.execute(f"SELECT id FROM word_lists WHERE name = ? AND id != ? AND {scope}", parameters).fetchone():
            return _error("A word list with this name already exists.", 409)
        placeholders = ",".join("?" for _ in spellings)
        existing = {
            row["spelling"].lower(): dict(row)
            for row in db.execute(f"SELECT * FROM words WHERE spelling IN ({placeholders})", spellings)
        }

    try:
        prepared = word_lists.prepare_words(spellings, existing)
    except dictionary.DictionaryError as error:
        return _dictionary_failure(error)
    errors = [{"word": item["word"], "error": item["error"]} for item in prepared if "error" in item]
    if errors:
        return jsonify(error="Nothing was saved. Fix these words and try again.", word_errors=errors), 422

    try:
        with game_database() as db:
            # The whole edit commits together, preserving the old list on failure.
            if creating:
                cursor = db.execute("INSERT INTO word_lists (name, owner_id, is_shared) VALUES (?, ?, ?)",
                                    (name, user["id"], is_shared))
                list_id = cursor.lastrowid
            else:
                selected = db.execute("SELECT * FROM word_lists WHERE id = ?", (list_id,)).fetchone()
                if selected is None:
                    return _error("Word list not found.", 404)
                if not can_edit_word_list(user, selected):
                    return _error("You can only edit word lists you created.", 403)
                db.execute("UPDATE word_lists SET name = ? WHERE id = ?", (name, list_id))
                db.execute("DELETE FROM word_list_words WHERE list_id = ?", (list_id,))
            for position, item in enumerate(prepared):
                db.execute("""
                    INSERT INTO words (spelling, definition, recording_audio, recording_mimetype)
                    VALUES (?, ?, ?, ?)
                    ON CONFLICT(spelling) DO UPDATE SET
                        definition = CASE WHEN trim(COALESCE(words.definition, '')) = ''
                            THEN excluded.definition ELSE words.definition END,
                        recording_audio = COALESCE(words.recording_audio, excluded.recording_audio),
                        recording_mimetype = COALESCE(words.recording_mimetype, excluded.recording_mimetype)
                """, (item["word"], item["definition"], item["audio"], item["mimetype"]))
                word_id = db.execute("SELECT id FROM words WHERE spelling = ?", (item["word"],)).fetchone()["id"]
                db.execute("INSERT INTO word_list_words (list_id, word_id, position) VALUES (?, ?, ?)",
                           (list_id, word_id, position))
    except sqlite3.IntegrityError:
        return _error("A word list with this name already exists.", 409)
    return jsonify(id=list_id, name=name, word_count=len(prepared)), 201 if creating else 200


@api_bp.get("/words/<int:word_id>/audio")
@api_login_required
def word_audio(word_id: int):
    with game_database() as db:
        word = get_visible_word(db, word_id, get_current_user()["id"])

    if word is None:
        return _error("Unknown word.", 404)

    # Prefer the recording stored in SQLite.
    if word["recording_audio"] is not None:
        return Response(
            word["recording_audio"],
            mimetype=word["recording_mimetype"] or "application/octet-stream",
            headers={"Cache-Control": "no-store"},
        )

    # Otherwise use Merriam-Webster pronunciation.
    try:
        entry = dictionary.lookup(word["spelling"])

        if not entry["audio"]:
            return _error("No pronunciation is available.", 404)

        audio = dictionary.fetch_audio(entry["audio"])

    except dictionary.WordNotFound:
        return _error("No pronunciation is available.", 404)

    except dictionary.DictionaryError as error:
        return _dictionary_failure(error)

    return Response(
        audio,
        mimetype="audio/mpeg",
        headers={"Cache-Control": "no-store"},
    )
