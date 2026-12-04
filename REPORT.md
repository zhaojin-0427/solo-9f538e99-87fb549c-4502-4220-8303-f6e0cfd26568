# 交付报告：单面展墙 · 窗光直晒核对页

- 交付日期：2026-12-03
- 工作目录：`/workspace`（git 基线提交 `ec990be` 为空归档，本次全部为新增文件，未提交 git——用户未要求提交）
- 技术栈：Flask 3.0.3 + 原生 SVG/JavaScript 单页 + SQLite（WAL）+ Docker Compose（Gunicorn）
- 运行方式：`docker compose up --build` 后访问 <http://localhost:8000>；本地等价运行见 README.md

---

## 1. 需求逐条落实

| 需求 | 落实情况 |
| --- | --- |
| Flask 做单面展墙核对页 | `app/` Flask 应用，`GET /` 返回单页；左侧 SVG 展墙图、右侧录入/试挂/待挪/登记四个面板，无前端构建依赖 |
| 录入矩形光斑宽高 + 各测点时刻、左上角坐标 | 校正/录入表单含墙宽高、光斑宽高和可增删的测点表（时刻 `HH:MM:SS`/`HH:MM`、X、Y）；API 也接受数字秒数 |
| 相邻测点间匀速移动，只核对首末测点之间 | `app/geom.py` 对每段做 u∈[0,1] 线性插值；时段只在 `[t_first, t_last]` 内计算；单元测试覆盖两段折点合并 |
| 墙面图上框选矩形挂位 | SVG Pointer Events 拖框（支持鼠标/触摸，`touch-action:none`），坐标按 `getScreenCTM` 精确换算到 cm；也可手填坐标核对 |
| 列出直晒时段，擦边不算 | 四个穿越余量线性不等式求可行区间 + 中点正面积核验；仅边线/角点接触返回空时段。有 4 个专门擦边用例（末点共边、恒共边、角点相触、擦边后进入） |
| 校正提交期间另一窗口仍可查挂位 | SQLite WAL + `busy_timeout` + 毫秒级单事务；服务端多线程（Flask `threaded=True` / Gunicorn `gthread 8`）；948 请求并发实测 0 锁错误；浏览器脚本开第二窗口验证 |
| 登记只收按入账时实测全程不晒的位置 | `POST /api/positions` 服务端用**当时现行实测**复算，有正面积直晒即返回 `422 SUNLIT_REJECTED` 且不写库；登记快照 `meas_version` |
| 待挪清单按同一份现行实测列位置和时段，原登记保留 | `GET /api/tomove` 每次按 active 实测从 `positions` 实时派生；校正只新增实测版本并切换 active，**从不修改/删除 positions**；列表显示入账版本与现行版本 |
| 校正失败沿用原实测 | 全量校验先于写库；写入在 `BEGIN IMMEDIATE` 单事务内“插入新集+测点→切换 active→提交”，异常回滚；4 类非法载荷 + 空校正实测均 400 且版本不变；浏览器里重复时刻校正后提示“沿用现行实测 v2” |
| SQLite 存实测和挂位 | 3 张表：`measurement_sets`（版本/现行标记/尺寸/备注/时间）、`measurement_points`、`positions`；校正历史版本保留 |
| Docker Compose 启动后能网页试挂和校正 | `Dockerfile`（python:3.12-slim + gunicorn）、`docker-compose.yml`（8000 端口、命名卷 `wall-data`、healthcheck）、`docker-entrypoint.sh`（幂等建表种子）；页面全流程已在真实 Chromium 走通 |
| 交付前检查实际改动、走关键流程、写明实现/实测/未完成 | 本报告；测试与走查脚本均在 `tests/`、`scripts/`，截图在 `docs/screenshots/` |

## 2. 实现内容

### 2.1 核心算法（`app/geom.py`，无框架依赖、可独立测试）

- 时间解析：`HH:MM`、`HH:MM:SS[.f]`、数字秒；输出统一 `HH:MM:SS` 与中文时长。
- 对相邻测点段，设段内参数 u，光斑左上角 `S(u)=(x0+dx·u, y0+dy·u)`。直晒要求挂位与光斑在 x/y 上**同时正长度相交**，等价于四个线性余量严格为正：
  `g1=挂右-光左`、`g2=光右-挂左`、`g3=挂下-光上`、`g4=光下-挂上`（各为 `a+b·u`）。
