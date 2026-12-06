# Secrets

Production (`NODE_ENV=production`) refuses to start when any of these are missing, shorter than 32 bytes, or equal to a value that has been published in this repository:

- `AUTH_SECRET`
- `CRON_SECRET`
- `FIELD_ENCRYPTION_KEY`, or each entry in `FIELD_ENCRYPTION_KEYS`
- `TOTP_ENCRYPTION_KEY` (required, and it must not equal a field key)

Generate a set locally:

```bash
npm run secrets:generate
```

The command prints `KEY=value` lines and nothing else. Paste them into the host environment. Do not commit them.

`AUTH_SECRET` is the root for HKDF purpose keys: session cookies, document links, unsubscribe links, reminder recipient hashes, email confirmation, and the digest stored on a failed sign-in. Failed sign-in rows store that digest, not the address. The same address produces the same digest until `AUTH_SECRET` rotates. Rotating it signs everyone out, invalidates new links, and starts a new digest series, so older failed sign-ins no longer match new ones. Old unsubscribe links and old testimonial share links still verify until that rotation. Document links last five minutes and use only the new key.

Field ciphertext is `v2:<key id>:...`. Older `v1:` rows decrypt with key id `v1`. Keep retired keys in `FIELD_ENCRYPTION_KEYS` until you run:

```bash
npm run secrets:reencrypt
```

That rewrites passport, FIN, medical, and NRIC values to the active field key, and TOTP secrets to `TOTP_ENCRYPTION_KEY`. It prints counts, not the values.

Docker Compose leaves the secret variables empty and defaults `NODE_ENV` to `production`. The image does the same. In production the dev-secret file is skipped and the process exits when a required secret is missing, short, or a published example. Set `NODE_ENV=development` for a local demo. Then `secrets-init` writes random values to a volume and the app process loads them before `next start`. A published default in the environment is not replaced.

Migrations are a separate Compose service. The app container does not run them on start.
