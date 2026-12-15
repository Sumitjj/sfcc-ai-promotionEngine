class ScapiError(Exception):
    """Sanitized failure; upstream bodies and credentials are deliberately not retained."""

    def __init__(
        self, code: str, operation: str, status: int | None = None, *, uncertain: bool = False
    ) -> None:
        super().__init__(code)
        self.code = code
        self.operation = operation
        self.status = status
        self.uncertain = uncertain