- 由每个线性约束求 u 的开区间边界，交集非空后用区间中点核算真实重叠长度 > 1e-9（坐标单位），剔除零宽擦边与浮点噪声；端点时刻即临界擦边时刻，仅用作时段边界展示。
- 各段结果映射回秒并合并相交/相接段（容差 1e-6 s），输出 `start/end`（原始秒）、`start_label/end_label`、`duration`、`duration_label` 与总时长。
- 前端 `app/static/app.js` 内有同构的 `spotAt/overlapPositive`，仅用于时间轴拖动/播放时“此刻是否直晒”的实时徽标；**时段清单与登记闸门一律以后端结果为准**。

### 2.2 后端（`app/`）

- `db.py`：SQLite schema（含 CHECK 约束、索引、外键）、WAL/`synchronous=NORMAL`/`busy_timeout=8000`；空库种子 v1（400×260 墙、120×80 光斑、5 个测点 09:00–10:20 沿左下→右上）与 2 条全程不晒登记（A-01 右下、A-02 左上）；`insert_correction()` 单事务原子切换版本；DB 路径每次连接动态读 `WALL_DB`。
- `routes.py`：页面路由 + JSON API（`/api/health|state|check|positions|tomove|correct`）；矩形/数值/墙界校验；校正载荷逐条错误收集（≥2 测点、时刻可解析且严格递增不重复、尺寸正有限、≤500 测点、1MB 请求上限）；登记 422 闸门；统一 JSON 错误体。
- `__init__.py`：应用工厂，启动幂等建表。
- `wsgi.py`：Gunicorn/`python wsgi.py` 入口。

### 2.3 前端（`app/templates/index.html` + `static/app.js` + `styles.css`）

- 单页三列响应式布局（宽屏左图右栏，窄屏堆叠），暖纸色展墙风格。
- SVG 墙面：米黄墙底、10cm 细网格/50cm 主网格与坐标刻度；5 个实测光斑方框 + P1–P5 时刻标签 + 左上角虚线轨迹；已登记挂位按现行核对结果着绿色（全程不晒）/红色脉冲（待挪）并显示名称。
- 交互：拖动框选自动核对；坐标输入 + 核对按钮/回车；时间轴滑块与 12 秒压缩播放动画，实时显示当前光斑与“此刻直晒/不晒（擦边不计）”；核对结果时段表；安全才放开登记；校正表单回填现行实测、提交中按钮文案提示“其他窗口仍可查询”、失败逐条显示错误并保留页面旧实测。
- 待挪清单卡片含时段、入账/现行版本、“在图上定位”（蓝色 halo 高亮 + 滚动到图）与“以此位试挂核对”；已登记列表完整保留全部记录。顶栏版本徽标可点击刷新。

### 2.4 容器化

- `Dockerfile`：`python:3.12-slim`，先拷 `requirements.txt` 装依赖（Flask 3.0.3、gunicorn 23.0.0），再拷 `app/`、`wsgi.py`、入口脚本；`WALL_DB=/app/data/wall.db`；CMD 为
  `gunicorn -w 1 -k gthread --threads 8 --timeout 60 -b 0.0.0.0:8000 wsgi:app`。
- `docker-compose.yml`：服务 `wall-check`，端口 `8000:8000`，命名卷 `wall-data:/app/data`（重建容器数据保留，`down -v` 才清除），`restart: unless-stopped`，`/api/health` 健康检查。
- `docker-entrypoint.sh`：先 `python -m app.db` 幂等初始化，再 exec Gunicorn。

### 2.5 演示数据的设计（便于评审复现）

- v1 轨迹（全局匀速）：光斑左上 `(10,170)→(250,50)`，每 20 分钟一段。
  - 晒位示例 `[150,120,80×60]`：直晒 **09:06:40–10:13:20**（4000 秒）。
  - 种子 A-01 `[280,180,100×70]`、A-02 `[10,10,80×50]` 按 v1 全程不晒，故可登记。
- 校正 v2（表单/脚本已内置同一组）：轨迹改为 `(10,60)→(250,180)` 向右下，
  A-01 变为 **09:50:00–10:20:00（30 分钟）** 直晒并进入待挪；A-02 仅在 09:00 与光斑共边（擦边）仍不晒。

## 3. 实测结果（均为本沙箱真实执行）

### 3.1 自动化测试

命令：`python3 -m unittest discover -s tests`（Python 3.11.2，Flask 3.0.3）

