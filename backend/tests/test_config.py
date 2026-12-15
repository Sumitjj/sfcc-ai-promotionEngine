from pathlib import Path

import pytest
from pydantic import ValidationError

from app.config import Settings


def test_defaults_and_legacy_environment_are_isolated(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    monkeypatch.chdir(tmp_path)
    monkeypatch.delenv("PROMO_APP_ENVIRONMENT", raising=False)
    monkeypatch.delenv("PROMO_APP_LOG_LEVEL", raising=False)
    monkeypatch.setenv("PORT", "3000")
    (tmp_path / ".env").write_text("SFCC_CLIENT_SECRET=legacy-test-value\n", encoding="utf-8")

    settings = Settings()

    assert settings.environment == "local"
    assert settings.log_level == "INFO"
    assert settings.sfcc is None
    assert "legacy-test-value" not in repr(settings.model_dump())


def test_environment_variables_override_local_dotenv(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    monkeypatch.chdir(tmp_path)
    (tmp_path / ".env").write_text(
        "PROMO_APP_ENVIRONMENT=development\nPROMO_APP_LOG_LEVEL=WARNING\n", encoding="utf-8"
    )
    monkeypatch.setenv("PROMO_APP_ENVIRONMENT", "testing")
    monkeypatch.delenv("PROMO_APP_LOG_LEVEL", raising=False)

    settings = Settings()

    assert settings.environment == "testing"
    assert settings.log_level == "WARNING"


@pytest.mark.parametrize("variable", ["PROMO_APP_ENVIRONMENT", "PROMO_APP_LOG_LEVEL"])
def test_invalid_config_fails_without_logging_input(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path, variable: str
) -> None:
    monkeypatch.chdir(tmp_path)
    monkeypatch.setenv(variable, "never-print-this-config-value")

    with pytest.raises(ValidationError) as error:
        Settings()

    assert "never-print-this-config-value" not in str(error.value)
