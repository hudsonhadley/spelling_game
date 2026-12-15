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


WORD_LISTS_SCHEMA = """
    CREATE TABLE IF NOT EXISTS {table} (
        id INTEGER PRIMARY KEY,
        name TEXT NOT NULL COLLATE NOCASE CHECK (length(name) BETWEEN 1 AND 80),
        owner_id INTEGER,
        is_shared INTEGER NOT NULL DEFAULT 1 CHECK (is_shared IN (0, 1)),
        CHECK (is_shared = 1 OR owner_id IS NOT NULL)
    )
"""

WORD_LIST_MEMBERS_SCHEMA = """
    CREATE TABLE IF NOT EXISTS {table} (
        list_id INTEGER NOT NULL REFERENCES {lists_table}(id) ON DELETE CASCADE,
        word_id INTEGER NOT NULL REFERENCES words(id) ON DELETE CASCADE,
        position INTEGER NOT NULL,
        PRIMARY KEY (list_id, word_id)
    )
"""

WORD_LIBRARY_ACCESS = """
    (words.difficulty IS NOT NULL OR EXISTS (
        SELECT 1 FROM word_list_words AS members
        JOIN word_lists AS lists ON lists.id = members.list_id
        WHERE members.word_id = words.id AND (lists.is_shared = 1 OR lists.owner_id = :user_id)
    ))
"""

WORD_ACCESS = f"""
    ({WORD_LIBRARY_ACCESS} OR EXISTS (
        SELECT 1 FROM missed_word_history AS history
        WHERE history.spelling = words.spelling AND history.user_id = :user_id
    ))
"""


def get_visible_word(db, word_id, user_id):
    return db.execute(f"SELECT words.* FROM words WHERE id = :word_id AND {WORD_ACCESS}",
                      {"word_id": word_id, "user_id": user_id}).fetchone()


def get_word_list(db, list_id, user_id=None):
    """Return only a shared list or one belonging to this account."""
    return db.execute("""
        SELECT * FROM word_lists
        WHERE id = ? AND (is_shared = 1 OR owner_id = ?)
    """, (list_id, user_id)).fetchone()


def get_word_lists(*, user_id=None, owner_id=None, include_unowned=False):
    where = "WHERE lists.is_shared = 1 OR lists.owner_id = ?"
    parameters = (user_id,)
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


def _init_word_lists(db):
    db.execute(WORD_LISTS_SCHEMA.format(table="word_lists"))
    columns = {column["name"] for column in db.execute("PRAGMA table_info(word_lists)")}
    if "owner_id" not in columns:
        db.execute("ALTER TABLE word_lists ADD COLUMN owner_id INTEGER")
    db.execute(WORD_LIST_MEMBERS_SCHEMA.format(table="word_list_words", lists_table="word_lists"))
    if "is_shared" not in columns:
        from spelling_game.routes.auth import ADMIN, _accounts

        with _accounts() as accounts:
            admins = [row[0] for row in accounts.execute("SELECT id FROM users WHERE role = ?", (ADMIN,))]
        # Replace the global name constraint while keeping ids, membership and
        # foreign keys intact. Existing admin and unowned lists stay shared.
        db.execute(WORD_LISTS_SCHEMA.format(table="word_lists_migrated"))
        shared = "owner_id IS NULL"
        if admins:
            shared += f" OR owner_id IN ({','.join('?' for _ in admins)})"
        db.execute(f"""
            INSERT INTO word_lists_migrated (id, name, owner_id, is_shared)
            SELECT id, name, owner_id, CASE WHEN {shared} THEN 1 ELSE 0 END FROM word_lists
        """, admins)
        db.execute(WORD_LIST_MEMBERS_SCHEMA.format(table="word_list_words_migrated", lists_table="word_lists_migrated"))
        db.execute("INSERT INTO word_list_words_migrated SELECT list_id, word_id, position FROM word_list_words")
        db.execute("DROP TABLE word_list_words")
        db.execute("DROP TABLE word_lists")
        db.execute("ALTER TABLE word_lists_migrated RENAME TO word_lists")
        db.execute("ALTER TABLE word_list_words_migrated RENAME TO word_list_words")
    db.execute("CREATE INDEX IF NOT EXISTS word_lists_owner ON word_lists(owner_id)")
    db.execute("CREATE UNIQUE INDEX IF NOT EXISTS word_lists_shared_name ON word_lists(name) WHERE is_shared = 1")
    db.execute("CREATE UNIQUE INDEX IF NOT EXISTS word_lists_personal_name ON word_lists(owner_id, name) WHERE is_shared = 0")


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


def get_recent_missed_words(user_id):
    if user_id is None:
        return []
    with game_database() as db:
        return [row["spelling"] for row in db.execute("""
            SELECT history.spelling FROM missed_word_history AS history
            JOIN words ON words.spelling = history.spelling
            WHERE history.user_id = ? ORDER BY history.id DESC LIMIT ?
        """, (user_id, MISSED_WORD_LIMIT))]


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

        _init_word_lists(db)

        db.execute("""
            CREATE TABLE IF NOT EXISTS missed_word_history (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                user_id INTEGER NOT NULL,
                spelling TEXT NOT NULL COLLATE NOCASE,
                UNIQUE (user_id, spelling)
            )
        """)

        # Built-in words are seeded on startup; remember deliberate deletions.
        db.execute("""
            CREATE TABLE IF NOT EXISTS deleted_words (
                spelling TEXT PRIMARY KEY COLLATE NOCASE
            )
        """)

        db.execute("""
            CREATE TABLE IF NOT EXISTS multiplayer_games (
                code TEXT PRIMARY KEY CHECK (length(code) = 4 AND code NOT GLOB '*[^A-Z]*'),
                selection_name TEXT NOT NULL
            )
        """)
        game_columns = {column["name"] for column in db.execute("PRAGMA table_info(multiplayer_games)")}
        if "host_last_seen" not in game_columns:
            db.execute("ALTER TABLE multiplayer_games ADD COLUMN host_last_seen REAL NOT NULL DEFAULT 0")
            db.execute("UPDATE multiplayer_games SET host_last_seen = unixepoch()")
        if "host_departed_at" not in game_columns:
            db.execute("ALTER TABLE multiplayer_games ADD COLUMN host_departed_at REAL")
        if "host_left" not in game_columns:
            db.execute("ALTER TABLE multiplayer_games ADD COLUMN host_left INTEGER NOT NULL DEFAULT 0 CHECK (host_left IN (0, 1))")
        db.execute("""
            CREATE TABLE IF NOT EXISTS multiplayer_rematches (
                previous_code TEXT PRIMARY KEY REFERENCES multiplayer_games(code) ON DELETE CASCADE,
                next_code TEXT UNIQUE REFERENCES multiplayer_games(code),
                guest_ready INTEGER NOT NULL DEFAULT 0 CHECK (guest_ready IN (0, 1))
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

        deleted = {row["spelling"].lower() for row in db.execute("SELECT spelling FROM deleted_words")}
        db.executemany(
            """
            INSERT INTO words (spelling, difficulty)
            VALUES (?, ?)
            ON CONFLICT(spelling) DO NOTHING
            """,
            [(word.text, word.difficulty) for word in WORDS if word.text.lower() not in deleted]
        )
