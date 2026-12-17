# paseo-agent-board

一个 Paseo 插件：把所有已连接主机上的 agent 汇总到同一个面板，按四种状态分组，并且永远不显示 subagent。

## 特性

- **全主机聚合**：枚举 Paseo 配置的所有主机，每台主机独立订阅；任何一台掉线或读取失败都不影响其它主机。
- **四种状态**：进行中 / 未读 / 已读 / 已归档。未读里再按颜色区分：普通未读绿、权限请求橙、错误红。
- **时间窗**：最近 24 小时 / 7 天 / 全部，只作用于已读与已归档；进行中和未读始终显示。
- **页内详情**：点开 agent 不跳走，右侧（窄屏则整页）显示该 agent 的完整消息流，和 Paseo 自己的 Agent 面板一样：你的消息、assistant 回复、thinking、工具调用（含命令、文件、diff、输出，点开看细节）、计划、错误和通知；运行中会跟随更新，底部直接回复。更早的消息按需加载。
- **已读**：点开未读 agent 即记为已读。记录存在宿主的插件数据文件里，重启后保留；agent 出现新的未读事件会自动回到未读；权限请求看过仍留在未读，因为看一眼不算回答。本机 host 的 agent 还会同步清掉 daemon 的 attention，Paseo 自己的 tab 会跟着变。
- **打开原生 tab**：桌面双击行，触屏长按行，或详情页右上角的 "打开"。
- **host 颜色**：host 筛选标签和每行末尾的 host 名跟随 Paseo 设置里的主机颜色（读取 Paseo 自己的 host 列表），没有设置颜色的 host 保持在线绿 / 离线灰。
- **回复快捷键**：web 上回车发送、Shift+回车换行；手机端保持回车换行，用发送按钮。

## 安装

从 Git 仓库安装：

```bash
paseo plugin install https://github.com/happyTonakai/paseo-agent-board.git
```

或克隆后从目录安装：

```bash
git clone https://github.com/happyTonakai/paseo-agent-board.git
paseo plugin install ./paseo-agent-board
```

安装后在 Paseo 侧边栏点 "Agent Board" 打开整页面板。Paseo 会现场编译插件的客户端代码，因此改动源码后执行 `paseo plugin reload paseo-agent-board` 即可生效；已经打开的应用需要新建一次会话（彻底退出重开 Paseo）才会拿到新的客户端代码。

## 状态分组规则

| 分组 | 判定 |
| --- | --- |
| 进行中 | `status === "running"`，或后台工作有运行中的任务；`initializing` 在没有待处理提示时也算 |
| 未读 | agent 需要你（`requiresAttention`）且这条 attention 还没被看过；权限请求和错误也在这一组，用颜色区分 |
| 已读 | 空闲且没有未处理的 attention，或者这条 attention 已经被面板记为看过 |
| 已归档 | `archivedAt` 非空，优先级最高 |

subagent（`metadata.parentAgentId`、`labels["paseo.parent-agent-id"]`、`internal` 为真的 agent）永远不进入列表，也没有任何打开子代理的入口。

## 开发

```bash
npm install
npm run typecheck
```

目录：

- `index.client.tsx` / `index.server.ts`：插件入口，分别注册整页面板、侧边栏入口和"看过"记录的 RPC。
- `client/store.ts`：每台主机一份 agent 列表订阅，分页、断线重连、主机移除清理。
- `client/status.ts`：状态分组、颜色、时间窗、subagent 过滤。
- `client/board.tsx`：面板整页，host 筛选、时间窗、搜索、四个分组。
- `client/detail.tsx`：页内详情，时间线尾窗、最后一条回复、回复输入框。
- `client/seen.ts`、`server/seen-store.ts`：已读记录（客户端视图 + 宿主 JSON 文件）。
- `client/host-colors.ts`：读取 Paseo 设置的主机颜色。
- `server/host-daemon.ts`：短连接本机 daemon，用来同步清 attention。
- `shared/seen-rpc.ts`：两个 RPC 契约。

## 已知限制

- 跨主机的已读只存在于本机记录里，另一台主机上的 Paseo 不会因为你在面板里看过而清未读。
- 离线主机会保留最后一份列表（host 标签会显示为离线），其中的 agent 仍计入未读角标。
- 点击之后、清理之前新到的 attention 可能被一并清掉：daemon 的清理接口不带时间戳，无法区分先后。
- 同一台主机的两个客户端之间已读状态不实时同步，只在加载时读一次。
- 详情页只跟随当前选中的 agent：运行中约 1.2 秒轮询一次，空闲时约 5 秒；加载更早的消息后滚动位置不保留。
- Windows 命名管道形式的 daemon 地址不支持。

## License

MIT
