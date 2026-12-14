# 9deep-seek on a PC with Tailscale

Run 9deep-seek on an always-on PC and access its dashboard and API from devices in the same Tailscale tailnet. This setup is private to the tailnet; do not enable Tailscale Funnel or forward the gateway port from your router.

## Host PC

1. Install and sign in to Tailscale on the PC. Sign in to the same tailnet on each client device.
2. Copy `.env.example` to `.env`. Set unique, strong values for `JWT_SECRET` and `APP_SECRET`, and set a strong `INITIAL_PASSWORD`. Keep `HOST=127.0.0.1` so the gateway is not exposed directly to the LAN.
3. Build the web app and start the gateway:

   ```sh
   npm run build:web
   npm start
   ```

4. In an administrator PowerShell or terminal where the Tailscale CLI is available, publish the local gateway to the tailnet:

   ```sh
   tailscale serve --bg 20128
   tailscale serve status
   ```

   Copy the HTTPS origin from `tailscale serve status` into `TAILSCALE_URL` in `.env`, then restart the gateway. It will appear as the Tailscale base URL on the Endpoint page for devices in the tailnet. Keep both 9deep-seek and Tailscale running while remote access is needed.

## Docker (alternative to steps 2-3)

Run the gateway and prebuilt dashboard as one container. Set `GIT_COMMIT` to the 40-character source commit before building if you want Settings to compare this image with GitHub; leave it unset when the build does not correspond to a clean commit:

```sh
GIT_COMMIT=$(git rev-parse HEAD) docker compose up -d --build
```

The dashboard is served at http://localhost:20128. `JWT_SECRET`, `APP_SECRET` and the first-run password are generated on first start and stored in the `9r-data` volume so they survive restarts; read the password with `docker compose exec app cat /app/data/secrets.env` and change it in Settings after the first login. To override any setting, copy `.env.example` to `.env` and edit it before starting.

## Updating

- **Source checkouts:** Settings → Software updates can pull, rebuild and restart in place when the checkout is clean. It runs `git pull --ff-only`, installs dependencies and rebuilds the dashboard, then restarts the gateway. `SELF_UPDATE_DISABLED=1` turns this off.
- **Docker:** the container has no git checkout, so it refuses to self-update. Run `scripts/update-docker.sh` on the host instead; it pulls and rebuilds the image with the new commit tag.

Compose publishes the port on 127.0.0.1 only, matching the loopback guidance below; change the `ports` mapping in `docker-compose.yml` if you want LAN access. Data (SQLite database and settings) lives in the `9r-data` Docker volume: `docker compose down` keeps it, `docker compose down -v` deletes it.

The CLI Tools and import features read and write the container's home directory, not the host's. To use them, mount the relevant host config directories into `/home/bun` (for example `-v ~/.codex:/home/bun/.codex`). For Free-Pi, uncomment the read-only `~/.free-pi` mount in `docker-compose.yml` or set `FREEPI_CREDENTIALS_PATH`.

Tailscale Serve from step 4 works unchanged; it proxies the host's loopback port 20128 into the container.

To keep the service available after a reboot, enable "Start Docker Desktop when you sign in" in Docker Desktop and "Start on Login" in Tailscale. The container uses `restart: unless-stopped` and the `tailscale serve` config is persistent, so once the apps start after login the gateway and its tailnet URL come back automatically.

Database backup and import in Settings require re-entering the dashboard password. You can also back up the SQLite database with Docker:

```sh
docker compose exec app bun -e "import { Database } from 'bun:sqlite'; new Database('/app/data/9r-lite.sqlite').run('VACUUM INTO ?', ['/app/data/backup.sqlite'])"
docker compose cp app:/app/data/backup.sqlite ./9r-lite-backup.sqlite
```

## Client devices

- Open the HTTPS URL reported by `tailscale serve status` to use the dashboard and sign in with the 9deep-seek password.
- For an OpenAI-compatible client, use that same origin with `/v1` as the base URL and an active 9deep-seek API key as the bearer token. Apply a restricted key and allowlist where appropriate.

## Security and shutdown

- Change the initial password and both built-in secrets before remote use. Do not share the dashboard password or API key.
- Keep `HOST=127.0.0.1`. Tailscale Serve should proxy the local service; do not bind to `0.0.0.0`, open the port in Windows Firewall, use Funnel, or add router port forwarding for this setup.
- To stop exposing the service through Tailscale, run `tailscale serve reset`. Stop the 9deep-seek process separately when it is no longer needed.
