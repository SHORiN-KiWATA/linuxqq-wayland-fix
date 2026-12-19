# linuxqq-wayland-fix
#
#   make
#   make install DESTDIR=... PREFIX=/usr
#
# LIBEXECDIR 下放两个注入库；启动脚本在安装时写入它的绝对路径。

NAME       := linuxqq-wayland-fix
VERSION    ?= $(or $(shell git describe --tags --always --dirty 2>/dev/null | sed 's/^v//'),0.0.0)

PREFIX     ?= /usr
BINDIR     ?= $(PREFIX)/bin
LIBEXECDIR ?= $(PREFIX)/lib/$(NAME)
DATADIR    ?= $(PREFIX)/share
DOCDIR     ?= $(DATADIR)/doc/$(NAME)

CC         ?= cc
CFLAGS     ?= -O2 -g
PKG_CONFIG ?= pkg-config
WAYLAND_SCANNER ?= wayland-scanner

# 屏幕共享修复：只用 libpulse / libpipewire 的头文件，运行时不依赖它们
SS_CFLAGS  := $(shell $(PKG_CONFIG) --cflags gio-unix-2.0 libpulse libpipewire-0.3)
SS_LIBS    := $(shell $(PKG_CONFIG) --libs gio-unix-2.0)
# 剪贴板修复
CB_CFLAGS  := $(shell $(PKG_CONFIG) --cflags x11 wayland-client)
CB_LIBS    := $(shell $(PKG_CONFIG) --libs x11 wayland-client)

SS_LIB     := libqq-wl-portal.so
CB_LIB     := libqq-clipbridge.so
SH_LIB     := libqq-screenshot.so
BF_LIB     := libqq-borderfix.so
INJ_LIB    := libqq-inject.so
REMOTE_ASSIST_LIB := libqq-remote-assist.so
REMOTE_ASSIST_HOST := wine-host.exe
WINEGCC ?= winegcc
CARGO ?= cargo
HAVE_WINEGCC := $(shell command -v $(WINEGCC) >/dev/null 2>&1 && echo 1)
PPAPI_INC := src/remote-assist
PTT_DECODE := qq-ptt-decode
SHOT_HELPER := qq-screenshot-helper
SHOT_HELPER_DESKTOP := $(SHOT_HELPER).desktop
CMD        := $(NAME)
CB_PROTOCOLS := ext-data-control-v1 wlr-data-control-unstable-v1
CB_GEN_H   := $(CB_PROTOCOLS:%=build/%-client-protocol.h)
CB_GEN_C   := $(CB_PROTOCOLS:%=build/%-protocol.c)

all: $(SS_LIB) $(CB_LIB) $(SH_LIB) $(BF_LIB) $(INJ_LIB) $(REMOTE_ASSIST_LIB) $(if $(HAVE_WINEGCC),$(REMOTE_ASSIST_HOST)) $(PTT_DECODE) $(SHOT_HELPER) $(SHOT_HELPER_DESKTOP) $(CMD)

build/qq-wl-portal.o: src/qq-wl-portal.c
	@mkdir -p build
	$(CC) $(CPPFLAGS) $(CFLAGS) -fPIC -Wall -Wextra -Wno-nonnull-compare \
	    -DQQWL_VERSION='"$(VERSION)"' $(SS_CFLAGS) -c -o $@ $<

build/dlsym_trampoline.o: src/dlsym_trampoline.S
	@mkdir -p build
	$(CC) $(CPPFLAGS) $(ASFLAGS) -fPIC -c -o $@ $<

$(SS_LIB): build/qq-wl-portal.o build/dlsym_trampoline.o
	$(CC) $(LDFLAGS) -shared -Wl,-z,defs -o $@ $^ $(SS_LIBS) -ldl

build/%-client-protocol.h: protocol/%.xml
	@mkdir -p build
	$(WAYLAND_SCANNER) client-header $< $@

build/%-protocol.c: protocol/%.xml
	@mkdir -p build
	$(WAYLAND_SCANNER) private-code $< $@

CB_SRCS    := $(addprefix src/clipbridge/,main.c bridge.c x11.c wayland.c formats.c)

