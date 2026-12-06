# 应急救援记录仪

救援队员离线记录出警任务、人员状态和装备消耗，回站后核对本机留存日志并上传指挥中心。

界面使用 Vue 3 + Vite + TypeScript。业务数据由
`frontend/src/data/` 下的本地数据层提供：首次打开用示例数据播种，之后的登记、筛选与状态流转
结果都持久化在浏览器 `localStorage` 里，刷新或重开浏览器都还在。dev server 已关掉自动打开页面，
启动后按终端打印的地址手工打开。

## 目录结构

```text
.
├── frontend/                 Vue 3 + Vite + TypeScript 前端（唯一运行单元）
│   ├── src/views/WorkbenchView.vue|tsx  全部模块共享工作台
│   ├── src/domain/           每个模块独立数据计算与状态逻辑
│   ├── src/api/local-service.ts   本地数据服务：列表、筛选、动作流转、导出
│   ├── src/data/             模块元数据 / 示例数据 / localStorage 持久化
│   └── vite.config.ts        dev server 配置（open: false，无 /api 代理）
├── .gitignore
└── docker-compose.yml
```

## 启动

```bash
cd frontend
npm ci
npm run dev
```

前端默认监听 `http://127.0.0.1:5173/`，dev server 不会自动打开浏览器，需要自己访问。

生产构建：

```bash
cd frontend
npm run build
```

## 业务模块

| 模块 | 目录 | 业务对象 | 主要字段 |
| --- | --- | --- | --- |
| 任务登记 | `mission` | 任务 | 任务编号、报警时间、事故类型 |
| 出动班组 | `team` | 班组 | 班组编号、值班日期、出勤人员 |
| 伤员登记 | `casualty` | 伤员 | 伤员编号、伤情等级、初步处置 |
| 装备消耗 | `supply` | 装备消耗 | 消耗编号、装备名称、消耗数量 |
| 检伤分类 | `triage` | 检伤 | 检伤编号、分类颜色、处置优先 |
| 区域管控 | `area` | 区域 | 区域编号、管控级别、警戒范围 |
| 生命体征 | `vital` | 体征 | 体征编号、心率读数、血氧浓度 |
| 转运记录 | `transport` | 转运 | 转运编号、伤员编号、目的地院 |
| 危险辨识 | `hazard` | 危险 | 危险编号、危险类型、危险等级 |
| 收队总结 | `debrief` | 总结 | 总结编号、任务编号、经验记录 |
| 通讯记录 | `comm` | 通讯 | 通讯编号、通讯时间、通话对象 |
| 现场气象 | `weather` | 气象 | 记录时间、风向角度、风速读数 |
| 演练记录 | `drill` | 演练 | 演练编号、演练主题、演练日期 |
| 车辆检查 | `gear` | 车辆 | 车辆编号、检查日期、燃油余量 |
| 车检交换 | 独立页 `/inspection-exchange` | 车检记录/补给凭据 | 车辆编号、检查日期、里程原值、交换格式、来源文件、补给凭据编号 |
| 急救包清单 | `medkit` | 急救包 | 包体编号、物品名称、现有数量 |
| 氧气余量 | `oxygen` | 氧气 | 瓶体编号、当前压力、预估时长 |
| 队员定位 | `position` | 定位 | 定位编号、队员编号、经度坐标 |
| 水源定位 | `hydrant` | 水源 | 水源编号、水源类型、水源压力 |
| 障碍物标记 | `barrier` | 障碍 | 障碍编号、障碍类型、障碍位置 |
| 出警简报 | `report` | 简报 | 简报编号、任务摘要、处置时长 |

## 车检交换与补给核对

车检交换是独立工作台（导航「车检交换」，路由 `/inspection-exchange`），把手机上的旧版未分版本
单表 CSV 迁移到可携带补给对照凭据的新版 V2 交换格式，同时保持与旧包兼容。

- 两种载体：`legacy-csv`（旧版单表 CSV，按表头列名映射，必需列为车辆编号、检查日期、里程读数，
  里程等字段**原值保留**，如 `01820` 不丢前导零、不转数字）与 `v2`（JSON 信封
  `rescue-vehicle-inspection` V2，`inspections` + `receipts`，凭据随车检一起交换）。
- 导入流程：选文件只做预检（CSV 先只读校验旧机环境留存的 `gear` 清单），点「确认导入」才落账；
  文件选择器改选后取消不会产生任何写入。解析失败整单记「失败」并保留编号，可用「按原编号重试」；
  同一文件靠内容指纹去重，重复导入自动跳过。
- 迟到同车同日表并入既有车检记录（两版里程原值与文件来源都保留在 `mergedFrom`），不新建第二次车检；
  勾选「独立车检」导入时才生成 `INS-xxxx-2` 等独立编号，同车两次车检可各持凭据、分别回查。
- 兼容旧版：导入的车检镜像进 `gear` 表（额外带 `车检记录编号/交换格式/来源文件` 列，旧版构建照常可读
  车辆编号、检查日期、里程原值）；补给核对结果回写进 `supply` 待办（`车检记录编号/补给凭据编号/
  车检来源文件/车检格式/车检核对结果`），切回旧版后仍能凭原回执追溯。
- 核对规则（`src/domain/inspection-io.ts` 的 `decideReconcile`）：同一领料已关联目标车检时，
  迟到表不能重复确认同一次实际领料；已关联别的车检且未声明独立时提示「属于此前那次检查」；
  显式声明独立的第二次车检才允许另办领料。回查入口在车检交换页与装备消耗页，显示采用的车检、
  凭据与对应文件来源，并区分 `v2` / `legacy-csv`。
- 持久化：车检记录、凭据关联、导入历史分别存于 localStorage 的
  `rescue-logger:inspections`、`rescue-logger:receipts`、`rescue-logger:import-history`，
  与既有 `rescue-logger:entries` 互不覆盖；无 localStorage 时退化为内存存储。
- 测试：`npm test`（esbuild 打包纯领域/服务层后用 `node --test` 运行，无需浏览器）。

## 约定

- 所有模块共享 `frontend/src/views/WorkbenchView.vue|tsx`，读写统一走
  `frontend/src/api/local-service.ts`。
- 字段、状态、动作与流转目标集中在 `frontend/src/data/modules.ts`；示例数据在
  `frontend/src/data/seed.ts`。
- 状态流转由 `local-service.ts` 统一落盘，模块级字段校验和动作规则在
  `frontend/src/domain/<模块>.ts`，共享页面不写业务判断。
- 想回到初始数据：清掉浏览器里 `rescue-logger:entries` 这一项，或调用 `resetModule(模块)`。
