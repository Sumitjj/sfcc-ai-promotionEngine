# Account Manager authorization

SCAPI Admin operations use the Account Manager OAuth client-credentials grant, not SLAS shopper authentication. Configure the API client with a tenant filter and request `SALESFORCE_COMMERCE_API:{tenantId}` and the required operation scope.

Pricing reads use `sfcc.promotions`; pricing modifications use `sfcc.promotions.rw`. Keep service credentials server-side and reuse the access token until shortly before its expiry.