```
Ran 24 tests in 0.060s
OK
```

- `tests/test_geom.py`（14 例）：时刻解析/格式化；种子 v1 两登记位安全；晒位时段精确到秒（32800/36800）；v2 下 A-01 时段 35400/37200；A-02 擦边仍安全；4 个擦边/角点用例；擦边后进入计晒；全程覆盖；单点无区间；折点两段合并。
- `tests/test_api.py`（10 例，临时 SQLite + Flask test client）：健康/首页/静态资源；晒段 API；安全与擦边；超墙 400；晒位登记 422 且不入库；安全登记 201；4 类无效校正 400 且版本停留 v1、待挪为空；有效校正切 v2 且待挪派生正确；v2 后失败校正仍 v2；**用同一 DB 文件重建 app 后版本/登记/待挪全部恢复**。
- `node --check app/static/app.js` → 语法 OK（Node v22.23.4）；`python3 -m compileall app tests scripts wsgi.py` → 全部编译通过。
- `docker-compose.yml` 经 PyYAML 解析：服务 `wall-check`、`8000:8000`、卷 `wall-data`、healthcheck 齐备；`Dockerfile` 关键指令齐全；`docker-entrypoint.sh` 通过 `sh -n`/`bash -n`；`WALL_DB=... python3 -m app.db` 输出“SQLite 已初始化 … 现行实测 v1 … 测点 5 个，登记挂位 2 条”。

### 3.2 关键流程 HTTP 走查（对真实运行的服务）

命令：`WALL_DB=/tmp/wallflow/wall.db PORT=8010 python3 wsgi.py` 后
`python3 scripts/http_flow.py --base http://127.0.0.1:8010`

```
== 关键流程走查：http://127.0.0.1:8010 ==
  ✅ GET /api/health 200
  ✅ 首页 HTML 200 且含标题
  ✅ 静态 app.js / styles.css 可访问
  ✅ 种子现行实测为 v1、5 个测点、区间 09:00–10:20
  ✅ 试挂晒位：1 段直晒 09:06:40–10:13:20（4000s）
  ✅ 种子 A-01（右下）按 v1 全程不晒
  ✅ 擦边情形（末测点共边）不计直晒 — periods=[]
  ✅ 挂位超出墙范围被 400 拒绝
  ✅ 晒位登记返回 422 SUNLIT_REJECTED
  ✅ 被拒晒位未入库（仍只有 2 条种子登记）
  ✅ 全程不晒位置登记成功 201（走查安全位 T2，入账 v1）
  ✅ 4 类无效校正全部 400（宽高为 0 / 时刻重复 / 时刻不可解析 / 测点不足）
  ✅ 全部校正失败后现行实测仍为 v1；v1 下待挪清单为空
  ✅ 有效校正提交成功并切换 v2
  ✅ 待挪清单按现行 v2 派生：A-01 09:50:00–10:20:00（30 分），A-02 不在列；T2 09:56:40–10:20:00
  ✅ 同一份现行实测驱动试挂核对：A-01 现在晒 09:50–10:20
  ✅ 原登记全部保留（3 条），入账版本快照仍为 v1
  ✅ v2 之后再提交空校正仍被拒；校正失败沿用原实测：版本仍为 v2
== 结果：24 通过 / 0 失败 ==
```

**重启持久化**：杀掉 8010 进程后用同一 `WALL_DB` 重启，`GET /api/state` 仍为 v2、3 条登记、待挪 2 条且时段完整恢复。

### 3.3 并发（“校正提交期间另一窗口仍可查”）

对 Flask 多线程开发服务器（8011，独立空库）运行
`python3 scripts/concurrency_check.py`（4 写线程各 10 次有效校正并穿插 8 次必失败校正；12 读线程各 25 轮“核对→状态→待挪”；共 948 个请求）：

```
持续 2.37s；校正成功 40 次；核对请求 300 次；总请求 948
延迟(毫秒) p50=29.9 p95=55.5 p99=85.8 max=675.9
最终现行版本 v41（预期 v41，种子 v1 + 成功校正次数）
错误 0 条；自洽性异常 0 条
✅ 并发期间所有查询正常、校正串行生效、无锁错误
```

对 **Dockerfile 同款 Gunicorn 命令**（`gunicorn -w 1 -k gthread --threads 8 -b 127.0.0.1:8012 wsgi:app`，独立库）跑较小规模：507 请求、24 次校正全部成功、最终 v25=1+24、错误 0；延迟 p50=17.3ms / p95=37.8ms / max=92.9ms。

