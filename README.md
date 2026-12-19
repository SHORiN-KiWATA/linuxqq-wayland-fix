
# linuxqq-wayland-fix

修复 Linux QQ 以 **Wayland** 运行时的屏幕分享、剪贴板、截图、麦克风声音延迟等等异常。

>一分钟视频介绍：[B 站](https://www.bilibili.com/video/BV1MKa66VEPS)

目前以 Wayland 模式运行 QQ 会有以下几个异常：

- 剪贴板
  
  Wayland QQ 依旧使用 X11 的剪贴板，导致 QQ 里复制的内容粘贴不到外面，外面复制的内容也粘贴不到 QQ 里。

  >修复前

  ![](./pics/剪贴板-before.gif)
  
  通常的解决办法是做一个剪贴板双向同步脚本。本项目没有使用类似[Linuxqq Clipsync](https://github.com/SHORiN-KiWATA/linuxqq-clipsync)的同步方式，而是在 QQ 进程里接管 QQ 的剪贴板调用，让它直接读写 Wayland 剪贴板（data-control 协议），不再经过 X11 剪贴板：表情等 QQ 自己的格式也能在多个 QQ 账号之间复制粘贴，不会和 X11 程序或其它 QQ 进程互相争抢，而且仅在 QQ 开启时生效。

  >修复后

  ![](./pics/剪贴板-after.gif)

- 屏幕分享

  在 Wayland QQ 尝试进行屏幕分享会提示 Wayland 下无法使用此功能，或者出现循环打开启动器的情况，总之是无法使用。

  >修复前

  ![](./pics/屏幕分享异常演示-before.gif)

  我利用 Opus 5.5 部署 [littlekan233/qq-wayland-screenshare](https://github.com/littlekan233/qq-wayland-screenshare) 项目时意外发现 QQ 居然有一套近乎完整的 Wayland 屏幕分享，只是缺少了选择器的部分。于是让 Opus 5.5 补全了这部分，屏幕分享就可用了。走的是 PipeWire 加 Portal 的“正规”路径，性能开销极低。

  >修复后

  https://github.com/user-attachments/assets/47fc8378-0bf7-4ef8-ac37-bfc1389dcf22

- 截图

  Wayland QQ 点击截图键会迅速闪退。

  >修复前

  ![](./pics/截图闪退-before.gif)

  这个仓库拦截了 QQ 截图操作，并将其改为用合成器的截屏协议（`ext-image-copy-capture`，没有时用 `wlr-screencopy`）截取显示输出。

  https://github.com/user-attachments/assets/36b6b031-19d0-4af2-9def-4e1a63a7ce11
  
- 语音消息

  Linux QQ 收到的语音消息只显示「暂不支持该功能，请用手机 QQ 查看」（QQ 的语音播放模块在 Linux 包里是 macOS 版本，加载不了），也没有发语音的入口。

  修复后语音气泡恢复成 QQ 原生的样子，可以播放、暂停、拖动进度，并且支持转文字；聊天输入栏工具区多了麦克风按钮，可以直接录制并发送语音消息，可以用 `QQ_PTT_SEND_DISABLE=1` 单独关闭。

  https://github.com/user-attachments/assets/5b993fe9-9b7f-4acb-bbd8-fef20a83207a

- 语音延迟

  语音通话时对方要 3 秒多才能听到你说话：QQ 的语音引擎打开麦克风时不指定缓冲大小，PipeWire / PulseAudio 默认按 2 秒一块交付录音，再加上编码和网络延迟，就是 3 秒多。

  修复后只把语音通话的录音缓冲改为 30 ms，对方听到的延迟降到 0.2～0.5 秒，不影响 QQ 的其它音频。可以用 `QQ_VOICE_LATENCY_MSEC` 调整毫秒数，设为 0 恢复原样。

- 闪传

  Linux QQ 没有闪传消息的组件，别人发来的闪传只是一段 `qfile.qq.com/q/...` 链接，也没有发闪传的入口。

  修复后闪传应该能正常使用：链接变成文件卡片，点开能看文件列表和大图，支持右键复制、另存为等操作，一键下载到「下载」目录；输入栏「文件」按钮的下拉菜单里多了「发送闪传」，对方收到的是正常的闪传消息。可以用 `QQ_FLASHCARD_DISABLE=1` 关闭。见 [docs/闪传卡片渲染.md](docs/闪传卡片渲染.md)。

  发送闪传功能也可以正常使用<img width="207" height="168" alt="图片" src="https://github.com/user-attachments/assets/c25ca6d1-6b5a-445b-9a5f-a819fb41d4fb" />

  https://github.com/user-attachments/assets/8bdaf99c-2406-41c7-bd1a-284154445cc1

- 图片文件预览

  修复前，图片文件在下载前只会显示成卡片

  <img width="469" height="192" alt="图片" src="https://github.com/user-attachments/assets/69391cd0-5a8b-4d63-a985-b18f4233b77a" />

  修复后有正确的预览

  <img width="362" height="347" alt="图片" src="https://github.com/user-attachments/assets/3f3a55d5-1162-44d3-a1aa-1d46d7a45dfc" />

  和普通图片一样，双击预览用 QQ 的图片查看器打开，不用先下载；要下载原文件点卡片右下角的下载按钮（单击卡片不再直接下载）。

  可以用 `QQ_FILE_THUMB_DISABLE=1` 关闭。

- 群投票和 PK 卡片预览

  在群聊里显示普通投票和 PK 的标题和选项。投票和查看结果请使用手机 QQ。可以用 `QQ_VOTEPK_DISABLE=1` 关闭。

- 链接预览卡片

  Linux QQ 自带的链接预览靠腾讯服务器解析，大多数链接（bilibili、GitHub、YouTube……）都没有预览。

  修复后像 Discord 一样，在带链接的消息下面显示预览卡片：站点名、标题、简介和封面图，视频封面带播放键，图片链接直接显示图片，点卡片用浏览器打开。
  为了不让发链接的人拿到你的 IP，默认只有内置名单里的大站由本机抓取，其他网站交给腾讯的解析服务；
  `QQ_LINKCARD_FETCH=all` 让所有网站都由本机抓取，`QQ_LINKCARD_FETCH=tencent` 只用腾讯的，`QQ_LINKCARD_DISABLE=1` 关闭。见 [docs/链接预览卡片.md](docs/链接预览卡片.md)。

- 群成员移出并拉黑

  在你是群主或管理员的群里，右键群成员（聊天区头像/昵称或右侧群成员列表）时，菜单的「移出本群」下方会多出一项「移出本群并拉黑」，点击直接将对方移出并永久拒绝再次加群。可以用 `QQ_KICKBLOCK_DISABLE=1` 关闭。

- 内置浏览器窗口尺寸

  在 Wayland 平铺合成器（如 niri）上，从聊天打开腾讯频道详情或链接时，QQ 内置浏览器窗口的页面会只画在左上角约 1200×860 的区域，右边和下边是一片黑，手动改一次窗口大小才恢复。修复后在窗口被贴进布局格子、内容区尺寸追上后会自动补发一次 resize，让页面正常铺满窗口。可以用 `QQ_WINRESIZE_DISABLE=1` 关闭。

- 屏幕共享工具栏位置

  共享屏幕时的工具栏（标题「屏幕共享」的小窗口）在 niri 等合成器上开出来的位置偏右几百像素：QQ 先按收起态的小尺寸把它显示出来，再改成完整尺寸，而合成器只按开窗那一刻的尺寸定一次位置。修复后工具栏第一次显示就是完整尺寸，默认居中、按窗口规则定位都不再偏。可以用 `QQ_SHAREBAR_DISABLE=1` 关闭。

>除此之外还有更多异常。详细的逆向分析和原理见由 Deepseek V4.1 Flash 和 Opus 5.5 排查生成的：[docs/原理详解.md](docs/原理详解.md)。

## 注意事项和兼容性

XWayland 和各个桌面的 xdg-desktop-portal 需要正常工作，以下是兼容性调查表格。

测试环境：Arch Linux + 7940h + 780M，纯净安装 Niri、Hyprland、KDE Plasma、GNOME 最新版本

| 修复内容 | Niri | Hyprland | KDE Plasma | GNOME |
| -------- | ---- | -------- | ---------- | ----- |
| 屏幕共享 | ✅    | ✅        | ✅          | ✅     |
| 剪贴板   | ✅    | ✅        | ✅          | ✅     |
| 截图     | ✅    | ✅        | ✅          | ✅     |

## 安装

QQ 本体需另外安装（[官方下载](https://im.qq.com/linuxqq/)）。

这个项目目前仅支持原生的 `linuxqq` 和 Appimage 版的 `linuxqq-appimage`，Flatpak之类的沙盒版不做支持。沙盒总是让问题变得复杂，增加维护负担，如果有相关需要可以找找 fork 或者自行开发。

- Arch Linux

  ```bash
  paru -S linuxqq-wayland-fix-git
  ```

- Debian 12+ / Ubuntu 24.04+ / Fedora 43+ / Arch

  从 [Releases](https://github.com/SHORiN-KiWATA/linuxqq-wayland-fix/releases) 下载对应的包：

  ```bash
  sudo apt install ./linuxqq-wayland-fix_*debian12_amd64.deb     # Debian 12+
  sudo apt install ./linuxqq-wayland-fix_*ubuntu24.04_amd64.deb  # Ubuntu 24.04+
  sudo dnf install ./linuxqq-wayland-fix-*.fc43.x86_64.rpm         # Fedora 43+
  sudo pacman -U ./linuxqq-wayland-fix-*.pkg.tar.zst              # Arch（需先装好 linuxqq）
  ```

- 源码

    依赖：C 编译器、make、pkg-config、wayland-scanner，以及 glib2（gio）、libX11、libwayland-client 的开发文件；libpulse、libpipewire-0.3 的开发文件（只用头文件，运行时不依赖）。
  
    ```bash
    make
    sudo make install PREFIX=/usr
    ```
  
- NixOS（Flake）
  
  本仓库自带 `flake.nix`，提供 `packages.default`、`overlays.default`、`nixosModules.default` 和 `homeModules.default`。NixOS 用户推荐直接用模块：
  
  ```nix
  {
    inputs.linuxqq-wayland-fix.url = "github:SHORiN-KiWATA/linuxqq-wayland-fix";
  
    outputs = { self, nixpkgs, linuxqq-wayland-fix, ... }: {
      nixosConfigurations.host = nixpkgs.lib.nixosSystem {
        modules = [
          linuxqq-wayland-fix.nixosModules.default
          {
            nixpkgs.config.allowUnfree = true; # pkgs.qq 是 unfree
            programs.linuxqq-wayland-fix.enable = true;
          }
        ];
      };
    };
  }
  ```
  
  `enable = true` 会装好修复包和 `pkgs.qq`，并把 QQ 的路径告诉启动器；之后从应用菜单打开「**QQ（Wayland修复版）**」即可，自检用 `linuxqq-wayland-fix --doctor`。只想装修复包：`programs.linuxqq-wayland-fix.qq = null`。

  Home Manager 用户用 `homeModules.default`，选项和上面完全一样，只是包装进用户 profile：

  ```nix
  {
    inputs.linuxqq-wayland-fix.url = "github:SHORiN-KiWATA/linuxqq-wayland-fix";
    inputs.home-manager.url = "github:nix-community/home-manager";
    inputs.home-manager.inputs.nixpkgs.follows = "nixpkgs";

    outputs = { self, nixpkgs, home-manager, linuxqq-wayland-fix, ... }: {
      homeConfigurations.user = home-manager.lib.homeManagerConfiguration {
        pkgs = nixpkgs.legacyPackages.x86_64-linux;
        modules = [
          linuxqq-wayland-fix.homeModules.default
          {
            nixpkgs.config.allowUnfree = true; # pkgs.qq 是 unfree
            programs.linuxqq-wayland-fix.enable = true;
          }
        ];
      };
    };
  }
  ```

  Home Manager 装不了系统级的 `xdg-desktop-portal`；如果它是通过 NixOS 模块接入的，系统里没开 `xdg.portal.enable` 时模块会给出提醒。
  
  不用模块的话：
  
  ```bash
  nix build github:yigexuanmu/linuxqq-wayland-fix-nix
  nix develop   # 进开发环境后直接 make
  ```
  
  打包细节都在 `nix/package.nix`：NixOS 缺少的库搜索路径、EGL 平台、Vulkan ICD 路径等都在构建期补齐，不改动上游的任何文件。
  
## 使用方法

安装后完全退出QQ（包括托盘），然后从应用菜单打开「**QQ（Wayland修复版）**」，一切应当开箱即用，如果有问题先自行排查，或者用 AI 进行排查，然后提交仓库 Issues。

下面这条命令可以用于检查运行环境：

```
linuxqq-wayland-fix --doctor
```

想让应用菜单里原来的「QQ」直接启动修复版，可以覆盖原生 QQ 快捷方式（「QQ（Wayland修复版）」会同时隐藏）：

```
linuxqq-wayland-fix install     # 覆盖原生 QQ 快捷方式
linuxqq-wayland-fix uninstall   # 恢复原样
```

只在 `~/.local/share/applications/` 里放同名快捷方式，不改动系统文件。卸载本工具前请先运行 `uninstall`，否则菜单里的 QQ 会消失；QQ 更新后如果原快捷方式变了（名称、图标等），再运行一次 `install` 即可。

用 Gear Lever、AppImageLauncher 管理的 QQ AppImage，快捷方式本来就在 `~/.local/share/applications/` 里，`install` 会就地改写它（原文件备份，`uninstall` 还原），改成通过修复版启动那个 AppImage，Gear Lever 里照样能看到和更新 QQ；用它们更新 QQ 后快捷方式会被重写，再运行一次 `install`。没装 `linuxqq` 时，「QQ（Wayland修复版）」也会从这些快捷方式里找到 AppImage；手动放的 AppImage 用 `QQ_WAYLAND_FIX_QQ=/path/to/QQ.AppImage` 指定。

### QQ 原生远程协助（实验性）

私聊输入工具栏的「远程协助」提供「请求控制对方电脑」和「邀请对方远程协助」。两项操作交给 QQ 自己的远程协助流程，使用 QQ 的邀请和确认界面。

在 Linux QQ 3.2.36-55723 的 Ubuntu VM 中已验证入口显示和原生插件加载。实际邀请后的插件启动、对端画面和键鼠仍待打通。详见 [原生 Rust 原型](native/remote-assist/README.md)。

Linux QQ 只注册了音视频 `libAVSDKPlugin.so`，没有注册好友远控需要的 `application/x-ppapi-remoteSDK` 组件。本项目通过一个 Linux PPAPI 垫片（`libqq-remote-assist.so`）把这些接口转给跑在 Wine 里的腾讯原版 Windows 组件 `qremoting_sdk.dll`，因此会话、信令和中继仍然走 QQ 自己的协议。

使用前需要：

1. 系统装有 64 位 `wine`（运行时）和 `7z`（只用于取组件）；
2. 运行 `python3 tools/fetch-remote-sdk.py`，从腾讯官方 Windows QQ 安装包里提取 `qremoting_sdk.dll` 到 `~/.local/share/linuxqq-wayland-fix/remote/`。

启动器在 `libqq-remote-assist.so`、`wine-host.exe`、`wine` 和上面的 DLL 都存在时会自动启用组件注册；缺任一文件时入口仍显示但置灰。可用环境变量：

- `QQ_REMOTE_ASSIST_DISABLE=1`：关闭入口；
- `QQ_REMOTE_ASSIST_DLL_PATH=/path/to/qremoting_sdk.dll`：指定腾讯组件位置；
- `QQ_REMOTE_ASSIST_PLUGIN=/path/to/libqq-remote-assist.so`：手动指定 Linux 垫片；
- `QQ_REMOTE_ASSIST_WINE=/path/to/wine`：指定 Wine 命令；
- `QQ_REMOTE_ASSIST_LOG=/path/to/log`：输出垫片与 Wine 宿主日志。
- `QQ_REMOTE_ASSIST_DEBUG_LOG=/path/to/trace`：记录 QQ 远控菜单调用和部分邀请流程阶段。日志仅包含阶段、窗口编号和功能状态。

当前限制：垫片走插件自带的 Graphics2D 软渲染回退（未桥接 Graphics3D），音频接口暂为占位，键盘鼠标需要被控端通过 Wine 侧调用 Windows 输入接口；只适配 x86_64 QQ。组件由启动器自动注册后，QQ 原有的音视频插件注册保持不变。

## 已知问题或解决办法

- 使用 Easy Effects 时，需在它的输入和输入排除名单里都加上 `TRAE`，否则 QQ 一开共享就会崩；
- 流畅度取决于 QQ 自己的编码，大概只有 20 帧左右；
- 观看别人共享时出现花屏或者显示不全的情况可以尝试调整`QQ_WAYLAND_FIX_ANGLE`环境变量的值，具体可用的值通过`linuxqq-wayland-fix -h`命令查看。详见 [原理详解](docs/原理详解.md#附观看共享花屏)。
- QQ 自带的视频播放器解不了 HEVC（H.265）视频，只有黑屏（X11 下也一样）。修复版会按编码判断：QQ 能播的（H.264、VP9、AV1）照常用 QQ 播，播不了的（HEVC、10bit H.264、mkv 等）直接交给系统默认的视频播放器；系统没有默认视频播放器时不转。不想转可设 `QQ_WAYLAND_FIX_VIDEO_PLAYER=qq`。

详细说明见 [常见问题与排错](docs/常见问题与排错.md)。

## 赞助

如果这个项目帮到了你，欢迎请我喝杯咖啡 ☕ 你的支持会让它持续更新下去。

<img src="https://raw.githubusercontent.com/SHORiN-KiWATA/.github/main/images/wechat.jpg" width="200" alt="微信赞赏码"> <img src="https://raw.githubusercontent.com/SHORiN-KiWATA/.github/main/images/alipay.png" width="134" alt="支付宝收款码">

手机上看可以打开 [赞助页](https://github.com/SHORiN-KiWATA/.github/blob/main/SPONSOR.md)，支付宝能直接点链接付款。

## 致谢

[littlekan233/qq-wayland-screenshare](https://github.com/littlekan233/qq-wayland-screenshare) [xuwd1/wemeet-wayland-screenshare](https://github.com/xuwd1/wemeet-wayland-screenshare)：「截屏中转」思路的先行者。本项目采用了不同的方法，不包含它们的代码。

[Linux Do](https://linux.do/) 中文 Linux 社区。

## 许可证

MIT。`protocol/` 下的协议描述文件保留其原有版权声明。

