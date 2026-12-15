from enum import StrEnum
from typing import Annotated

from pydantic import BaseModel, ConfigDict, Field, SecretStr, StringConstraints


class Scope(StrEnum):
    PROMOTIONS = "sfcc.promotions"
    PROMOTIONS_WRITE = "sfcc.promotions.rw"
    CATALOGS = "sfcc.catalogs"
    OBJECT_DEFINITIONS = "sfcc.object-definitions"


class Site(BaseModel):
    model_config = ConfigDict(frozen=True, extra="forbid", hide_input_in_errors=True)

    short_code: Annotated[str, StringConstraints(pattern=r"^[a-z0-9]{8}$")]
    organization_id: Annotated[
        str, StringConstraints(pattern=r"^f_ecom_[a-z]{4}_(prd|stg|dev|s[0-9]{2}|[0-9]{3})$")
    ]
    site_id: Annotated[str, StringConstraints(strip_whitespace=True, min_length=1, max_length=32)]

    @property
    def tenant_id(self) -> str:
        return self.organization_id.removeprefix("f_ecom_")

    @property
    def realm(self) -> str:
        return self.tenant_id.split("_", 1)[0]

    @property
    def instance(self) -> str:
        return self.tenant_id.split("_", 1)[1]

    @property
    def origin(self) -> str:
        return f"https://{self.short_code}.api.commercecloud.salesforce.com"


class Credentials(BaseModel):
    model_config = ConfigDict(frozen=True, extra="forbid", hide_input_in_errors=True)

    client_id: Annotated[SecretStr, Field(min_length=1)]
    client_secret: Annotated[SecretStr, Field(min_length=1)]


class TransportPolicy(BaseModel):
    model_config = ConfigDict(frozen=True, extra="forbid")

    connect: Annotated[float, Field(gt=0, le=60)] = 3.0
    read: Annotated[float, Field(gt=0, le=120)] = 10.0
    write: Annotated[float, Field(gt=0, le=120)] = 10.0
    pool: Annotated[float, Field(gt=0, le=60)] = 3.0
    concurrency: Annotated[int, Field(ge=1, le=64)] = 8
    attempts: Annotated[int, Field(ge=1, le=5)] = 3
    total_timeout: Annotated[float, Field(gt=0, le=180)] = 25.0
    max_retry_delay: Annotated[float, Field(gt=0, le=60)] = 5.0
