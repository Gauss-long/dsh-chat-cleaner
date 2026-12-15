# dsh-conversation-cleaner

[English README](./README.md)

一个用于 **DeepSeek Harness (DSH)** 的原生插件：在侧边栏会话 `...` 菜单中补充**彻底删除会话**功能（官方默认仅提供「归档会话」），并支持按需清理对话关联的附件、生成文件及工作目录。

## 核心功能

- **原生菜单入口**：在侧边栏每个会话的 `...` 更多操作弹窗中，于「归档会话」下方原生注入红色危险样式的 **「彻底删除会话...」** 菜单项。
- **可视化清理确认弹窗**：自动扫描当前会话及所有后代子代理（subagent），将可清理项按默认折叠的手风琴面板清晰分组：
  - **会话记录与缓存（必删）**：清理物理会话日志目录（`~/.dsh/sessions/.../<sessionId>`）、归属子代理日志目录与投影缓存（`~/.dsh/storages/session_projcache/sessions/...`），并从侧边栏移除。
  - **用户上传的附件（可选）**：识别用户在 `user/message` 中主动发送的图片/文件（`~/.dsh/attachments/v1/...`），自动交叉比对全部其他独立会话；仅当前会话使用的默认勾选，跨会话共享的默认不勾选并标出共享会话名。
  - **AI / 子代理媒体缓存（可选）**：单独列出工具调用或子代理内部在 `~/.dsh/attachments/v1/...` 中产生的预览图缓存（清理它们不会删除工作区内的原始文件或产出）。
  - **对话生成的文件 / 文件夹（可选）**：解析主会话与子代理中工具调用创建且仍存在于磁盘的文件与文件夹，支持逐项勾选、全选/清空以及大小预览。
  - **关联工作目录 Workspace / CWD（可选，高风险默认不勾选）**：展示工作目录路径、是否默认工作区、共用该目录的其他独立会话数量与示例标题，并提供醒目红色警示（仍支持按需强制删除）。
- **便捷查看与预览（`Ctrl + 点击` /「查看」按钮）**：在删除前按住 `Ctrl`（macOS 为 `Cmd`）点击任意条目，或直接点击条目右侧的 **「查看」**，即可用系统默认应用预览图片/文件或打开对应文件夹（可执行文件会自动在资源管理器中定位而不直接运行）。
- **多重安全保护**：
  - 默认采用 **移入系统回收站（可恢复）**，也可手动切换为 **彻底永久删除（不可恢复）**。
  - 服务端二次校验目标路径合法性，严格禁止删除系统根目录、用户主目录及 `DSH_HOME` 核心目录。
  - 若会话正在运行任务，支持提示确认后强制中止并完成清理；并在下次启动时自动清理残留的归档 ID 记录。

## 安装方式

### 通过 DSH 插件市场（Plugin Market）
在 DeepSeek Harness 客户端进入 **插件市场**，搜索 `dsh-conversation-cleaner` 一键安装并重启客户端。

### 通过命令行（CLI）
```bash
# 从 npm 安装（发布后）
dsh plugin --profile desktop add dsh-conversation-cleaner

# 或直接从 GitHub 仓库安装
dsh plugin --profile desktop add github:Gauss-long/dsh-conversation-cleaner
```

## 本地开发与构建

```bash
npm install
npm run check   # 类型检查 + 打包构建 + 运行测试
```

### 在本机 DeepSeek Harness 中联调

可使用脚本快速将当前工作区链接到本机 `~/.dsh/profiles/desktop` 进行调试（调试前请重启 DeepSeek Harness 生效）：

```powershell
# 挂载到本机 desktop profile
.\scripts\dev-link.ps1 -Action link

# 卸载恢复原状
.\scripts\dev-link.ps1 -Action unlink
```

## 发布到 GitHub 与官方/社区插件市场

1. 将本仓库推送到 GitHub（`https://github.com/Gauss-long/dsh-conversation-cleaner`），并在仓库设置中添加 Topic 标签 **`dsh-plugin`**。
2. 发布到 npm 公共仓库（并建议在 GitHub Release 上传 `npm pack` 生成的 `.tgz` 预构建包，便于桌面端免构建一键安装）：
   ```bash
   npm publish --access public
   ```
3. 前往 **[awesome-dsh-plugin/awesome-dsh-plugin](https://github.com/awesome-dsh-plugin/awesome-dsh-plugin)** 提交 PR 添加本插件条目，合并后会自动收录进 `dshmarket` 插件市场（通常一天内生效）。

## 开源协议

[MIT](./LICENSE)