### 3.4 真实浏览器走查（Playwright + Chromium 1148）

`node scripts/browser_smoke.cjs`（1440×1000 无头 Chromium，指向全新 8013 实例）：

```
19/19 通过；页面脚本错误 0，控制台错误 1
```

唯一控制台 400 是脚本**故意提交重复时刻校正**触发的预期响应，页面正确显示失败提示。覆盖：首屏 v1 徽标与 SVG 5 光斑/2 登记渲染；鼠标拖框 `[150,120]→[230,180]` 自动核对出 `09:06:40–10:13:20` 且登记按钮禁用；改填安全位 `[300,180,80,60]` 核对通过并登记“浏览器试挂位 B1”；播放动画时间轴走动、实时徽标出现；表单填入 v2 五测点并提交→v2；待挪清单出现 A-01（09:50:00–10:20:00）与 B1（09:56:40–10:20:00），计数 2；重复时刻校正失败后徽标仍 v2、待挪仍 2；“在图上定位”出现蓝色 halo；**新开第二个浏览器窗口**直接看到同一份 v2 待挪清单且无脚本错误。

关键截图（已随交付放入 `docs/screenshots/`，中文使用文泉驿字体渲染）：

- `docs/screenshots/01-initial-sun-trial-v1.png`：v1 首屏，拖框晒位与时段结果、待挪为 0；
- `docs/screenshots/02-tomove-after-correction-v2.png`：v2 校正后墙面轨迹下移、待挪清单 2 条及时段；
- `docs/screenshots/03-failed-correction-keeps-v2.png`：无效校正红色报错与“仍沿用现行实测 v2”；
- `docs/screenshots/04-second-window.png`：另一窗口看到同一份现行实测。

> 沙箱默认无中文字体/浏览器库，截图环境是在 `/tmp` 下用 Debian bookworm deb 解包的私有库与文泉驿字体凑成的，仅用于本次验证；交付物本身不依赖这些（字体在查看者浏览器中渲染，容器也不需要字体）。

## 4. 未完成项与环境限制（如实说明）

1. **未能在本沙箱实际执行 `docker compose up --build`**：环境中没有 `docker`/`docker compose` 可执行文件、没有 `/var/run/docker.sock`，且无 root/sudo（`apt` 不可用）。已用以下等价手段覆盖容器路径：Compose/YAML 与 Dockerfile 静态校验、入口脚本语法检查、`python -m app.db` 初始化、以及**与 Dockerfile CMD 完全相同的 Gunicorn 参数**启动并通过 health/state/并发走查。在具备 Docker 与 PyPI 网络的机器上执行 `docker compose up --build` 应可直接启动；若构建网络受限，可在 Dockerfile 的 pip 行加内网镜像 `-i`。
2. 浏览器自动化依赖的 Chromium 系统库与 CJK 字体是在 `/tmp` 临时补齐的（未写入交付目录、未改系统）；`scripts/browser_smoke.cjs` 是可选验证脚本，缺 Playwright 时以退出码 2 明确提示，不影响应用与测试。
3. 产品范围按题面收敛，刻意未做：登录/权限与多用户；多面墙/多光斑；跨日时刻与时区；登记删除接口（题面要求原登记保留，待挪为派生视图）；校正历史的一键回滚 UI（历史实测集与测点已完整保留在 SQLite，加回滚接口即可）；待挪清单导出 CSV/打印。
4. 前端动画的实时日晒指示使用与后端同构的轻量几何，仅作演示；任何登记/清单结论均以后端权威计算为准（两套实现的关键数值已被同一组断言与浏览器联动验证）。
5. 本次未执行 git commit（用户未要求）；全部交付为工作区新增文件，`__pycache__`、`*.db*` 已由 `.gitignore` 排除。

## 5. 复现实验一览

```bash
# 后端与算法测试
python3 -m unittest discover -s tests -v

# 启动服务（任选其一）
docker compose up --build                 # 目标环境
WALL_DB=/tmp/demo.db PORT=8000 python3 wsgi.py   # 本地

# 关键流程与并发（另开终端）
python3 scripts/http_flow.py --base http://127.0.0.1:8000
python3 scripts/concurrency_check.py --base http://127.0.0.1:8000
# 浏览器走查（可选）
NODE_PATH=<playwright-node_modules> BASE_URL=http://127.0.0.1:8000 node scripts/browser_smoke.cjs
```

