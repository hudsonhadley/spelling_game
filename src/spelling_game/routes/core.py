"""Routes that render the site's main HTML pages."""

from flask import abort, flash, redirect, render_template, request, url_for

from spelling_game.db import game_database, get_missed_word_count, get_word_lists, parse_list_id
from spelling_game.routes import core_bp
from spelling_game.routes.auth import ADMIN, admin_required, can_edit_word_list, get_current_user, login_required
from spelling_game.word_bank import DIFFICULTIES


@core_bp.get("/")
def main():
    """Public home page."""
    user = get_current_user()
    return render_template(
        "main.html",
        word_lists=get_word_lists(),
        missed_word_count=get_missed_word_count(user["id"] if user else None),
    )


def _empty_missed_practice_redirect():
    flash("No missed words yet. Play another list to build your recent missed words.", "info")
    return redirect(url_for("core.main"))


@core_bp.get("/play")
def play():
    """Start the selected difficulty or named list from the home page."""
    selection = request.args.get("selection", "")
    if selection in DIFFICULTIES:
        destination = url_for("core.game", difficulty=selection)
    elif selection == "missed":
        destination = url_for("core.game", practice="missed")
    elif selection.startswith("list:"):
        list_id = parse_list_id(selection[5:])
        if list_id is None:
            abort(400)
        with game_database() as db:
            if db.execute("SELECT id FROM word_lists WHERE id = ?", (list_id,)).fetchone() is None:
                abort(404)
        destination = url_for("core.game", list_id=list_id)
    else:
        abort(400)
    user = get_current_user()
    if user is None:
        return redirect(url_for("auth.login", next=destination))
    if selection == "missed" and not get_missed_word_count(user["id"]):
        return _empty_missed_practice_redirect()
    return redirect(destination)


@core_bp.get("/game")
@login_required
def game():
    """The spelling game. Any logged-in user."""
    practice = request.args.get("practice")
    if practice is not None and (practice != "missed" or "list_id" in request.args):
        abort(400)
    if practice == "missed" and not get_missed_word_count(get_current_user()["id"]):
        return _empty_missed_practice_redirect()
    if "list_id" in request.args:
        list_id = parse_list_id(request.args["list_id"])
        if list_id is None:
            abort(400)
        with game_database() as db:
            if db.execute("SELECT id FROM word_lists WHERE id = ?", (list_id,)).fetchone() is None:
                abort(404)
    return render_template("game.html")


@core_bp.get("/word-lists")
@core_bp.get("/word-lists/<int:list_id>/edit")
@login_required
def my_word_lists(list_id=None):
    """Create lists and edit only lists belonging to the current account."""
    user = get_current_user()
    selected = None
    spellings = []
    if list_id is not None:
        with game_database() as db:
            selected = db.execute("SELECT * FROM word_lists WHERE id = ?", (list_id,)).fetchone()
            if selected is None:
                abort(404)
            if not can_edit_word_list(user, selected):
                abort(403)
            spellings = [row["spelling"] for row in db.execute("""
                SELECT words.spelling FROM words
                JOIN word_list_words AS members ON members.word_id = words.id
                WHERE members.list_id = ? ORDER BY members.position
            """, (list_id,))]
    response = render_template(
        "word-lists.html",
        selected_list=selected,
        list_words="\n".join(spellings),
        word_lists=get_word_lists(owner_id=user["id"], include_unowned=user["role"] == ADMIN),
    )
    return response, {"Cache-Control": "no-store"}


@core_bp.get("/words")
@admin_required
def words():
    """Word list management. Admins only."""
    with game_database() as db:
        rows = db.execute("""
            SELECT
                id,
                spelling AS word,
                difficulty,
                recording_audio IS NOT NULL AS has_recording
            FROM words
            ORDER BY id
        """).fetchall()
        memberships = db.execute("SELECT list_id, word_id FROM word_list_words").fetchall()
    list_ids = {}
    for member in memberships:
        list_ids.setdefault(member["word_id"], []).append(member["list_id"])

    built_in_words = [
        {
            "id": row["id"],
            "word": row["word"],
            "difficulty": row["difficulty"],
            "has_recording": bool(row["has_recording"]),
            "list_ids": list_ids.get(row["id"], []),
            "audio_url": url_for(
                "api.word_audio",
                word_id=row["id"],
            ),
        }
        for row in rows
    ]

    return render_template(
        "words.html",
        built_in_words=built_in_words,
        word_lists=get_word_lists(),
        editable_list_ids={word_list["id"] for word_list in get_word_lists(
            owner_id=get_current_user()["id"], include_unowned=True,
        )},
    )
