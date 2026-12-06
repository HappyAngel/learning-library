# learning-library-api (Cloudflare Worker)

共享书柜云目录 + GitHub OAuth（仅 `HappyAngel` 可写）。

## 环境变量

| Name | Where | Purpose |
|---|---|---|
| `GITHUB_CLIENT_ID` | secret | GitHub OAuth App |
| `GITHUB_CLIENT_SECRET` | secret | GitHub OAuth App |
| `SESSION_SECRET` | secret | HMAC for session cookie |
| `GITHUB_BACKUP_TOKEN` | secret (optional) | PAT to backup catalog JSON into the Pages repo |
| `ALLOWED_GH_LOGIN` | var | default `HappyAngel` |
| `ALLOWED_ORIGINS` | var | CORS allowlist |
| `PAGES_RETURN_DEFAULT` | var | post-login redirect |

Never commit `.dev.vars` or secrets.

## Deploy outline

```bash
cd worker
npm install
npx wrangler login
npx wrangler kv namespace create CATALOG_KV
npx wrangler kv namespace create CATALOG_KV --preview
# put returned ids into wrangler.toml
npx wrangler secret put GITHUB_CLIENT_ID
npx wrangler secret put GITHUB_CLIENT_SECRET
npx wrangler secret put SESSION_SECRET
# optional:
# npx wrangler secret put GITHUB_BACKUP_TOKEN
npx wrangler deploy
```

First `GET /api/catalog` seeds KV from `seed/catalog.json` if empty.

## GitHub OAuth App

Homepage: `https://happyangel.github.io/learning-library/`  
Callback: `https://<worker-host>/auth/callback`  
Scope used: `read:user`