手工体验主线：打开页面即见 v1 演示数据 → 在墙图中部拖框（约 150,120 到 230,180）看到 `09:06:40–10:13:20` 且不能登记 → 改框右下角 `(300,180,80×60)` 核对通过并登记 → 在右侧校正表把 5 行测点改成报告 2.5 的 v2 数据并提交 → 待挪清单出现 A-01 `09:50:00–10:20:00` → 故意把两行时刻改成相同值提交，看到失败提示且页面仍是 v2。

---

# 连续登记缺陷修复（2026-12-04 增量交付）

## 6. 修复的问题（对照题面）

| # | 题面描述的缺陷/要求 | 根因 | 修复 |
| --- | --- | --- | --- |
| 1 | 上一笔等回执时要能给下一处挂位填名字；旧实现一笔登记成功才清空名字、被拒还会把下一处标成不能登记 | 登记按钮在 `await` 回执期间整体 `disabled`；名称框在成功回执后才清；422 时用被拒结果调 `renderCheckResult` 覆盖了当前草稿的核对结论 | 确认即快照入队并**立即清空名称框**；登记按钮的可用性只绑定“当前草稿最新核对结论”，与在途回执解耦；422 只更新本笔回执，不再触碰试挂面板 |
| 2 | 确认时记下本笔名称和坐标，等待期间可核对并确认别处 | 旧实现只有单一 `trial`/`checkResult`，登记请求直接闭包引用可变草稿 | 新增登记队列 `entries`，确认时把 `{name, rect}` **快照**成独立 entry，后续改草稿不影响在途笔 |
| 3 | 同一名称+坐标还有一笔在等回执时，重新核对也不能再发一笔 | 旧实现无在途去重 | `pendingEntryFor()` 按 `名称@规范化坐标` 查找 `pending` 笔；命中则提示并拦截，不发请求；坐标按 1e-6 规范化，避免浮点尾差绕过 |
| 4 | 网页按挂位显示每笔：等待 / 已登记 / 已拒收，并说明拒收原因 | 旧实现只有一条瞬时 `registerMsg`，无逐笔状态 | 新增「登记回执」面板（三态徽标+计数+拒收原因+直晒时段），墙面新增等待（紫虚线）/拒收（红虚线）图层与图例 |
| 5 | 收到回执时保留另一处的草稿和核对结论 | 旧实现回执处理会重绘全局核对结论 | 回执 `then/catch` 只写对应 entry；`trial`、`checkResult`、试挂输入框原样保留（前端测试逐字段断言） |
| 6 | 两笔都成功时清单须保留两条，迟到的旧清单不能盖掉新记录 | 每次登记成功都无条件 `positions = 响应`，慢响应会回滚列表 | `loadPositions()` 引入单调请求序号 `positionsReqSeq`，响应返回时若不是最新请求即丢弃；旧清单永不覆盖新清单 |

## 7. 改动文件

- `app/static/app.js`（主要改动）
  - 新增登记队列：`entries/entrySeq`、`rectKey/entryKey/pendingEntryFor`、`renderReceipts/renderEntriesLayer`、`nowLabel`；
  - 重写登记按钮处理：确认即快照入队、名称即清、在途不阻塞、去重拦截、回执只改本笔、清单刷新与登记结论分离；
  - `loadPositions()` 加请求序号守卫，丢弃迟到旧清单；
  - 新增 SVG 图层 `layerEntries`，并在 `renderWall` 中挂载。
- `app/templates/index.html`：新增「登记回执」卡片（`#receiptCard/#receiptList/#receiptCount`）与墙面图例（等待/拒收）。
- `app/static/styles.css`：回执卡片、三态标签、拒收原因、等待/拒收图例样式。
- `app/db.py` + `app/__init__.py`：新增 `configure_db_path()`，应用工厂注入的显式 DB 路径优先于 `WALL_DB` 环境变量。**这是顺带修复的真实缺陷**——此前测试用 `create_app(db_path=...)` 建的库与路由无参 `db.connect()` 实际访问的库可能不是同一个（环境变量会覆盖显式参数）；生产路径（不传参）行为完全不变。
- `tests/test_api.py`：新增 `ConcurrentRegistrationTest`（2 例）——8 笔安全位并发登记全部 201 且一条不丢、5 笔晒位并发登记全部 422 且零入库。
- `scripts/frontend_registration_test.cjs`（新增）：jsdom + 可控假 fetch 的前端竞态复测，5 场景 37 断言。
- `README.md`：补充连续登记/回执面板说明与新测试入口。

