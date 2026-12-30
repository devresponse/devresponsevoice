# Runbook: QR codes

## The settings

| Variable | Default | What |
| --- | --- | --- |
| `QR_PUBLIC_ORIGIN` | `VOICE_PUBLIC_ORIGIN` | The origin printed in the codes, such as `https://go.example.com`. It must reach the edge |
| `QR_CLIENT_IP_HEADER` | `x-real-ip` | The header in which the hosting platform's proxy puts the visitor's address, for the limit on scans |

With neither origin set, `/v1/qr/codes` answers 503.

**Paper can't be changed.** Codes keep the origin they were printed with. Before changing it, make sure the old one will go on reaching the edge, for as long as anybody may have a printed code. An origin of at most 44 characters leaves room for the name in the middle of the code.

## A printed code opens "This QR code isn't in use"

The page is the same for every reason, so look the code up by the last part of its address:

```sql
SET ROLE voice_qr_platform;
SELECT c.id, c.org_id, c.enabled, c.deleted_at, c.target, s.profile_url, o.kit_status, o.operator_suspended_at
  FROM qr.codes c JOIN core.orgs o ON o.id = c.org_id LEFT JOIN qr.org_settings s ON s.org_id = c.org_id
 WHERE c.slug = '<slug>';
```

- `enabled` is false: somebody switched it off; `PATCH /v1/qr/codes/{id}` turns it on.
- `target` is `profile` and `profile_url` is empty: the organization has no public business page; `PATCH /v1/qr/settings` sets one.
- `deleted_at` is set: it was deleted in the Voice UI or by Claude, which `/v1/audit` shows. To bring it back, set `deleted_at` to null.
- The organization is suspended: its codes work again when it is resumed.
- No row: the code isn't from this server.

## Visitors see "Too many scans"

600 scans in 10 minutes from one address, in each copy of the edge. If everybody seems to share one address, the proxy's header isn't the one in `QR_CLIENT_IP_HEADER`.

## Scans aren't counted

The log line `qr: a scan was not counted` gives the reason. Visitors are sent on anyway.

## A code leads to a harmful page

Suspend the organization (`POST /v1/ops/orgs/{id}/suspend`), which stops its codes at once, or switch the one code off, acting for the organization (`DR-Act-As`).
