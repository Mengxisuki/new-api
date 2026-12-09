# 项目状态

更新时间：2026-12-09 09:04:42 +00:00。

## 一、架构健康度

本轮在既有模块内调整：控制台导航新增常见问答弹窗（复用问答列表组件），概览“运行时间”面板改读 `perf_metrics` 分组汇总（新增 `GET /api/perf-metrics/groups`，无新表、无迁移、无新依赖），财务总览拆出章节外壳、金额卡片、支出台账列/单元格与表单换算文件。全仓模块总数及违规跨模块调用未完整审计。

## 二、本次变更影响范围

- 前端：顶部导航（控制台与公开页）、概览 API 信息/常见问答配色、运行时间面板、财务总览整页结构与支出台账/登记弹窗、七语言词条（新增 59 个、移除 11 个不再使用的旧词条，i18n:sync 对既有乱序键做了重排）。
- 支出台账新增“代充值”类型：`finance_expenses` 增加应收、被充值账号、办理人三列（带默认值，AutoMigrate 自动加列），前端登记表单与第四个分栏同步。
- 支出台账新增 Root 修改 / 删除：`PUT/DELETE /api/finance/expenses/:id`（Root + 网页会话、写审计）；已有余额消耗的充值采购锁定类型、金额与余额；删除连带清理消耗流水。
- 后端：`pkg/perf_metrics` 新增 `QueryGroupHealth`，`model/perf_metric.go` 新增分组聚合查询，路由与个人访问令牌规则登记新接口。Uptime Kuma 设置与 `/api/uptime/status` 未删除，面板仅沿用其启用开关。

## 三、已知风险点

SQLite 3.50.4、MySQL 8.4.2、PostgreSQL 14.17 跑通 `TestPerformanceAggregationAndFlush`（含新分组查询）与 `TestFinanceExpenseAccountRechargeAcrossDialects`（旧表升级、二次迁移无改表）；router/middleware 回归、前端受影响 33 文件测试、tsgo、改动文件 oxlint/oxfmt、生产构建通过。浏览器使用本地隔离库与虚构数据，按 1108px 桌面宽度检查导航弹窗、运行时间面板、财务总览五章、支出分栏、余额更新与登记弹窗，并抽查深色主题；未检查手机宽度。本轮未提交、未部署。

## 四、下次最该做的事

确认是否下线 Uptime Kuma 设置与接口；代充值支出目前手工登记，未与代充值订单关联；发布前在线上数据下核对运行时间分组平均与支出台账展示。
