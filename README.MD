<img src="image.jpeg" width=200 style="display: block; margin: 0 auto">
</img>

# Sissy
### Our own Discord bot at Crowd Computing Oulu

1. Copy `config.json.template` into `config.json` and fill out all fields with your keys

2. Build Docker image `docker build -t cc-discord-bot:1.0.0 .`

3. Run as Docker container `docker run -d cc-discord-bot:1.0.0`

## Artefacts (web apps Sissy publishes)

Sissy can publish HTML/JS/WebGL apps with `create_artefact`. They are served by a small server inside the bot (`ARTEFACT_PORT`, default 3002, bound to loopback by `docker-compose.yml`) and stored in the `artefacts-data` volume. Soft-deleted apps move to `artefacts/trash/`.

| Variable | Purpose |
| --- | --- |
| `ARTEFACT_BASE_URL` | Public URL, e.g. `https://apps.example.com` (apps at `/a/<slug>/`) or `https://{slug}.apps.example.com` (one subdomain per app). Unset = `http://localhost:<port>`, which Sissy reports as not shareable. |
| `ARTEFACT_PORT` | Port of the artefact server (default 3002). |
| `ARTEFACT_BIND` | Host interface the port is published on (default `127.0.0.1`). Use `172.17.0.1` (docker bridge) when the reverse proxy runs in a container, e.g. Nginx Proxy Manager. Never `0.0.0.0`. |
| `ARTEFACT_ADMIN_USER_IDS` | Comma-separated Discord user IDs allowed to update/delete anyone's artefacts. Creators can always manage their own. |

### Making the URLs public (VPS)

Production (szab.eu): DNS `web.sissy.szab.eu` (A, DNS only) points at the VPS and is served by Nginx Proxy Manager; see "Nginx Proxy Manager" below. Generic setup with Caddy:

1. DNS: add an `A`/`AAAA` record for `apps.example.com` pointing at the VPS (plus `*.apps.example.com` for per-slug subdomains).
2. Put this in your Caddyfile (Caddy fetches the HTTPS certificate automatically), then `caddy reload`:

```
apps.example.com {
    encode gzip
    reverse_proxy 127.0.0.1:3002
}
```

   Optional per-slug subdomains need a wildcard certificate (DNS challenge, so a Caddy build with your DNS provider's plugin):

```
*.apps.example.com {
    tls { dns <provider> <api_token> }
    encode gzip
    reverse_proxy 127.0.0.1:3002
}
```

3. Set `ARTEFACT_BASE_URL` (and optionally `ARTEFACT_ADMIN_USER_IDS`) in `.env`, then `docker compose up -d --build`.

#### Nginx Proxy Manager

1. In `.env` on the VPS: `ARTEFACT_BIND=172.17.0.1` (the docker bridge gateway; confirm with `ip -4 addr show docker0`), `ARTEFACT_BASE_URL=https://web.sissy.szab.eu`, then `docker compose up -d --build`.
2. NPM, Proxy Hosts, Add: domain `web.sissy.szab.eu`, scheme `http`, forward host `172.17.0.1`, port `3002`. Leave "Block Common Exploits" on, no websockets needed.
3. SSL tab: request a new Let's Encrypt certificate, enable Force SSL and HTTP/2. The DNS record is DNS-only (grey cloud), so the HTTP-01 challenge reaches NPM directly. Keep it grey: Cloudflare's free certificate does not cover a two-level name like `web.sissy.szab.eu`.

### Security model

Artefacts are LLM-written JavaScript, so treat them as untrusted:

- Use a dedicated hostname such as `apps.<domain>` that is NOT your main site and never sets cookies. Never serve artefacts from a domain or subdomain that holds logins.
- The server sets no cookies. Every response carries `Content-Security-Policy: sandbox ...` (opaque origin: no cookies/storage, no forms, no popups), `default-src 'none'`, an allowlist of three CDNs (jsdelivr, unpkg, cdnjs) and `nosniff`.
- It serves only allowlisted file types from `artefacts/apps/<slug>/`, rejects `..`, encoded traversal and symlinks, and never lists directories. The webhook, database, `.env` and `user_files` are on other ports/paths and unreachable.

