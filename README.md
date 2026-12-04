# 9r-lite on a PC with Tailscale

Run 9r-lite on an always-on PC and access its dashboard and API from devices in the same Tailscale tailnet. This setup is private to the tailnet; do not enable Tailscale Funnel or forward the gateway port from your router.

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

   Copy the HTTPS origin from `tailscale serve status` into `TAILSCALE_URL` in `.env`, then restart the gateway. It will appear as the Tailscale base URL on the Endpoint page for devices in the tailnet. Keep both 9r-lite and Tailscale running while remote access is needed.

## Client devices

- Open the HTTPS URL reported by `tailscale serve status` to use the dashboard and sign in with the 9r-lite password.
- For an OpenAI-compatible client, use that same origin with `/v1` as the base URL and an active 9r-lite API key as the bearer token. Apply a restricted key and allowlist where appropriate.

## Security and shutdown

- Change the initial password and both built-in secrets before remote use. Do not share the dashboard password or API key.
- Keep `HOST=127.0.0.1`. Tailscale Serve should proxy the local service; do not bind to `0.0.0.0`, open the port in Windows Firewall, use Funnel, or add router port forwarding for this setup.
- To stop exposing the service through Tailscale, run `tailscale serve reset`. Stop the 9r-lite process separately when it is no longer needed.