# 只导出拦截 QQ 调用的函数，内部函数不会与 QQ 的符号相撞
$(CB_LIB): $(CB_SRCS) src/clipbridge/clipbridge.h $(CB_GEN_H) $(CB_GEN_C)
	$(CC) $(CPPFLAGS) $(CFLAGS) -fPIC -fvisibility=hidden -Wall -Wextra -Ibuild $(CB_CFLAGS) \
	    $(LDFLAGS) -shared -Wl,-z,defs -o $@ $(CB_SRCS) $(CB_GEN_C) $(CB_LIBS) -lpthread -ldl

# 截图修复：同样用 X11 与 wayland-client（ext-image-copy-capture，退回 wlr-screencopy）；
# KDE 下 fork/exec helper 调 KWin ScreenShot2。ext-foreign-toplevel-list 只是 capture-source 引用到的接口定义
SH_PROTOCOLS := ext-image-capture-source-v1 ext-image-copy-capture-v1 ext-foreign-toplevel-list-v1 \
                wlr-screencopy-unstable-v1 xdg-output-unstable-v1
SH_GEN_H   := $(SH_PROTOCOLS:%=build/%-client-protocol.h)
SH_GEN_C   := $(SH_PROTOCOLS:%=build/%-protocol.c)

$(SH_LIB): src/qq-screenshot.c $(SH_GEN_H) $(SH_GEN_C)
	$(CC) $(CPPFLAGS) $(CFLAGS) -fPIC -Wall -Wextra -Ibuild $(CB_CFLAGS) \
	    -DQQ_SCREENSHOT_HELPER='"$(LIBEXECDIR)/$(SHOT_HELPER)"' \
	    $(LDFLAGS) -shared -Wl,-z,defs -o $@ src/qq-screenshot.c $(SH_GEN_C) $(CB_LIBS) -ldl

# KDE 截图 helper：替 QQ 调 KWin ScreenShot2（kde 模式）或 portal 截图（portal 模式）；
# 配套 .desktop 声明受限接口（KWin 按 exe 路径鉴权）
$(SHOT_HELPER): src/qq-screenshot-helper.c
	$(CC) $(CPPFLAGS) $(CFLAGS) -Wall -Wextra $(SS_CFLAGS) -o $@ $< $(SS_LIBS) -lz

$(SHOT_HELPER_DESKTOP): $(SHOT_HELPER_DESKTOP).in
	sed -e 's|@LIBEXECDIR@|$(LIBEXECDIR)|g' $< > $@

# 共享边框隐藏：socket 层拦 Wayland 出站流量，把「屏幕共享」全屏边框的 buffer 摘掉
$(BF_LIB): src/qq-borderfix.c
	$(CC) $(CPPFLAGS) $(CFLAGS) -fPIC -Wall -Wextra \
	    $(LDFLAGS) -shared -Wl,-z,defs -o $@ src/qq-borderfix.c -lpthread -ldl

# JS 注入入口：QQ 主进程读 package.json 时换成指向 src/inject/main.cjs 的副本
$(INJ_LIB): src/qq-inject.c
	$(CC) $(CPPFLAGS) $(CFLAGS) -fPIC -Wall -Wextra \
	    $(LDFLAGS) -shared -Wl,-z,defs -o $@ src/qq-inject.c -ldl

# 语音消息解码：调 QQ 自带的 SILK 解码器。SONAME 设成 libbugly.so、导出 InitBuglyManager，
# 顶替 QQ 那个单独加载不了的崩溃上报库（见源码文件头）
$(PTT_DECODE): src/qq-ptt-decode.c
	$(CC) $(CPPFLAGS) $(CFLAGS) -Wall -Wextra $(LDFLAGS) -rdynamic -Wl,-soname,libbugly.so \
	    -o $@ src/qq-ptt-decode.c -ldl

$(CMD): $(CMD).in
	sed -e 's|@LIBEXECDIR@|$(LIBEXECDIR)|g' -e 's|@VERSION@|$(VERSION)|g' $< > $@
	chmod +x $@