## 8. 实测结果（本环境真实执行）

环境：Python 3.11.2 + Flask 3.0.3（venv 位于 `/tmp/wallvenv`）、Node v22.23.4、jsdom 25（装在仓库外 `/tmp/pwui`）。

```
# 1) 后端单元 + 集成（几何 14 + API 流程 10 + 并发登记 2）
python -m unittest discover -s tests
Ran 26 tests in 0.102s — OK

# 2) 前端连续登记竞态复测（jsdom，假 fetch 精确控制回执时序）
node scripts/frontend_registration_test.cjs
== 前端连续登记复测：37/37 通过 ==
  场景 A 连续登记：等待期可确认第二处、名称即清、回执只改本笔、草稿/核对结论保留（16 断言）
  场景 B 回执倒序：先放新清单(4条)再放旧清单(3条)，旧清单被丢弃，两条新登记都在
  场景 C 422 拒收：本笔标拒收+原因+时段，当前草稿与可登记状态不变，拒收不触发清单 GET（9 断言）
  场景 D 在途去重：同名同坐标重复确认不再发 POST；换名/换坐标视为新笔；回执后可再发（8 断言）
  场景 E 三态计数：等待/已登记/已拒收计数与排序正确（4 断言）

# 3) HTTP 24 步关键流程，服务用 Dockerfile 同款 Gunicorn 命令启动
#    gunicorn -w 1 -k gthread --threads 8 --timeout 60 --graceful-timeout 30 -b ... wsgi:app
python scripts/http_flow.py --base http://127.0.0.1:8012
== 结果：24 通过 / 0 失败 ==

# 4) 948 请求并发校正/查询
python scripts/concurrency_check.py --base http://127.0.0.1:8011
校正成功 40 次；核对 300 次；总请求 948；错误 0；锁错误 0；最终版本 v41 与预期一致

# 5) 静态检查
node --check app/static/app.js — OK
python -m compileall app tests scripts wsgi.py — 全部通过
```

开发过程中前端复测还真实抓到一个回归：删除 `lastPositionsRespSeq` 变量声明时漏删其赋值行，导致 `loadPositions()` 必抛 `ReferenceError`（Promise 吞错，页面清单静默不刷新）。该问题由场景 A 的清单断言捕获并已修复，回归后 37/37 通过。

## 9. 待补项与环境限制

1. **Docker Compose 未能在本环境实跑**：无 `docker`/`podman`/`nerdctl` 可执行文件、无 socket、无 root（`apt` 源也不可用）。`docker-compose.yml`/`Dockerfile`/`docker-entrypoint.sh` 本次未改动且保持自洽；已用**与 Dockerfile CMD 完全相同的 Gunicorn 命令 + 命名卷等价的 `WALL_DB` 路径**跑通 health/24 步流程/948 并发。需在有 Docker 的机器执行 `docker compose up --build` 后访问 <http://localhost:8000> 做最终确认。
2. **真实 Chromium 走查未能执行**：Playwright 的 Chromium 二进制可下载，但运行所需系统库（libnss3/libgbm1/libatk 等）本机完全缺失且无法安装。改用 jsdom 加载**真实 index.html + 真实 app.js** 做 DOM 级复测，覆盖了全部要求的竞态时序；但 jsdom 不执行布局/渲染，像素级外观与真实拖框手势仍建议在有浏览器的环境用 `scripts/browser_smoke.cjs` 复核（该脚本选择器与新 UI 兼容，无需改动）。
3. 去重判定目前在前端按“在途 pending 笔”进行；后端 `POST /api/positions` 仍允许同名同坐标的重复登记（业务上同名挂位多次登记未必非法，故未加唯一约束）。若后续要求服务端也拒绝在途重复，需要引入请求幂等键（client token）而非简单加库约束。
4. 回执面板的 entry 仅保存在页面内存，刷新页面后“等待/拒收”笔不再显示（已登记的仍在服务端清单中）。题面未要求持久化在途回执；如需跨刷新保留，可把 entry 落到 `localStorage` 或后端建回执表。
5. 未执行 git commit（用户未要求）；当前仓库索引在会话开始前即处于“全量删除+未跟踪”的异常状态，本次仅修改工作树文件，未改变该状态。
