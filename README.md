# 小熊的学习书柜

个人学习目录的静态书柜页面（书籍 / 论文 / 网课）。

- 在线访问：https://happyangel.github.io/learning-library/
- 公网页默认可读；写入需 GitHub 登录（仅 HappyAngel）+ Cloudflare Worker 云目录（见 `docs/CLOUD-SETUP.md`）
- 未配置 `apiBaseUrl` 时为静态快照；`allowRemoteWrites` 对匿名为 false

本仓库 `main` 根目录即 GitHub Pages 站点（含 `.nojekyll`）。`worker/` 为 API 源码，不由 Pages 执行。
