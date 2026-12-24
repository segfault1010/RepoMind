from pathlib import Path
from typing import Literal
from urllib.parse import urlsplit

from cryptography.fernet import Fernet
from pydantic import Field, model_validator
from pydantic_settings import BaseSettings, SettingsConfigDict
from redis import Redis
from redis.backoff import NoBackoff
from redis.retry import Retry
from sqlalchemy import create_engine
from sqlalchemy.orm import Session


class Settings(BaseSettings):
    model_config = SettingsConfigDict(
        env_file=Path(__file__).resolve().parents[2] / ".env",
        extra="ignore",
        hide_input_in_errors=True,
    )
    database_url: str
    redis_url: str
    require_github_auth: bool = False
    ollama_base_url: Literal["http://127.0.0.1:11434", "http://ollama:11434"] = (
        "http://127.0.0.1:11434"
    )
    indexing_capacity: int = Field(default=32, ge=1, le=1000)
    github_token: str = ""
    github_app_client_id: str = ""
    github_app_client_secret: str = ""
    github_app_slug: str = Field(default="", pattern=r"^[A-Za-z0-9-]*$")
    github_webhook_secret: str = ""
    session_encryption_key: str = ""
    workspace_origin: str = "http://127.0.0.1:3000"

    @model_validator(mode="after")
    def validate_app(self):
        fields = (
            self.github_app_client_id,
            self.github_app_client_secret,
            self.github_app_slug,
            self.github_webhook_secret,
            self.session_encryption_key,
        )
        if self.require_github_auth and (
            not all(fields) or not self.workspace_origin.startswith("https://")
        ):
            raise ValueError(
                "Hosted workspaces require GitHub App credentials and HTTPS"
            )
        if any(fields):
            if not all(value.strip() for value in fields):
                raise ValueError("Incomplete GitHub App configuration")
            Fernet(self.session_encryption_key)
            origin = urlsplit(self.workspace_origin)
            if (
                not origin.hostname
                or origin.username is not None
                or self.workspace_origin != f"{origin.scheme}://{origin.netloc}"
                or not (
                    origin.scheme == "https"
                    or (
                        origin.scheme == "http"
                        and origin.hostname in {"127.0.0.1", "localhost"}
                    )
                )
            ):
                raise ValueError("Use an HTTPS workspace origin or loopback HTTP")
        return self


settings = Settings()
engine = create_engine(
    settings.database_url,
    pool_pre_ping=True,
    pool_timeout=3,
    connect_args={"connect_timeout": 3},
    hide_parameters=True,
)
queue = Redis.from_url(
    settings.redis_url,
    socket_connect_timeout=2,
    socket_timeout=2,
    retry=Retry(NoBackoff(), 0),
)


def get_session():
    with Session(engine) as session:
        yield session
