"""Validate and prepare a bulk word list before saving anything to SQLite."""

import re
from concurrent.futures import ThreadPoolExecutor

from flask import current_app

from spelling_game import dictionary

MAX_LIST_WORDS = 50


def parse_words(raw):
    if isinstance(raw, str):
        raw = re.split(r"[\s,;]+", raw.strip())
    if not isinstance(raw, list) or any(not isinstance(word, str) for word in raw):
        raise ValueError("Enter words separated by commas or new lines.")

    words = list(dict.fromkeys(word.strip().lower() for word in raw if word.strip()))
    if not words:
        raise ValueError("Enter at least one word.")
    if len(words) > MAX_LIST_WORDS:
        raise ValueError(f"Use at most {MAX_LIST_WORDS} different words in one list.")
    invalid = [word for word in words if len(word) > 60 or not re.fullmatch(r"[a-z]+(?:[-'][a-z]+)*", word)]
    if invalid:
        raise ValueError("Use English letters with optional internal hyphens or apostrophes: " + ", ".join(invalid))
    return words


def prepare_words(words, existing):
    app = current_app._get_current_object()

    def prepare(spelling):
        # Each worker needs its own Flask context to read the dictionary API key.
        with app.app_context():
            saved = existing.get(spelling, {})
            definition = (saved.get("definition") or "").strip()
            audio = saved.get("recording_audio")
            mimetype = saved.get("recording_mimetype") or "audio/mpeg"
            try:
                if not definition or not audio:
                    entry = dictionary.lookup(spelling)
                    definition = definition or next(
                        (text.strip() for text in entry.get("definitions", []) if isinstance(text, str) and text.strip()),
                        "",
                    )
                    if not audio and entry.get("audio"):
                        audio = dictionary.fetch_audio(entry["audio"])
                        mimetype = "audio/mpeg"
            except dictionary.WordNotFound:
                return {"word": spelling, "error": "No dictionary entry was found."}

            if not definition or not audio:
                return {"word": spelling, "error": "No definition or pronunciation was found. Check the spelling, or add this word with a recording first."}
            return {"word": spelling, "definition": definition, "audio": audio, "mimetype": mimetype}

    # Resolve several independent words at once; only the request thread writes.
    with ThreadPoolExecutor(max_workers=4) as executor:
        results = list(executor.map(prepare, words))
    return results
