import sqlite3
from contextlib import contextmanager
from pathlib import Path

from flask import current_app

@contextmanager
def game_database():
    path = Path(
        current_app.config.get(
            "GAME_DATABASE",
        Path(current_app.instance_path) / "game.sqlite3",
        )
    )

    path.parent.mkdir(parents=True, exist_ok=True)

    db = sqlite3.connect(path)
    db.row_factory = sqlite3.Row

    try:
        with db:
            yield db
    finally:
        db.close()



from spelling_game.word_bank import WORDS

def init_game_database():
    with game_database() as db:
        db.execute("""
            CREATE TABLE IF NOT EXISTS words (
                id INTEGER PRIMARY KEY,
                spelling TEXT NOT NULL UNIQUE COLLATE NOCASE, 
                difficulty TEXT NOT NULL
                    CHECK (difficulty in ('easy', 'medium', 'hard')),
                definition TEXT,
                recording_audio BLOB,
                recording_mimetype TEXT
            )
        """)

        db.executemany(
            """
            INSERT INTO words (spelling, difficulty)
            VALUES (?, ?)
            ON CONFLICT(spelling) DO NOTHING
            """,
            [(word.text, word.difficulty) for word in WORDS]
        )
