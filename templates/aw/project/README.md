# <project> 文档中心

<description>

## 文档入口

- [文档模板](_template/README.md)
- [任务通讯模板](_template/任务通讯/README.md)
- [跨版本公共资料](common/README.md)

## 目录结构

- `versions/`：所有版本目录（`1.0.0`、`1.2.0`、`n.n.n` 等）。
- `common/`：跨版本公共资料。
- `_template/`：版本文档模板（`cli aw task new` 会复制它来初始化新版本）。
- `AGENTS.md`：本产品的文档中心协作约定。

仓库清单由 `cli aw project list` 查看，元数据保存在 workspace 的 `.aw/projects/<project>.json`。

## 版本

| 版本 | 状态 | 入口 |
| --- | --- | --- |
