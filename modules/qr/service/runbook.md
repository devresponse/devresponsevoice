# Runbook: QR codes

## The settings

| Variable | Default | What |
| --- | --- | --- |
| `QR_PUBLIC_ORIGIN` | `VOICE_PUBLIC_ORIGIN` | The origin printed in the codes, such as `https://go.example.com`. It must reach the edge |
| `QR_CLIENT_IP_HEADER` | `x-real-ip` | The header in which the hosting platform's proxy puts the visitor's address, for the limit on scans |

With neither origin set, `/v1/qr/codes` answers 503.

**Paper can't be changed.** A code keeps the origin it was made with (`qr.codes.origin`). Before changing it, make sure the old one will go on reaching the edge, for as long as anybody may have a printed code. An origin of at most 44 characters leaves room for the name in the middle of the code.

## A printed code opens "This QR code isn't in use"

The page is the same for every reason, so look the code up by the last part of its address:

```sql
SET ROLE voice_qr_platform;
SELECT c.id, c.org_id, c.enabled, c.blocked_at, c.deleted_at, c.target, s.profile_url, o.kit_status, o.operator_suspended_at
  FROM qr.codes c JOIN core.orgs o ON o.id = c.org_id LEFT JOIN qr.org_settings s ON s.org_id = c.org_id
 WHERE c.slug = '<slug>';
```

- `enabled` is false: somebody switched it off; `PATCH /v1/qr/codes/{id}` turns it on.
- `target` is `profile` and `profile_url` is empty: the organization has no public business page; `PATCH /v1/qr/settings` sets one.
- `blocked_at` is set: an operator blocked it (below).
- `deleted_at` is set: it was deleted in the Voice UI or by Claude, which `/v1/audit` shows. To bring it back, set `deleted_at` to null.
- The organization is suspended: its codes work again when it is resumed.
- No row: the code isn't from this server.

## Visitors see "Too many scans"

600 scans in 10 minutes from one address, in each copy of the edge. If everybody seems to share one address, the proxy's header isn't the one in `QR_CLIENT_IP_HEADER`: the log then says `qr: a scan came without the address header`, once per process.

## Visitors see "This page can't open right now"

The lookup failed or took more than 3 seconds; the log line `qr: a scan could not be answered` gives the reason. It is nearly always the database.

## Scans aren't counted

Scans are added up in memory and written a second later, so the count lags by that much, and a crash loses it. The log line `qr: scans were not counted` gives the reason after three tries. Visitors are sent on anyway.

## A code leads to a harmful page

1. `GET /v1/ops/qr/codes/{slug}`, with the last part of the printed address, says whose it is and where it leads.
2. `PATCH` it with `{"blocked": true}`. It stops at once, and its organization can't lift that. Claude's operator connector does both (`list_customers`, `restrict_customer`).
3. The organization can still make another code. If it means harm, suspend it (`POST /v1/ops/orgs/{id}/suspend`), which stops all its codes.

## Where did a code lead before?

After an account was taken over, for example. The audit log says who changed what; the addresses are here:

```sql
SET ROLE voice_qr_platform;
SELECT at, actor, code_id, old_target, old_url, new_target, new_url
  FROM qr.target_changes WHERE org_id = '<org>' ORDER BY id DESC;
```

A row without `code_id` is the public business page, which moves every code that opens it.
