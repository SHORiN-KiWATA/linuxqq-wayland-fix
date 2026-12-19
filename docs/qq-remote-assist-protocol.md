# QQ 远程协助插件协议（静态逆向笔记）

目标：`qremoting_sdk.dll`，Windows QQ 9.9.38-55173，x86_64 PE，SHA-256
`a21113ac930f65e02bcf3f0f18fb37bb847820d8b59a8fa5eeaa60161eca4420`。

所有地址为 ImageBase `0x180000000` 下的虚拟地址，分析使用 REA 7.2.0 + Ghidra 12.2
（ephemeral import；checkpoint 仅保存 Ghidra 分析，不改原始 DLL）。

## 接口入口

- `PPP_InitializeModule` @ `0x18037db50`：请求 PPB 接口，缺少必需接口返回 `-1`；
  成功后调用 `0x18032bff0` 初始化消息键。
- `PPP_GetInterface` @ `0x18037ded0`：提供 `PPP_Instance;1.1`、`PPP_Messaging;1.0`、
  `PPP_InputEvent;0.1`（另外把 `PPB_MouseInputEvent;1.1` 也误匹配到 InputEvent 表）。
- `PPP_Instance` 表 @ `0x1810a1858`：
  - DidCreate `0x18037d2c0`
  - DidDestroy `0x18037d3f0`
  - DidChangeView `0x18037d460`
  - DidChangeFocus `0x18037d570`
  - HandleDocumentLoad `0x1800b46d0`
- `PPP_InputEvent::HandleInputEvent` @ `0x18037d580`
- `PPP_Messaging::HandleMessage` @ `0x18032b640`
- `crd_get_api(version=6)` @ `0x180b78d0`，只接受 6，返回表 `0x180ef19c0`；
  `crd_get_win_worker_bridge(version=2)` @ `0x180b7a30`，返回表 `0x180ef1a80`。

## 消息通道

`0x18032bff0` 通过 `PPB_Var::VarFromUtf8` 建立四个字典键：

| 键 | PP_Var 全局地址 |
|---|---|
| `cmd` | `0x1810cc220` |
| `id` | `0x1810cc230` |
| `param` | `0x1810cc240` |
| `value` | `0x1810cc260` |

### JS -> 插件（`cmd` = 0..11）

`HandleMessage` 解析字典 `{cmd: int32, id, param: array}`，把 `param` 展开成最多 10 个
参数后，经 `0x18037c820` 查 `0x180f1b070` 的 12 项函数表：

| cmd | 函数 | 行为 |
|---:|---|---|
| 0 | `0x1800b4690` | 空操作 |
| 1 | `0x18032f0c0` | StartRemoting(self_uin, sdk_version, user_path) |
| 2 | `0x18032f670` | SetDebugInfo(string) |
| 3 | `0x18032f750` | StartRemotingClient(peer_uin)，创建 client 对象 0xb8 字节 |
| 4 | `0x18032f9f0` | StartRemotingHost(peer_uin)，创建 host 对象 0x128 字节 |
| 5 | `0x18032fc90` | StopRemoting |
| 6 | `0x18032fd40` | OnIncomingBufferFromNt(id, action_type, action, buffer) |
| 7 | `0x180330860` | ControlAudioSteam(is_input=1, pause = arg==0) |
| 8 | `0x180330890` | ControlAudioSteam(is_input=0, pause = arg==0) |
| 9 | `0x1803308c0` | SelectScreen(display_id string)（仅 client vtable 执行） |
| 10 | `0x1803308f0` | SetVideoModel(mode int)（仅 client vtable 执行） |
| 11 | `0x180330920` | SetHostTargetBitrateOverride(kbps int)（仅 client vtable 执行） |

cmd 6 的 `action_type`（`remoting_control_mgr.cc`，0x18032fd40）：
- `3`：先 base64 解码，protobuf 字段 `10003`(session id)、`10004`(event code)；
  `event_code=1` = `LCCNNEVT_CONNECTION_ESTABLISHED`，`4` = `LCCNNEVT_CONNECTION_BROKE`。
- `7`：先 base64 解码，字段 `10007`(peer uin)、`10003`(session id)、
  `10009`（`0x2719`，channel_name，字符串/字节），比较 peer uin 后注册 channel/session 映射。空频道名用 `mux`。
- `2`：base64 解码后的不透明控制缓冲，按 session id 路由到会话的 `OnIncomingBuffer`。

原插件的接收函数（`0x180330210`）按回填建立的映射查找数据通道，发送回调（`0x180331e70`）按通道名查对应 session id。两处路由均只依赖回填映射，连接状态通知单独处理。

