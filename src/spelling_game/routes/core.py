"""Routes that render the site's main HTML pages."""

from flask import render_template

from spelling_game.db import game_database
from spelling_game.routes import core_bp
from spelling_game.routes.auth import admin_required, login_required


@core_bp.get("/")
def main():
    """Public home page."""
    return render_template("main.html")


@core_bp.get("/game")
@login_required
def game():
    """The spelling game. Any logged-in user."""
    return render_template("game.html")


@core_bp.get("/words")
@admin_required
def words():
    """Word list management. Admins only."""
    with game_database() as db:
        rows = db.execute("""
            SELECT spelling AS word, difficulty
            FROM words
            ORDER BY id
        """).fetchall()

    built_in_words = [dict(row) for row in rows]
    
    return render_template("words.html", built_in_words=built_in_words)
