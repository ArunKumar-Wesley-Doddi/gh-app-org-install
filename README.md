# Auto-install a GitHub App into every new organization (GitHub Enterprise Server)

## How it works

There's no single "auto-install" toggle on GitHub, but two features combine to
give you exactly that:

1. **A global webhook** on your GHES instance fires an `organization` event
   with `action: "created"` the moment a site admin (or delegated org creator)
   creates a new org.
2. **The Organization Installations API** lets an enterprise-owned "installer"
   app install any other enterprise/org-owned app into a specific org, with no
   manual click-through required.

So the flow is:

```
New org created on GHES
        │
        ▼
Global webhook → your server (this repo)
        │
        ▼
Server authenticates as the "installer" app
        │
        ▼
POST /enterprises/{enterprise}/apps/organizations/{org}/installations
        │
        ▼
Target app is now installed in the new org
```

Two apps are involved:
- **Installer app** — only has the *Enterprise organization installations*
  permission. Its only job is installing other apps into orgs.
- **Target app** — the app you actually want present in every new org (your
  CI bot, policy enforcer, whatever it is). It needs whatever permissions
  *it* requires for its own job — that's unrelated to this guide.

Using two apps (rather than one all-powerful one) means a leaked target-app
key can't be used to install more apps, and a leaked installer-app key can't
touch repo contents. This mirrors GitHub's own recommended pattern.

**Requirement:** your target app must be owned by your enterprise account or
by an organization inside it — GHES enterprises cannot auto-install
third-party apps they don't own.

---

## 1. Create the installer app

1. Go to `https://<HOSTNAME>/enterprises/<your-enterprise>/settings/apps`.
2. Click **New GitHub App**.
3. Name it something like `acme-org-installer`. Homepage URL can be anything,
   e.g. `https://github.com`.
4. Under **Webhook**, uncheck **Active** — this app doesn't need its own
   webhook; you're using a global webhook instead.
5. Under **Enterprise permissions**, set **Enterprise organization
   installations** to **Read and write**.
6. Click **Create GitHub App**.
7. On the app's page, click **Generate a private key** — this downloads a
   `.pem` file. Save it somewhere safe, e.g. `./keys/installer-app.private-key.pem`
   in this project (already gitignored).
8. Copy the **Client ID** shown on the app page.
9. In the left sidebar, click **Install App**, and install it on your
   **enterprise account** (not an individual org).
10. After installing, look at the URL — it ends in
    `/enterprises/<enterprise>/settings/installations/<ID>`. That `<ID>` is
    your `INSTALLER_APP_INSTALLATION_ID`.

## 2. Get your target app's Client ID

If the app you want auto-installed already exists, just grab its **Client ID**
from its app settings page. If it doesn't exist yet, create it the normal way
first (with whatever permissions it actually needs to do its job) — this
guide doesn't change how you build that app, only how it gets installed.

## 3. Create the global webhook

Global webhooks require **site admin** access (this is instance-wide config,
separate from enterprise-account settings).

1. Click your profile photo → **Site admin**.
2. In the left sidebar, click **Hooks** (under "Settings").
3. Click **Add webhook**.
4. **Payload URL**: `https://your-server.example.com/webhooks/github`
   (must be reachable from your GHES instance — use a reverse proxy/tunnel in
   dev, e.g. `smee.io` or `ngrok`, if testing locally).
5. **Content type**: `application/json`.
6. **Secret**: generate a long random string and save it — this becomes
   `GLOBAL_WEBHOOK_SECRET`.
7. Under "Which events would you like to trigger this webhook?", choose
   **Let me select individual events** and check **Organization**.
8. Click **Add webhook**. GitHub sends a `ping` event immediately — check
   your server logs for "Received ping" to confirm it's wired up.

## 4. Configure and run the server

```bash
cd gh-auto-install
npm install
cp .env.example .env
# edit .env with the values from steps 1–3
mkdir -p keys && mv ~/Downloads/*.private-key.pem ./keys/installer-app.private-key.pem
npm start
```

You should see:
```
GitHub auto-install webhook listener running on port 3000
```

## 5. Test it

Create a brand-new test organization on your GHES instance. Within a few
seconds you should see in the server logs:

```
New organization detected: test-org-name. Installing target app...
Installed app (client_id=Iv1.yyyy...) on 'test-org-name'. Installation ID: 987654
```

Confirm visually at
`https://<HOSTNAME>/organizations/test-org-name/settings/installations`.

## Notes on running this in production

- Run behind a process manager (systemd, pm2) and put it behind TLS — GHES
  global webhooks should point at an `https://` URL.
- The server responds `202 Accepted` to GitHub immediately, then does the
  installation work — this avoids GitHub's webhook delivery timeout while the
  two API calls (JWT exchange + install) happen.
- If the install call fails (e.g. target app already installed, or a
  transient network blip), the current code just logs it. For production,
  wire `catch` block errors into your alerting (Slack, PagerDuty, etc.) so a
  silent failure doesn't leave an org without the app.
- Installation tokens/JWTs are generated fresh per event — nothing is cached
  or reused across requests, so there's no token-expiry housekeeping to do.