cmd 9–11 的方法签名来自 client vtable `0x180eed9f0`：+0x30/0x38/0x40 分别落在
`remoting_client_instance.cc` 的 SelectScreen / SetVideoModel / SetHostTargetBitrateOverride。

### 插件 -> JS

`0x18032c2b0` 构造 `{cmd: int32, id: int32, value: array}` 并调用
`PPB_Messaging::PostMessage`。值编码覆盖 int32、double、UTF-8 string、int32 数组、
字符串数组、ArrayBuffer。已定位的 `cmd`：

| cmd（十进制） | 调用点 | 语义 |
|---:|---|---|
| 10002 (`0x2712`) | `0x18032ef70`、`0x180330950` | 错误通知（字符串；后者含 Fatal error/中文提示） |
| 10003 (`0x2713`) | `0x180331570` | `(code, session_id, text)`。代码 2 发送 base64 数据缓冲（`0x180331e70`）。代码 6 请求创建命名通道（`0x1803322f0`），此时 `session_id=0` |
| 10004 (`0x2714`) | `0x180330c50` | `notify ClientScreenInfos`：字典数组，字段 `screen_id,width,height,x_dpi,y_dpi` |
| 10005 (`0x2715`) | `0x180331730` | `NotifyOnFrameSizeChanged(width, height)` |
| 10006 (`0x2716`) | `0x1803318f0` | 单值通知（参数类型截至分析为浮点/64 位值，事件名待确认） |

代码 6 的 `text` 由 `0x18032e8e0` 编码。内容为 base64 包装的 protobuf 字段
`10006`（本端 UIN）、`10007`（对端 UIN）和 `10009`（通道名）。
`0x18041a440` 确认两个 UIN 用 varint 编码，`0x180518a50` 确认通道名用长度前缀编码。
`waiting for nt to create channel(...)` 是 `0x1803322f0` 写入本地日志的文本。

## 原生实现现状

Rust crate 在 `native/remote-assist`，目前实现 `cmd 0..11`、出站 `10002..10006`、
NT base64/protobuf 字段解析、会话状态机，以及最小 PPAPI 外壳（Var/VarDictionary/
VarArray/Messaging/View/Instance/Graphics2D/ImageData/InputEvent 系列）；已在隔离 Linux QQ 中实测
原生加载、消息解码、窗口矩形读取、输入事件注册和 2D 测试帧绘制。WebRTC/TURN 传输与被控端
Wayland 抓屏/注入尚未实现。

控制端已有 VP8／VP9 解码和逐帧显示接口，首帧和分辨率变化时发送 `10005`。
Windows 组件包含 `SoftwareVideoRenderer::ProcessVideoPacket`（`0x1803485b0`）、
VPx 软件解码器及 WebRTC 视频流，好友远控会话使用的媒体接收路径仍待确认。
`cmd 6 / action_type=2` 解包后交给命名通道；已追踪到其中一路进入
`remoting_p2p_socket_factory_longcnn.cc` 的接收回调（`0x180336e90`）。
`nt_transport.cc` 的 `0x180355c60` 使用 `mux` 创建多路复用通道。
已在 `nt_connection_to_host.cc`（`0x180353e90`）和
`nt_connection_to_client.cc`（`0x180353070`）中确认两端进入已验证会话后调用该路径。

## Linux QQ 邀请入口

Ubuntu VM 上的 Linux QQ 3.2.36-55723 已验证隔离 embed 的插件加载、回传和 2×2 绘制。
真实聊天页调用两个 `remoteControlStore` 方法时返回 `undefined`，现场未观察到确认窗口或插件
`HandleMessage`。在 DOM 内额外插入隐藏 embed 后也没有收到会话启动命令。这个结果把当前
排查点放在邀请进入原生会话之前。

同版本的 `major.node` 在文件偏移 `0x1511480` 附近包含 `embed`、
`application/x-ppapi-remoteSDK`、`remote-control-embed` 和 `initEmbed`，附近还有
`CommandSetSelfInfo`、`CommandStartRemotingClient` 与 `CommandStartRemotingHost`。
偏移 `0x167889b` 和 `0x1679638` 附近的两种邀请方法则分别包含好友查询、
取消处理和 `startRemotingClient`／`startRemotingInvite`。这些常量给出了 QQ 自己的
组件入口和邀请流程，两个阶段之间的实际调用条件仍需从真实会话定位。

可在用户复测时设置 `QQ_REMOTE_ASSIST_DEBUG_LOG`，对照独立的 `QQ_REMOTE_ASSIST_LOG`。
前者记录菜单请求前后的 `enableRemote`、`isRemoteConnecting`、embed 是否存在，
以及 QQ 写到 renderer 控制台的部分邀请阶段标记。后者记录插件是否创建及是否收到命令。
