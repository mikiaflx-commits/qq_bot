# 云端自动部署

这套配置用于私有仓库 `mikiaflx-commits/qq_bot` 和 `bot.mikiaflx.uk`。日常发布只需把改动合入 `main`。在 [Actions](https://github.com/mikiaflx-commits/qq_bot/actions/workflows/deploy.yml) 查看结果。直接推送到该分支也会发布。请只允许可信人员更新主分支，尤其要审查工作流和在生产机上执行的程序、测试及依赖。

## 一次发布如何完成

1. [工作流](../.github/workflows/deploy.yml) 在独立的 Ubuntu 环境中按锁文件安装依赖，运行全部测试。通过后才启动带有 `id-token: write` 权限的发布任务。两个任务都只有仓库内容的读取权限。
2. 发布任务检查远端最新提交，跳过已经过期的版本。从 Git 跟踪的文件中按 [清单规则](./bundle.mjs) 选择云端源码、应用测试、网页资源和依赖清单。上限为 4 MiB。任务向 [GitHub OIDC](https://docs.github.com/en/actions/reference/security/oidc) 申请短期身份令牌，把固定接收地址和整个请求体的 SHA-256 放进令牌的受众字段，再通过 HTTPS 上传。无需长期 SSH 密钥或仓库访问令牌。
3. 接收服务独立核验 GitHub 签名、仓库及所有者 ID、私有可见性、事件、分支、工作流、提交和正文摘要。服务串行处理，并在 `automation/last-run.json` 记录已接收的运行编号和重试次数。请保留该文件。旧任务无法覆盖更新的发布。
4. 服务器在 `releases/<提交 SHA>` 内安装锁定依赖、检查网页脚本并重跑应用测试。通过后链接共享的 `private/`，原子切换 `current`，重启 `qq-digest.service`。健康检查核对进程目录、登录页和匿名访问权限。健康检查失败会切回上一版程序。接收服务在切换中途退出时会在下次启动读取 `.release-pending.json` 并恢复旧版。

整个流程保留原有数据和密码。回滚只恢复程序，不会撤销数据库写入或结构变更。涉及数据库升级时务必保证与旧版兼容。管理台会话和临时 AI 对话可能随服务重启而结束。健康检查不发送 QQ 消息，也不调用 OpenAI。

## 服务器布局与首次接入

只需在首次安装或迁移服务器时执行。现有自动部署实例无需重复安装。先按[云端使用说明](../云端使用说明.md#安装与运行)准备已能正常访问的服务、Node.js 24、npm、systemd 用户服务和 HTTPS 隧道。下面以 `admin` 用户操作，假定当前目录是已经审查的完整代码检出，工作区干净，所选版本已经通过测试。服务器上只保留应用代码和下面列出的接收组件即可。

```sh
set -eu
umask 077
root=/home/admin/qq_bot
export PATH="$root/runtime/node/bin:$PATH"
sha=$(git rev-parse HEAD)
test -z "$(git status --porcelain)"
test -d "$root/private"
test ! -e "$root/current"
mkdir "$root/automation" "$root/releases" "$root/releases/$sha"
for module in bundle oidc production receiver release; do
  install -m 600 "deploy/$module.mjs" "$root/automation/"
done
git archive "$sha" -- '*.mjs' web package.json package-lock.json ':!deploy' ':!demo.mjs' ':!worker.mjs' | tar -x -C "$root/releases/$sha"
(
  cd "$root/releases/$sha"
  npm ci --ignore-scripts --no-fund --no-audit
  node --test
  ln -s ../../private private
)
ln -s "releases/$sha" "$root/current"
units="$HOME/.config/systemd/user"
mkdir -p "$units/qq-digest.service.d"
install -m 600 deploy/qq-current.conf "$units/qq-digest.service.d/"
install -m 600 deploy/qq-deploy.service "$units/"
systemctl --user daemon-reload
systemctl --user restart qq-digest.service
systemctl --user enable --now qq-deploy.service
```

在已有 Cloudflare Tunnel 的 `ingress` 中，将以下规则插入同一主机名的管理台规则之前，保留原有管理台和其余规则。接收端只监听本机回环地址。不要把端口直接暴露到公网。

```yaml
  - hostname: bot.mikiaflx.uk
    path: ^/_deploy/qq-bot$
    service: http://127.0.0.1:17692
```

校验隧道配置后重启 `qq-digest-tunnel.service`。若使用 Cloudflare Access，需要在该主机的应用中单独设置 [发布路径](https://developers.cloudflare.com/cloudflare-one/access-controls/policies/app-paths/)，只让 `/_deploy/qq-bot` 免交互式登录，由接收端校验 GitHub 签名。不要放开整个域名、`/api` 或管理台首页。

从服务器内部检查，管理台首页应得到 200，未登录访问 `/api/status` 应得到 401。在公网，未登录访问管理台仍应转到 Cloudflare Access 登录页，向发布路径提交无签名的 POST 应得到接收服务的 403 和空 JSON 对象。核对当前版本和服务状态后，在 GitHub 启用 Actions 并合入工作流。

## 故障与维护

```sh
cd /home/admin/qq_bot
readlink current
systemctl --user is-active qq-deploy.service qq-digest.service qq-digest-tunnel.service
journalctl --user -u qq-deploy.service -n 30 --no-pager
```

- 发布成功以日志中的 `Production verified` 和本次提交 SHA 为准。已跳过的旧提交不会改变服务器。网络暂时失败可在最新提交的 Actions 页面重新运行失败任务。代码问题应修复后重新合并，或将还原提交合入主分支。
- 遇到 `ROLLBACK_FAILED` 或遗留的恢复标记，先核实服务日志、原版本目录和共享链接，再重启接收服务执行恢复。请勿手工删除恢复标记或清空共享目录。
- 接收端通常保留最新和上一版自动发布的目录，另保留首次接入的基准版本。勿将自建文件放入自动管理的版本目录。需要暂停发布时可运行 `systemctl --user stop qq-deploy.service`，应用会继续运行。
- 接收端程序、运行时、隧道和 systemd 配置由管理员单独维护。修改域名、仓库身份、工作流文件路径、发布协议或允许的文件类型时，需要一起更新工作流和服务器上已安装的接收组件，核对 [身份约束](./oidc.mjs) 并重启接收服务。
