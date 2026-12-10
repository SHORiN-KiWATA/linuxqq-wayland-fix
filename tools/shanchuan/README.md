# QQ闪传 Linux 命令行工具

Linux QQ（NTQQ）的闪传入口由服务端开关（`showFlashTransferEntrance`）控制，
Linux 客户端拿不到该配置，因此 GUI 里没有「发闪传 / 文件中心」入口。
但闪传的下载/读取接口（`qfile.qq.com` web 网关，匿名 noauth）是通的，
于是用纯 Python 实现了收发两端的 CLI。

依赖：仅 Python3 标准库；`qq-shanchuan-card` 的 PNG 渲染需要 Pillow
和 Noto CJK 字体（`/usr/share/fonts/noto-cjk/`）。

## qq-shanchuan-get — 下载闪传

```bash
qq-shanchuan-get <code|url> [输出目录]
# 例：qq-shanchuan-get lP12Xr4Ua4
# 例：qq-shanchuan-get https://qfile.qq.com/q/lP12Xr4Ua4 ~/Downloads/某闪传
```

- `GetFilesetIDByCode` 页面解析 code → fileset_id
- `GetFileList` 分页拉全部文件
- `BatchDownload`（oidb 0x9248_4）批量取直链，逐个下载并校验大小
- 已下载且大小一致的文件自动跳过，可断点续跑

## qq-shanchuan-card — 给闪传画本地卡片

```bash
qq-shanchuan-card <code|url> [-o 输出目录] [--no-png] [--no-html]
```

Linux 客户端收到闪传只显示纯文本链接。此工具匿名调 `GetFileset`
（oidb 0x93d3_1）+ `GetFileList`（0x93d4_1）拉取：
标题、发送人昵称、封面图、文件列表、总大小、剩余有效期，
然后本地渲染：

- **PNG 卡片**：PIL 绘制，深色圆角卡片 + 封面 + 文件列表（见下）
- **HTML 卡片**：自包含单文件，封面 base64 内嵌，浏览器直接打开

```bash
qq-shanchuan-card lP12Xr4Ua4 -o ~/Pictures
# → ~/Pictures/闪传_lP12Xr4Ua4.png / .html / _cover.jpg
```

## qq-shanchuan-watch — 收到闪传自动画卡片

```bash
qq-shanchuan-watch          # 前台守护（每 5s 轮询消息库）
qq-shanchuan-watch --once   # 单次扫描
qq-shanchuan-watch --seed   # 仅初始化状态
```

数据源：SnowLuma 容器 OneBot 消息库（volume 直读、只读）。
检测到新消息含 `qfile.qq.com/q/<code>` 时自动调 `qq-shanchuan-card`
渲染 PNG 到 `~/Pictures/闪传卡片/`，并 `notify-send` 通知。
环境变量 `SHANCHUAN_DB` / `SHANCHUAN_OUT` 可改路径。

## 网关签名说明

`https://qfile.qq.com/http2rpc/gotrpc/noauth/<方法>`，请求头：

- `x-qq-ar-nonce` / `x-qq-ar-timestamp` / `x-qq-ar-signature`：
  `HMAC-SHA1("9EB18BB9ED457684", body+nonce+ts)` 的 hex
- `x-oidb: {"uint32_command":"0x....","uint32_service_type":"n"}`（缺了会 4001）
- `cookie: uin=9000002;p_uin=9000002;`（dummy uin 即可匿名访问公开闪传）
- body 需要 `"scene_type": 103`

## 已知限制

- **上传（发闪传）不可行**：uKey 由登录态 oidb 长连接经
  `createRemoteFlashTransferFileSetReq` 下发，web 网关无对应方法，
  手机/桌面客户端走的是同一条内部通道，没有可冒充的独立协议入口。
  Linux 上想传文件请打包后以普通文件发送。
- 发送人昵称若被特殊字符（U+3164 等）隐藏，卡片显示「好友」。
- 闪传有有效期，过期后 `GetFileset` 返回失效状态，卡片会画不出来。