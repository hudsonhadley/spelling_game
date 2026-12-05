"""Flask-WTF forms for login and account creation."""

from flask_wtf import FlaskForm
from flask_wtf.file import FileAllowed, FileField
from wtforms import BooleanField, PasswordField, StringField, SubmitField, SelectField, TextAreaField
from wtforms.validators import DataRequired, EqualTo, InputRequired, Length, Optional

from .fields import NormalizedEmailField
from .validators import strong_password, valid_email, valid_spelling, valid_recording

from spelling_game.word_bank import DIFFICULTIES


class LoginForm(FlaskForm):
    email = NormalizedEmailField("Email address", validators=[DataRequired(), Length(max=254), valid_email])
    password = PasswordField("Password", validators=[InputRequired(), Length(max=128)])
    remember = BooleanField("Remember me")
    submit = SubmitField("Log in")


class SignupForm(FlaskForm):
    name = StringField("Name", filters=[lambda value: value.strip() if value else value], validators=[DataRequired(), Length(max=80)])
    email = NormalizedEmailField("Email address", validators=[DataRequired(), Length(max=254), valid_email])
    password = PasswordField("Password", validators=[InputRequired(), Length(min=8, max=128, message="Use between 8 and 128 characters."), strong_password])
    confirm_password = PasswordField("Confirm password", validators=[InputRequired(), EqualTo("password", message="Passwords must match.")])
    submit = SubmitField("Create account")

class AddWordForm(FlaskForm):
    word = StringField(
        "Word",
        filters=[lambda value: value.strip().lower() if value else value],
        validators=[
            InputRequired(message="Enter a word."),
            Length(max=60),
            valid_spelling,
        ],
    )

    difficulty = SelectField(
        "Difficulty",
        choices=[(value, value.title()) for value in DIFFICULTIES],
        validators=[InputRequired(message="Choose a difficulty.")],
    )

    definition = TextAreaField(
        "Definition",
        filters=[lambda value: value.strip() if value else value],
        validators=[
            InputRequired(message="Enter a definition."),
            Length(min=1, max=1000),
        ],
    )

    sound = FileField(
        "Pronunciation recording",
        validators=[
            Optional(),
            FileAllowed(
                ["mp3", "wav", "ogg"],
                "Upload an MP3, WAV, or OGG recording.",
            ),
            valid_recording,
        ],
    )

    submit = SubmitField("Add word")