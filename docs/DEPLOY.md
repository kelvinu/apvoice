# Deploy apvoice (Twilio ConversationRelay)

Goal: one always-on Fly machine that Twilio can call, with the relay socket on `wss://`.
Two rules before you start:

1. **The Twilio Auth Token never goes in a chat log.** Kelvin runs the `flyctl secrets import`
   step himself, from his own machine, pasting into a heredoc rather than a command line.
2. **Do not run this service on the OpenClaw gateway box.** That machine holds the gateway, every
   credential and every policy; a public telephony endpoint belongs on its own app with its own
   blast radius. (It also dies on gateway restarts — mid-call.)

## Split of work

| Who | What |
| --- | --- |
| Kelvin (his laptop, ~3 min) | create the app + volume, set the secrets |
| Kelvin (DM, one value) | an **app-scoped** Fly deploy token so the deploy can be driven from the workspace box (single source of truth for the code) |
| Engineer (this box) | build, deploy, seed, verify, run the first call and read the logs |

## 0. Which organization?

An app belongs to exactly one org, and everything it owns (machines, volumes, IPs, certificates,
private 6PN network) inherits it. The org is chosen once, at creation:

```bash
flyctl orgs list                     # pick the SLUG column (personal orgs usually read "personal")
```

Default recommendation: **the org that already runs `flyclaw-engineer1`** — billing in one place, and
same-org apps in the same region share Fly's private network, which we will likely want later for
service-to-service calls that never traverse the internet. If business infra should stay separate
from the personal org, use whichever org has the payment method: machines bill to the org.

Once the app exists, nothing else needs `--org` (Fly app names are globally unique) — the volume,
the secrets and every later deploy inherit the app's org. `export FLY_ORG=<slug>` if you would
rather not pass `--org` while creating.

## 1. Kelvin — app, volume, secrets

```bash
flyctl auth login

flyctl apps create apvoice --org <slug>
flyctl volumes create apvoice_data --size 1 --region sin --app apvoice
```

Then the secrets. Type the Auth Token locally; it is never echoed and never leaves your machine
except to Fly's API:

```bash
umask 077
cat > ~/apvoice.secrets <<'EOF'
TWILIO_ACCOUNT_SID=ACxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx
TWILIO_AUTH_TOKEN=xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx
TWILIO_FROM_NUMBER=+65XXXXXXXX
APVOICE_API_KEY=<generate: openssl rand -hex 24>
APVOICE_OWNER_SECRET=<generate: openssl rand -hex 32>
APVOICE_RELAY_SECRET=<generate: openssl rand -hex 32>
EOF

flyctl secrets import --app apvoice < ~/apvoice.secrets
shred -u ~/apvoice.secrets    # or: rm -P
```

Also needed (the brain is config, not architecture): one model provider key. Either add it to the
same file (`OPENAI_API_KEY=…` / `DEEPSEEK_API_KEY=…`), or hand it over and it gets set from the
workspace box without ever being printed.

Optional, if you want a specific voice:

```bash
flyctl secrets set TWILIO_RELAY_VOICE=<Twilio|ElevenLabs|Google voice id> --app apvoice
```

## 2. Kelvin — app-scoped deploy token

Use a token limited to this ONE app rather than an account-wide token. It is least privilege and it
makes multi-org accounts a non-issue:

```bash
flyctl tokens create deploy -a apvoice -n apvoice-deploy -x 2160h
```

That can create machines, volumes and secrets for `apvoice` and read its logs — nothing else, in any
org. Revoke with `flyctl tokens revoke <id>`, or list with `flyctl tokens list`. Send it in DM; it is
stored at `/data/fly/token` (mode 600) and used only by the `/data/bin/fly` wrapper.

If the deploy should instead be run from a machine that has this repo: the repo lives on the
workspace box, so the token path is less error-prone than shipping a copy.

### Four things must stay consistent (a mismatch breaks the deploy)

- app name `apvoice` — a globally taken name means renaming it in `fly.toml` *and* in
  `APVOICE_PUBLIC_HOST`
- volume name `apvoice_data` — must match the `[[mounts]]` source in `fly.toml`
- region `sin` — for the app *and* the volume
- `APVOICE_PUBLIC_HOST` — must equal the real public origin, because Twilio's webhook signature is
  verified against it

## 3. Engineer — deploy

```bash
flyctl deploy --app apvoice
flyctl logs --app apvoice                    # watch it come up
flyctl ssh console -C "node scripts/seed.js" --app apvoice   # one-time: example mandates
```

## 4. Verify before dialling anyone

```bash
curl -s https://apvoice.fly.dev/healthz                          # ok, twilio_missing: []
curl -s -o /dev/null -w '%{http_code}\n' https://apvoice.fly.dev/ui          # 401 (console is owner-only)
curl -s -o /dev/null -w '%{http_code}\n' 'https://apvoice.fly.dev/ui?key=<APVOICE_API_KEY>'   # 200
curl -s -o /dev/null -w '%{http_code}\n' -X POST https://apvoice.fly.dev/twilio/voice          # 403 (unsigned webhook refused)
curl -s -o /dev/null -w '%{http_code}\n' https://apvoice.fly.dev/v1/calls                      # 401 (no x-api-key)
```

All six are contract assertions in `npm run conformance` too, but they are worth re-checking
against the real hostname because TLS termination and Fly's proxy sit between the two.

## 5. The first call

Dry-run first — it returns the exact Twilio payload and dials nothing:

```bash
curl -s -X POST https://apvoice.fly.dev/v1/calls \
  -H "x-api-key: $APVOICE_API_KEY" -H 'content-type: application/json' \
  -d '{"mandate_id":"mnd_first_test","to":"+65XXXXXXXX","dry_run":true}' | jq
```

Only when that payload looks right, drop `dry_run`. The first real call goes to **Kelvin's own
mobile**: one human on the line, no third party, no disclosure risk.

Watch it live: `flyctl logs --app apvoice` (every turn, every gate decision, every disclosure) and
`https://apvoice.fly.dev/ui?key=…`.

## Known deploy-time gotchas

- **Trial accounts** can only dial pre-verified numbers and prepend a Twilio trial message.
  Upgrade the account before blaming the code.
- **Geographic permissions**: Voice → Settings → Geographic Permissions defaults to US/Canada.
  A call to HK/SG is refused at Twilio's edge, not by us.
- **The webhook signature is verified against `APVOICE_PUBLIC_HOST + req.url`.** Changing the
  hostname (or adding a custom domain) means updating `APVOICE_PUBLIC_HOST` and redeploying,
  otherwise every webhook is a 403.
- **`APVOICE_PUBLIC_HOST` must be `https://…`** or the boot guard refuses to start on a public
  origin — that is the guard working, not a bug.
- **The console has no hostname of its own.** `/ui` is owner-key gated; keep it that way.
