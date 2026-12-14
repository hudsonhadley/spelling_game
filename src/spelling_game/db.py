import sqlite3
from contextlib import contextmanager
from pathlib import Path

from flask import current_app

from spelling_game.word_bank import WORDS

MISSED_WORD_LIMIT = 25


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
    db.execute("PRAGMA foreign_keys = ON")

    try:
        with db:
            yield db
    finally:
        db.close()

WORDS_SCHEMA = """
    CREATE TABLE IF NOT EXISTS words (
        id INTEGER PRIMARY KEY,
        spelling TEXT NOT NULL UNIQUE COLLATE NOCASE,
        difficulty TEXT CHECK (difficulty IN ('easy', 'medium', 'hard')),
        definition TEXT,
        recording_audio BLOB,
        recording_mimetype TEXT
    )
"""


def get_word_lists(*, owner_id=None, include_unowned=False):
    where = ""
    parameters = ()
    if owner_id is not None:
        where = "WHERE lists.owner_id = ?"
        parameters = (owner_id,)
        if include_unowned:
            where += " OR lists.owner_id IS NULL"
    with game_database() as db:
        rows = db.execute(f"""
            SELECT lists.id, lists.name, COUNT(members.word_id) AS word_count
            FROM word_lists AS lists
            LEFT JOIN word_list_words AS members ON members.list_id = lists.id
            {where}
            GROUP BY lists.id
            ORDER BY lists.name COLLATE NOCASE
        """, parameters).fetchall()
    return [dict(row) for row in rows]


def parse_list_id(raw):
    try:
        value = int(raw)
    except (ValueError, TypeError):
        return None
    return value if 0 < value <= 2**63 - 1 else None


def get_missed_word_count(user_id):
    """Count the account's saved misses that are available for practice."""
    if user_id is None:
        return 0
    with game_database() as db:
        return db.execute("""
            SELECT COUNT(*) FROM missed_word_history AS history
            JOIN words ON words.spelling = history.spelling
            WHERE history.user_id = ?
        """, (user_id,)).fetchone()[0]


def remember_missed_words(db, user_id, spellings):
    """Keep each word once, moving repeated misses to the newest position."""
    for spelling in spellings:
        db.execute("DELETE FROM missed_word_history WHERE user_id = ? AND spelling = ?", (user_id, spelling))
        db.execute("INSERT INTO missed_word_history (user_id, spelling) VALUES (?, ?)", (user_id, spelling))
    db.execute("""
        DELETE FROM missed_word_history WHERE user_id = ? AND id NOT IN (
            SELECT id FROM missed_word_history WHERE user_id = ? ORDER BY id DESC LIMIT ?
        )
    """, (user_id, user_id, MISSED_WORD_LIMIT))


def init_game_database():
    with game_database() as db:
        # Keep schema migration and seeding in one transaction, including DDL.
        db.execute("BEGIN")
        db.execute(WORDS_SCHEMA)
        columns = db.execute("PRAGMA table_info(words)").fetchall()
        if any(column["name"] == "difficulty" and column["notnull"] for column in columns):
            # Named-list words do not need an arbitrary easy/medium/hard label.
            # Preserve every existing id, definition and uploaded recording.
            db.execute("ALTER TABLE words RENAME TO words_before_lists")
            db.execute(WORDS_SCHEMA)
            db.execute("""
                INSERT INTO words (id, spelling, difficulty, definition, recording_audio, recording_mimetype)
                SELECT id, spelling, difficulty, definition, recording_audio, recording_mimetype
                FROM words_before_lists
            """)
            db.execute("DROP TABLE words_before_lists")

        db.execute("""
            CREATE TABLE IF NOT EXISTS word_lists (
                id INTEGER PRIMARY KEY,
                name TEXT NOT NULL UNIQUE COLLATE NOCASE
                    CHECK (length(name) BETWEEN 1 AND 80),
                owner_id INTEGER
            )
        """)
        if "owner_id" not in {column["name"] for column in db.execute("PRAGMA table_info(word_lists)")}:
            # Earlier lists have no recorded creator; admins can maintain them.
            db.execute("ALTER TABLE word_lists ADD COLUMN owner_id INTEGER")
        db.execute("CREATE INDEX IF NOT EXISTS word_lists_owner ON word_lists(owner_id)")
        db.execute("""
            CREATE TABLE IF NOT EXISTS word_list_words (
                list_id INTEGER NOT NULL REFERENCES word_lists(id) ON DELETE CASCADE,
                word_id INTEGER NOT NULL REFERENCES words(id) ON DELETE CASCADE,
                position INTEGER NOT NULL,
                PRIMARY KEY (list_id, word_id)
            )
        """)

        db.execute("""
            CREATE TABLE IF NOT EXISTS missed_word_history (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                user_id INTEGER NOT NULL,
                spelling TEXT NOT NULL COLLATE NOCASE,
                UNIQUE (user_id, spelling)
            )
        """)

        db.execute("""
            CREATE TABLE IF NOT EXISTS multiplayer_games (
                code TEXT PRIMARY KEY CHECK (length(code) = 4 AND code NOT GLOB '*[^A-Z]*'),
                selection_name TEXT NOT NULL
            )
        """)
        db.execute("""
            CREATE TABLE IF NOT EXISTS multiplayer_players (
                code TEXT NOT NULL REFERENCES multiplayer_games(code) ON DELETE CASCADE,
                user_id INTEGER NOT NULL,
                name TEXT NOT NULL,
                seat INTEGER NOT NULL CHECK (seat IN (1, 2)),
                PRIMARY KEY (code, user_id),
                UNIQUE (code, seat)
            )
        """)
        db.execute("""
            CREATE TABLE IF NOT EXISTS multiplayer_words (
                code TEXT NOT NULL REFERENCES multiplayer_games(code) ON DELETE CASCADE,
                position INTEGER NOT NULL,
                spelling TEXT NOT NULL,
                definition TEXT NOT NULL,
                audio BLOB NOT NULL,
                mimetype TEXT NOT NULL,
                PRIMARY KEY (code, position)
            )
        """)
        db.execute("""
            CREATE TABLE IF NOT EXISTS multiplayer_answers (
                code TEXT NOT NULL,
                user_id INTEGER NOT NULL,
                position INTEGER NOT NULL,
                answer TEXT NOT NULL,
                PRIMARY KEY (code, user_id, position),
                FOREIGN KEY (code, user_id) REFERENCES multiplayer_players(code, user_id),
                FOREIGN KEY (code, position) REFERENCES multiplayer_words(code, position)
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
