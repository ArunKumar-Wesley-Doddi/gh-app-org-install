require('dotenv').config();
const crypto = require('crypto');
const fs = require('fs');
const express = require('express');
const jwt = require('jsonwebtoken');

const {
  GHES_HOSTNAME,
  GHES_PROTOCOL = 'https',
  ENTERPRISE_SLUG,
  GLOBAL_WEBHOOK_SECRET,
  INSTALLER_APP_CLIENT_ID,
  INSTALLER_APP_PRIVATE_KEY_PATH,
  INSTALLER_APP_INSTALLATION_ID,
  TARGET_APP_CLIENT_ID,
  TARGET_APP_REPOSITORY_SELECTION = 'all',
  PORT = 3000,
} = process.env;

// Fail fast if the operator forgot something — this saves a lot of confused debugging later.
for (const [name, value] of Object.entries({
  GHES_HOSTNAME,
  ENTERPRISE_SLUG,
  GLOBAL_WEBHOOK_SECRET,
  INSTALLER_APP_CLIENT_ID,
  INSTALLER_APP_PRIVATE_KEY_PATH,
  INSTALLER_APP_INSTALLATION_ID,
  TARGET_APP_CLIENT_ID,
})) {
  if (!value) {
    console.error(`Missing required env var: ${name}. Copy .env.example to .env and fill it in.`);
    process.exit(1);
  }
}

const API_BASE = `${GHES_PROTOCOL}://${GHES_HOSTNAME}/api/v3`;
const installerPrivateKey = fs.readFileSync(INSTALLER_APP_PRIVATE_KEY_PATH, 'utf8');

const app = express();

// IMPORTANT: keep the raw body around for signature verification.
// Express's json() parser normally discards it, so we capture it in `verify`.
app.use(
  express.json({
    verify: (req, _res, buf) => {
      req.rawBody = buf;
    },
  })
);

/**
 * Confirms the request really came from your GHES instance and not an
 * impersonator hitting your webhook URL directly.
 */
function isValidSignature(req) {
  const signature = req.get('x-hub-signature-256');
  if (!signature) return false;

  const expected =
    'sha256=' +
    crypto
      .createHmac('sha256', GLOBAL_WEBHOOK_SECRET)
      .update(req.rawBody)
      .digest('hex');

  // timingSafeEqual requires equal-length buffers, so guard against mismatched lengths first.
  const a = Buffer.from(signature);
  const b = Buffer.from(expected);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

/**
 * Builds a short-lived JWT proving we are the installer app, per GitHub's
 * app-authentication scheme (RS256, iss = client ID, ~9 min expiry).
 */
function buildAppJwt() {
  const now = Math.floor(Date.now() / 1000);
  return jwt.sign(
    {
      iat: now - 60,       // back-dated 60s to allow for clock drift
      exp: now + 9 * 60,   // GitHub caps this at 10 minutes
      iss: INSTALLER_APP_CLIENT_ID,
    },
    installerPrivateKey,
    { algorithm: 'RS256' }
  );
}

/** Exchanges the installer app's JWT for a scoped installation access token. */
async function getInstallerInstallationToken() {
  const appJwt = buildAppJwt();
  const res = await fetch(
    `${API_BASE}/app/installations/${INSTALLER_APP_INSTALLATION_ID}/access_tokens`,
    {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${appJwt}`,
        Accept: 'application/vnd.github+json',
        'X-GitHub-Api-Version': '2022-11-28',
      },
    }
  );

  if (!res.ok) {
    throw new Error(
      `Failed to mint installer installation token: ${res.status} ${await res.text()}`
    );
  }

  const data = await res.json();
  return data.token;
}

/** Installs the target app into the given org, using the installer's scoped token. */
async function installTargetApp(orgLogin, installerToken) {
  const res = await fetch(
    `${API_BASE}/enterprises/${ENTERPRISE_SLUG}/apps/organizations/${orgLogin}/installations`,
    {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${installerToken}`,
        Accept: 'application/vnd.github+json',
        'X-GitHub-Api-Version': '2022-11-28',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        client_id: TARGET_APP_CLIENT_ID,
        repository_selection: TARGET_APP_REPOSITORY_SELECTION,
      }),
    }
  );

  if (!res.ok) {
    throw new Error(
      `Failed to install target app on '${orgLogin}': ${res.status} ${await res.text()}`
    );
  }

  return res.json();
}

app.post('/webhooks/github', async (req, res) => {
  if (!isValidSignature(req)) {
    console.warn('Rejected webhook with invalid signature');
    return res.status(401).send('invalid signature');
  }

  const event = req.get('x-github-event');
  const payload = req.body;

  // Acknowledge immediately so GitHub doesn't retry; do the real work after responding.
  res.status(202).send('accepted');

  if (event === 'ping') {
    console.log('Received ping — webhook is wired up correctly.');
    return;
  }

  if (event !== 'organization' || payload.action !== 'created') {
    // Not the event we care about (this endpoint may receive other subscribed events too).
    return;
  }

  const orgLogin = payload.organization?.login;
  if (!orgLogin) {
    console.error('organization.created payload missing organization.login', payload);
    return;
  }

  console.log(`New organization detected: ${orgLogin}. Installing target app...`);

  try {
    const installerToken = await getInstallerInstallationToken();
    const installation = await installTargetApp(orgLogin, installerToken);
    console.log(
      `Installed app (client_id=${TARGET_APP_CLIENT_ID}) on '${orgLogin}'. ` +
        `Installation ID: ${installation.id}`
    );
  } catch (err) {
    // In production, send this to your error tracker / alerting channel too.
    console.error(`Failed to auto-install app on '${orgLogin}':`, err.message);
  }
});

app.listen(PORT, () => {
  console.log(`GitHub auto-install webhook listener running on port ${PORT}`);
});