# 远程协助：Linux 侧 PPAPI 垫片 + Wine 里跑的腾讯 Windows 远控插件宿主
$(REMOTE_ASSIST_LIB): src/remote-assist/linux_plugin.c src/remote-assist/proto.h $(wildcard $(PPAPI_INC)/ppapi/c/*.h)
	$(CC) $(CPPFLAGS) $(CFLAGS) -fPIC -shared -Wall -Wextra -I$(PPAPI_INC) \
	    $(LDFLAGS) -o $@ src/remote-assist/linux_plugin.c -ldl -lpthread

$(REMOTE_ASSIST_HOST): src/remote-assist/wine_host.c src/remote-assist/proto.h $(wildcard $(PPAPI_INC)/ppapi/c/*.h)
	$(WINEGCC) -m64 -I$(PPAPI_INC) -o $@ src/remote-assist/wine_host.c -lws2_32

install: all
	install -Dm755 $(SS_LIB)         $(DESTDIR)$(LIBEXECDIR)/$(SS_LIB)
	install -Dm755 $(CB_LIB)         $(DESTDIR)$(LIBEXECDIR)/$(CB_LIB)
	install -Dm755 $(SH_LIB)         $(DESTDIR)$(LIBEXECDIR)/$(SH_LIB)
	install -Dm755 $(BF_LIB)         $(DESTDIR)$(LIBEXECDIR)/$(BF_LIB)
	install -Dm755 $(INJ_LIB)        $(DESTDIR)$(LIBEXECDIR)/$(INJ_LIB)
	install -Dm755 $(REMOTE_ASSIST_LIB) $(DESTDIR)$(LIBEXECDIR)/$(REMOTE_ASSIST_LIB)
	if [ -f $(REMOTE_ASSIST_HOST) ] && [ -f $(REMOTE_ASSIST_HOST).so ]; then \
	    install -Dm755 $(REMOTE_ASSIST_HOST) $(DESTDIR)$(LIBEXECDIR)/$(REMOTE_ASSIST_HOST); \
	    install -Dm755 $(REMOTE_ASSIST_HOST).so $(DESTDIR)$(LIBEXECDIR)/$(REMOTE_ASSIST_HOST).so; \
	fi
	install -Dm755 $(PTT_DECODE)     $(DESTDIR)$(LIBEXECDIR)/$(PTT_DECODE)
	for f in src/inject/*; do install -Dm644 "$$f" "$(DESTDIR)$(LIBEXECDIR)/inject/$${f##*/}"; done
	install -Dm755 $(SHOT_HELPER)     $(DESTDIR)$(LIBEXECDIR)/$(SHOT_HELPER)
	install -Dm755 src/xdg-open      $(DESTDIR)$(LIBEXECDIR)/bin/xdg-open
	install -Dm644 $(SHOT_HELPER_DESKTOP) $(DESTDIR)$(DATADIR)/applications/$(SHOT_HELPER_DESKTOP)
	install -Dm755 $(CMD)            $(DESTDIR)$(BINDIR)/$(CMD)
	install -Dm644 $(CMD).desktop    $(DESTDIR)$(DATADIR)/applications/$(CMD).desktop
	install -Dm644 README.md         $(DESTDIR)$(DOCDIR)/README.md
	for f in docs/*.md; do install -Dm644 "$$f" "$(DESTDIR)$(DOCDIR)/$$f"; done
	install -Dm644 LICENSE           $(DESTDIR)$(DATADIR)/licenses/$(NAME)/LICENSE
	install -Dm644 $(PPAPI_INC)/ppapi/LICENSE $(DESTDIR)$(DATADIR)/licenses/$(NAME)/LICENSE.chromium-ppapi

clean:
	rm -rf build src/*.o $(SS_LIB) $(CB_LIB) $(SH_LIB) $(BF_LIB) $(INJ_LIB) $(REMOTE_ASSIST_LIB) $(REMOTE_ASSIST_HOST) $(REMOTE_ASSIST_HOST).so $(PTT_DECODE) $(SHOT_HELPER) $(SHOT_HELPER_DESKTOP) $(CMD)

print-version:
	@echo $(VERSION)

build/dmabuf-format-test: tools/dmabuf-format-test.c src/qq-wl-portal.c
	@mkdir -p build
	$(CC) $(CPPFLAGS) $(CFLAGS) -Wall -Wextra -Wno-nonnull-compare $(SS_CFLAGS) \
	    -o $@ $< $(SS_LIBS) -ldl

check-dmabuf: build/dmabuf-format-test
	./build/dmabuf-format-test

remote-assist-native:
	$(CARGO) build --locked --release --manifest-path native/remote-assist/Cargo.toml

.PHONY: all install clean print-version check-dmabuf remote-assist-native
