"""Account validators that do not need additional third-party packages."""

import re

from wtforms.validators import ValidationError


def valid_email(form, field):
    """Check basic email syntax; this does not verify mailbox ownership."""
    if not re.fullmatch(r"[^\s@]+@[^\s@.]+(?:\.[^\s@.]+)+", field.data or ""):
        raise ValidationError("Enter a valid email address.")


def strong_password(form, field):
    """Require at least one letter and one digit for new passwords."""
    password = field.data or ""
    if not any(char.isalpha() for char in password) or not any(char.isdecimal() for char in password):
        raise ValidationError("Include at least one letter and one number in your password.")

def valid_spelling(form, field):
    """Allow English letters with internal hyphens or apostrophes."""
    if not re.fullmatch(r"[a-z]+(?:[-'][a-z]+)*", field.data or ""):
        raise ValidationError(
            "Use English letters, with optional hyphens or apostrophes."
        )

def valid_recording(form, field):
    """Check recording size and basic audio file signatures."""
    recording = field.data
    if not recording:
        return

    stream = recording.stream
    original_position = stream.tell()

    try:
        stream.seek(0)
        audio = stream.read(1024 * 1024 + 1)
    finally:
        # Restore the position so the route can still read the file.
        stream.seek(original_position)

    if not audio:
        raise ValidationError("The recording must not be empty.")

    if len(audio) > 1024 * 1024:
        raise ValidationError("The recording must be no larger than 1 MB.")

    is_wav = audio.startswith(b"RIFF") and audio[8:12] == b"WAVE"
    is_ogg = audio.startswith(b"OggS")
    is_mp3 = audio.startswith(b"ID3") or (
        len(audio) >= 2
        and audio[0] == 0xFF
        and (audio[1] & 0xE0) == 0xE0
    )

    if not (is_wav or is_ogg or is_mp3):
        raise ValidationError("Upload an MP3, WAV, or OGG recording.")