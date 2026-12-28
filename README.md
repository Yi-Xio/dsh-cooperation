# 协作模式

![DSH 协作模式](docs/preview.svg)

DSH 协作模式，跨机 Session 通信，提供 传输层 与 描述 审核 - 执行模式 的 业务 skill

## 环境要求

版本: 0.2.1

| 项目 | 要求 |
| --- | --- |
| DeepSeek Harness | `>=0.3.0-rc.3 <=0.3.0-rc.5 \|\| 0.4.0-rc.1` |
| Node.js | `^24.22.3 \|\| >=26.13.1` |

## 版本更新

- 0.2.1
  - 跨机连接用于查找运行中插件的临时定位文件改存到 DSH 的 state 目录；已有消息、连接与凭据仍在原 data 目录，无需迁移
  - 远端连接只查找新位置，不再读取旧目录；远端使用自定义 DSH_HOME 时，需要让 SSH 登录环境能读取该配置，否则无法自动找到远端插件
  - DSH 兼容范围调整为 0.3.0-rc.3 至 0.3.0-rc.5 的预发布版本与 0.4.0-rc.1

- 0.2.0
  - 新增会话查询、新建与改名工具 `session_inspect`、`session_create`、`session_rename`
  - 新建会话中断后重试可继续完成，不会重复创建
  - 改进工具调用失败提示，直接显示错误代码
  - 手动移除的跨机连接不会被后续重试恢复，自动更换连接时不会重发可能已经送达的消息
  - DSH 兼容范围扩展至 0.3.0-rc.5 与 0.4.0-rc.1

- 0.1.1
  - 启用插件后自动开启 DSH 自带的本机会话通信工具 `session_send_message`
  - 重写审核—执行协作 skill，明确会话选择、审核与执行分工、交接返修与回复要求
  - DSH 兼容范围调整为 0.3.0-rc.3 与 0.3.0-rc.4

- 0.1.0
  - 首次发布跨机 Session 纯文本通信能力，提供 `session_remote_connect`、`session_remote_send`、`session_remote_retry`、`session_remote_status`、`session_remote_remove` 五个跨机通信工具
  - 支持本机与远端自动配对和连接管理，以及可靠投递与手动重试
  - 提供审核—执行协作 skill，支持按角色完成交接、返修与验收
  - 兼容 DSH 0.3.0-rc.3
