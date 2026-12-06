# 云目录 + GitHub 登录部署清单

目标：https://happyangel.github.io/learning-library/ 公网可读；仅 GitHub 用户 **HappyAngel** 登录后可写入同一份云目录；其它设备刷新即可看到。

## 你需要准备的账号

1. **Cloudflare** 账号（用于 Workers + KV）
2. **GitHub** 账号 HappyAngel（已有）：创建一个 **OAuth App**（不是 GitHub App）

## A. 创建 GitHub OAuth App

1. 打开 https://github.com/settings/developers → **OAuth Apps** → **New OAuth App**
2. Application name：`learning-library`
3. Homepage URL：`https://happyangel.github.io/learning-library/`
4. Authorization callback URL：先填占位  
   `https://learning-library-api.<你的子域>.workers.dev/auth/callback`  
   （部署 Worker 拿到真实域名后再改成最终地址）
5. 创建后记下 **Client ID**；生成 **Client Secret**  
   → 这两个值**只**写入 Cloudflare Worker secrets，不要发到聊天、不要进前端、不要进 git。

## B. 部署 Cloudflare Worker

在装有 Node 的机器上（本机 box 或 Mac Mini）：

```bash
cd /workspace/learning-library/worker   # 或你克隆后的路径
npm install
npx wrangler login                      # 浏览器登录 Cloudflare
npx wrangler kv namespace create CATALOG_KV
npx wrangler kv namespace create CATALOG_KV --preview
```

把两条命令输出的 id 填进 `worker/wrangler.toml` 的 `id` / `preview_id`。

```bash
npx wrangler secret put GITHUB_CLIENT_ID
npx wrangler secret put GITHUB_CLIENT_SECRET
npx wrangler secret put SESSION_SECRET          # 长随机串
# 可选：备份云目录到 GitHub 仓库
# npx wrangler secret put GITHUB_BACKUP_TOKEN   # 需 repo contents:write
npx wrangler deploy
```

记下部署输出的 Worker URL，例如：  
`https://learning-library-api.<subdomain>.workers.dev`

回到 GitHub OAuth App，把 Callback URL 改成：  
`https://learning-library-api.<subdomain>.workers.dev/auth/callback`

## C. 重建并发布前端

```bash
cd /workspace/learning-library
API_BASE_URL=https://learning-library-api.<subdomain>.workers.dev \
BASE_PATH=/learning-library/ \
  npm run build-pages
```

然后把 `site/` 推到 `HappyAngel/learning-library` 的 `main` 根目录（与现有 Pages 发布方式相同）。

`config.js` 中应出现：

- `mode: "cloud"`
- `apiBaseUrl: "https://...workers.dev"`
- `allowRemoteWrites: false`（匿名仍不可写；可写由登录态决定）

## D. 验证

1. 无痕窗口打开站点：能看到 8 本书；不能云端保存（未登录）。
2. 点 **GitHub 登录**，用 HappyAngel 授权：顶栏显示可云端保存；改一句评论并保存。
3. 另一设备/无痕再开（或 `curl -s $API/api/catalog`）应看到新评论。
4. 其它 GitHub 账号登录应被拒绝（`auth_error=forbidden`）。

## 当前状态说明

若 Worker 尚未部署，前端会保持静态 `catalog.json` 回退；登录按钮在未配置 `apiBaseUrl` 时隐藏。
