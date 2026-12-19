# QQ 远程协助原生 Rust 原型

当前已完成第一层里程碑：不依赖 Wine，Linux QQ 的 PPAPI 进程可直接加载本 crate
编译出的 `libqq_remote_assist_native.so`，完成 `PPP_InitializeModule` /
`Instance_DidCreate` / `DidChangeView`，并能解码 QQ 渲染层发来的
`{cmd,id,param}` 字典消息。

## 文件

- `src/protocol.rs`：JS↔插件消息协议（cmd 0..11、出站 10002..10006）、NT protobuf
  字段解析（10003/10004/10007/10009）、base64 控制缓冲与值模型，带单元测试。
- `src/session.rs`：命令状态机（client/host/session/audio/screen/video/bitrate）。
- `src/nt_channel.rs`：按当前好友和 QQ 回填的会话编号绑定命名通道，处理连接通知早于回填的顺序，并提供控制缓冲收发接口。`request_channel` 可构造 QQ 的 `10003/code=6` 命名通道请求，`send` 可构造该通道的 `10003/code=2` 出站数据。媒体协商尚未调用这两个接口。
- `src/ppapi.rs`：Linux PPAPI 外壳（PPP_Instance / PPP_Messaging /
  PPP_InputEvent，PPB_View / PPB_Instance / PPB_Graphics2D / PPB_ImageData /
  PPB_Var / VarDictionary / VarArray / Messaging FFI）。每个 PPAPI 窗口独立保存会话。
- `src/ppapi/video.rs`：控制端接收解码后的 BGRA 帧，在 QQ 的远控窗口中保持比例显示。
  解码线程通过 `video_output(instance)` 取得当前会话的帧输出句柄。
  窗口只保留最新待显示帧，收到首帧或分辨率变化时向 QQ 发送 `10005`。
  停止会话或切换对端时释放画面并使旧句柄失效。
- `src/video_decode.rs`：使用 GStreamer 解码完整的 VP8 或 VP9 压缩帧，转换为 BGRA 后交给上述帧输出。
  输入由会话协商选定的媒体接收器提供，目前 QQ 的信令与媒体接收还没有接入。

## 构建与测试

构建原生 Rust crate 需要 Rust 工具链及 GStreamer 1.20 或更新版本的核心与 Base 开发库。
解码器运行时需要 GStreamer Good 的 VPx 插件。

```sh
# 从仓库根目录构建
make remote-assist-native
# 产物：native/remote-assist/target/release/libqq_remote_assist_native.so
```

在隔离 QQ 配置中验证原生加载（不启动 Wine）：

```sh
QQ_REMOTE_ASSIST_PLUGIN=$PWD/native/remote-assist/target/release/libqq_remote_assist_native.so \
QQ_REMOTE_ASSIST_LOG=/tmp/qqra-native.log \
QQ_REMOTE_ASSIST_TEST_EMBED=1 \
QQ_REMOTE_ASSIST_TEST_POST=1 \
linuxqq-wayland-fix --user-data-dir=/tmp/qqra-profile
```

预期日志包含：

```
[native-rust] PPP_InitializeModule ok ...
[native-rust] Instance_DidCreate ...
[native-rust] Instance_DidChangeView ...
[native-rust] HandleMessage ... cmd=3
[native-rust] Native graphics preview presented 2x2
```

## 尚未实现

- QQ 会话内的端到端信令与媒体协商。`action_type=2` 的外层封装只提供通道会话编号与载荷。
- 将 QQ 对端视频接收器接入已有的 VP8／VP9 解码和画面输出链路。
- 键鼠转发
- 被控端 Linux/Wayland 抓屏与键鼠注入
