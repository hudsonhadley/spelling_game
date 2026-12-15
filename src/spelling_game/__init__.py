"""Spelling game Flask application package."""

from typing import Any

from flask_wtf.csrf import CSRFProtect

csrf = CSRFProtect()


def create_app(config: Any = None):
    """Application factory: build and configure the Flask app.

    `config` is a config object or class; if omitted, get_config() supplies it.
    """
    from flask import Flask, request

    flask_app = Flask(__name__)

    if config is None:
        from .config import get_config

        config = get_config()
    flask_app.config.from_object(config)

    @flask_app.after_request
    def refresh_client_modules(response):
        # Entry scripts and their imported helpers must come from the same build.
        if request.endpoint == "static" and request.view_args.get("filename", "").startswith("dist/"):
            response.headers["Cache-Control"] = "no-store"
        return response

    if flask_app.config.get("MAX_CONTENT_LENGTH") is None:
        flask_app.config["MAX_CONTENT_LENGTH"] = 2 * 1024 * 1024

    # Rejects POST/PUT/PATCH/DELETE requests that lack a valid CSRF token.
    # Forms must include {{ csrf_token() }}; fetch() calls must send it in an
    # "X-CSRFToken" header.
    csrf.init_app(flask_app)

    from .routes import register_blueprints

    register_blueprints(flask_app)

    from .db import init_game_database

    with flask_app.app_context():
        init_game_database()

    return flask_app
