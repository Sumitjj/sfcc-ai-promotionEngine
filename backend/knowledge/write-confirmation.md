# Workbench write confirmation

The Python workbench issues a short-lived mutation preview bound to the authenticated actor, site, target, operation, and validated Salesforce payload. A front-end flag or a model response does not constitute application authorization.

The confirmation journal consumes a preview once. If a dispatched mutation has an unknown outcome, reconcile it against live Salesforce before attempting a new mutation for the same target.
