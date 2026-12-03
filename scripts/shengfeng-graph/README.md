# 圣丰国际资金回流图谱

用本机 Neo4j 存储账户和付款关系。浏览器一条路径一条路径地显示资金方向、交易时间、金额和凭证位置。SQLite 保留全库底账证据索引，并记录去重前的流水与保留记录之间的对应关系。

## 打开已有图谱

在 FundSift 仓库根目录执行以下命令。

```powershell
node scripts/shengfeng-graph/start.cjs --case-root 'D:/Work/2026/圣丰国际' --port 18741
```

打开命令输出的 `http://127.0.0.1:18741/`。运行窗口保留期间可以继续查询，按 `Ctrl+C` 关闭。省略 `--port` 会使用本机空闲端口，活动地址写入案件目录下 `C中间件/资金回流图谱/viewer-url.txt`。

## 从底稿生成图谱

需要 Node.js 22 或更新版本、FundSift 的 npm 依赖、Java 21、Neo4j Community 5.26.34，以及带 `lxml` 的 Python 3.11 或更新版本。Neo4j 默认从 `D:/Environment/neo4j-community-5.26.34` 读取运行库。也可以通过 `FUNDSIFT_NEO4J_HOME` 指定其安装目录。Java 使用 `JAVA_HOME` 或 `PATH`。

```powershell
$caseGraphInput = Join-Path $env:TEMP ('shengfeng-graph-' + [guid]::NewGuid())
python -X utf8 scripts/shengfeng-graph/import-ledger.py --case-root 'D:/Work/2026/圣丰国际' --out $caseGraphInput
node scripts/shengfeng-graph/start.cjs --case-root 'D:/Work/2026/圣丰国际' --input $caseGraphInput --port 18741
```

取数使用 `D分析过程_修订版/全库银行流水 - 去重修复版.xlsx`，并对照 `D分析过程_修订版/全库/全库银行流水.xlsx`、来源登记和去重核对清单。账户归属取自 `C中间件/shengfeng_accs.json` 中能与底账核对的记录。每次导入将建立一个独立的 `graph-…` 目录。Neo4j store、证据索引和核验计数通过校验后，`current.json` 指向该版本。提取时的临时 CSV 和发布的图谱均含案情，只存放在本机的非 Git 目录。

## 查阅结果

- 默认查找 30 天内、两至四笔交易按时间依次回到起始账户的路径。可以指定起始账户，或在凭证面板从一笔付款继续查。
- 同主体查找需要选择起点。路径经其他账户后进入该主体名下经核对的另一账户时，显示为待核线索。
- 仅有日期或分钟的流水以时间区间处理。相邻区间需要明确先后，全路径使用同一币种。到达查询上限时，页面会提示搜索尚未覆盖完整范围。
- 单侧凭证、双侧凭证和待核记录逐笔标注。点击可查看原工作表、行号、PDF 页码和可用的本机源文件。路径闭合说明流水的账户和时间能够接上，同一笔钱回来了多少需要结合每个账户的完整收支、余额和相关凭证核算。
