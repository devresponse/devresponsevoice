# Runbook: AWS KMS key wrapper

## Errors `KMS refused wrap` or `KMS refused unwrap`

- `AccessDeniedException` or `UnrecognizedClientException` (`auth`): the IAM user's key or policy. Check `KMS_AWS_ACCESS_KEY_ID` and that the policy allows `kms:Encrypt` and `kms:Decrypt` on `KMS_KEY_ID` and on every older key rows still name.
- `DisabledException`, `KMSInvalidStateException`, `KeyUnavailableException` (`unavailable`): the key is disabled, pending deletion, or waiting for its imported material, which expired. Re-import the escrowed material. Never delete an older key while rows still name it.
- `ThrottlingException` (`rate_limited`): KMS's request quota. Data keys are cached, so this follows a mass restart; it passes.
- `InvalidCiphertextException` (`invalid_request`): a row's wrapped key doesn't match its context: the row was changed or copied. Treat it as a security incident.

## Rotating the key

Create a new KMS key with imported material, escrow the material, point the alias in `KMS_KEY_ID` at it. New rows use it; old rows keep naming the old key, which stays enabled.
