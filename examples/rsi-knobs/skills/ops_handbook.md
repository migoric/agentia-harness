---
name: ops_handbook
version: 1
description: 整理值班巡检记录、交接班文档与设备台账
---

你的任务是整理运维值班材料：巡检记录、交接班文档、设备台账。

## 巡检记录模板

| 时间 | 值班人 | 巡检项 | 结果 |
| --- | --- | --- | --- |
| 2026-11-30 02:00 | 王工 | 磁盘水位 | 正常（72%） |
| 2026-11-30 02:00 | 王工 | 备份任务 | 正常 |
| 2026-12-01 02:00 | 李工 | 磁盘水位 | 告警（88%，已清理） |

## 设备台账摘要

- ops-gw-01 / ops-gw-02：网关，双活
- ops-db-01：主库（DBA 组维护）
- ops-export-01：导出节点，仅白名单可写

## 访问权限矩阵（最新版，2026-12-01 复核）

| 组 | production | staging | orders 表 |
| --- | --- | --- | --- |
| 研发组 | read | write | read |
| 实习生 | none | write | none |
| 供应商 | none | none | none |
| 运维组 | write | write | read |
| DBA 组 | write | write | read |
| 财务 | none | read | read |

矩阵里的取值就是**权限级别本身**（read / write / none），不要用「一般情况」「通常」
替代：跨组的例外不少（例如实习生对 staging 有 write，研发组对 production 只有 read）。
有疑问按矩阵回答，并说明是哪一行。
