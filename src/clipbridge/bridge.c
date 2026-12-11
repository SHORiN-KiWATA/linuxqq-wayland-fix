/*
 * 后台线程：QQ 复制时把内容放到 Wayland 剪贴板，QQ 粘贴时从 Wayland 剪贴板取。
 * 另外开一个本地 socket，让本项目注入 QQ 主进程的 JS（inject/）也能把内容放到剪贴板，见「外部写入」。
 *
 * 只有这个线程使用自己的 X 连接和 Wayland 连接。读写管道交给短命的辅助线程：
 * QQ 粘贴时在主线程上一直等应答，这里被哪个慢程序拖住，QQ 的界面就跟着卡住。
 */
#define _GNU_SOURCE
#include <X11/Xatom.h>
#include <errno.h>
#include <fcntl.h>
#include <poll.h>
#include <pthread.h>
#include <signal.h>
#include <stdlib.h>
#include <stdio.h>
#include <string.h>
#include <dirent.h>
#include <sys/socket.h>
#include <sys/stat.h>
#include <sys/un.h>
#include <time.h>
#include <unistd.h>
#include <wayland-client.h>

#include "clipbridge.h"

#define READ_TIMEOUT_MS 3000     /* QQ 粘贴时，从 Wayland 读数据最多等这么久，到时回「没有」 */
#define DRAIN_TIMEOUT_MS 3000    /* 提前放弃后把残余数据读到 EOF 最多等这么久，见 reader() */
#define WRITE_TIMEOUT_MS 30000   /* 别的程序粘贴 QQ 的内容却迟迟不读，到时放弃 */

/*
 * Wayland 剪贴板上现在的内容（也可能是我们自己放的）。QQ 复制的内容是否还在剪贴板上，
 * 只看我们的数据源有没有被合成器取消；不靠格式辨认，因为 wl-clip-persist 这类工具
 * 会把我们的内容连同全部格式原样重新放一遍。
 */
static struct cb_offer *current;
static Window source_owner;        /* 我们的数据源对应的 QQ 复制窗口 */
static uint32_t source_generation;

/* ---------------- 辅助线程 ---------------- */

static int ms_left(const struct timespec *end)
{
    struct timespec now;
    clock_gettime(CLOCK_MONOTONIC, &now);
    return (int)((end->tv_sec - now.tv_sec) * 1000 + (end->tv_nsec - now.tv_nsec) / 1000000);
}

static struct timespec deadline(int ms)
{
    struct timespec t;
    clock_gettime(CLOCK_MONOTONIC, &t);
    t.tv_sec += ms / 1000;
    t.tv_nsec += (ms % 1000) * 1000000L;
    if (t.tv_nsec >= 1000000000L) {
        t.tv_sec += 1;
        t.tv_nsec -= 1000000000L;
    }
    return t;
}

static int spawn(void *(*fn)(void *), void *arg)
{
    pthread_t t;
    if (pthread_create(&t, NULL, fn, arg) != 0)
        return -1;
    pthread_detach(t);
    return 0;
}

/* 一次「QQ 粘贴 → 从 Wayland 读」：读完（或超时）后交回后台线程写给 QQ */
struct read_job {
    struct cb_request req;
    char *target, *mime;
    int fd, to_gnome, complete;
    unsigned char *data;
    long len;
    struct read_job *next;
};

static pthread_mutex_t done_mu = PTHREAD_MUTEX_INITIALIZER;
static struct read_job *done;

static void *reader(void *arg)
{
    struct read_job *j = arg;
    int fd = j->fd;
    size_t cap = 65536, len = 0;
    unsigned char *buf = malloc(cap);
    struct timespec end = deadline(READ_TIMEOUT_MS);
    int complete = 0;
    for (;;) {
        if (!buf)
            break;   /* 分配失败：按没读到数据收尾（complete 保持 0），不拿 NULL 当缓冲往里读 */
        int left = ms_left(&end);
        struct pollfd p = { fd, POLLIN, 0 };
        int pr = left > 0 ? poll(&p, 1, left) : 0;
        if (pr < 0 && errno == EINTR)
            continue;
        if (pr <= 0)
            break;
        if (len + 65536 > cap) {
            unsigned char *nb = realloc(buf, cap * 2);
            if (!nb)
                break;
            buf = nb;
            cap *= 2;
        }
        ssize_t r = read(fd, buf + len, cap - len);
        if (r < 0 && errno == EINTR)
            continue;
        if (r <= 0) {
            complete = r == 0;
            break;
        }
        len += r;
    }
    j->data = buf;
    j->len = (long)len;
    j->complete = complete;
    pthread_mutex_lock(&done_mu);
    j->next = done;
    done = j;
    pthread_mutex_unlock(&done_mu);
    cb_wake();

    /* 提前放弃时读到 EOF 再关：否则数据源下一次 write() 会吃到 EPIPE（见 main.c 的 SIGPIPE 说明）。
     * 这个收尾必须有上限：写端迟迟不写完（甚至挂住）时，这里原来会一直阻塞读、线程和 fd
     * 永远收不回来，读端攒着不关、写端又被堵住，越攒越多。给残余数据一个总的 deadline：
     * 到时就关 fd 放弃——SIGPIPE 已全局忽略，写端只会收到 EPIPE，由它自己清理。 */
    if (!complete) {
        int flags = fcntl(fd, F_GETFL, 0);
        struct timespec drain_end = deadline(DRAIN_TIMEOUT_MS);
        char tmp[65536];
        /* 设不上 O_NONBLOCK 就不收尾读了，下面直接 close(fd)：总比卡死一个线程强。 */
        while (flags >= 0 && fcntl(fd, F_SETFL, flags | O_NONBLOCK) == 0) {
            if (ms_left(&drain_end) <= 0)
                break;
            ssize_t r = read(fd, tmp, sizeof(tmp));
            if (r > 0)
                continue;
            if (r < 0 && errno == EINTR)
                continue;
            if (r < 0 && errno == EAGAIN) {
                int left = ms_left(&drain_end);
                if (left <= 0)
                    break;
                struct pollfd p = { fd, POLLIN, 0 };
                if (poll(&p, 1, left) <= 0)
                    break;
                continue;
            }
            break;   /* EOF 或读出错：写端已关或管道已坏，直接收尾 */
        }
    }
    close(fd);
    return NULL;
}

/* 一次「别的程序粘贴 QQ 的内容」：把数据写进对方给的管道 */
struct write_job {
    int fd;
    unsigned char *data;
    long len;
};

static void *writer(void *arg)
{
    struct write_job *j = arg;
    fcntl(j->fd, F_SETFL, fcntl(j->fd, F_GETFL) | O_NONBLOCK);
    struct timespec end = deadline(WRITE_TIMEOUT_MS);
    long off = 0;
    while (off < j->len) {
        ssize_t w = write(j->fd, j->data + off, j->len - off);
        if (w > 0) {
            off += w;
            continue;
        }
        if (w < 0 && errno == EINTR)
            continue;
        if (w < 0 && errno != EAGAIN)
            break;
        int left = ms_left(&end);
        struct pollfd p = { j->fd, POLLOUT, 0 };
        if (left <= 0 || poll(&p, 1, left) <= 0 || (p.revents & (POLLERR | POLLHUP)))
            break;
    }
    close(j->fd);
    free(j->data);
    free(j);
    return NULL;
}

/* ---------------- QQ 复制 → Wayland ---------------- */

/*
 * QQ 的剪贴板线程只在 QQ 自己复制、粘贴的那一刻处理 X 事件，之后别人再来要数据，它要等到
 * QQ 下一次用剪贴板才回应（实测）。所以 QQ 一复制就把所有格式取齐缓存起来，之后不论
 * 别的程序还是 QQ 自己粘贴，都从这里给。
 */
#define CACHE_LIMIT (64L << 20)   /* 缓存总量上限，超出的格式粘贴时再向 QQ 要 */

static struct {
    char *target;
    unsigned char *data;
    long len;
} cache[MAX_MIMES];
static int n_cache;
static Atom cached_targets[MAX_MIMES];
static long n_cached_targets;

static void cache_clear(void)
{
    for (int i = 0; i < n_cache; ++i) {
        free(cache[i].target);
        free(cache[i].data);
    }
    n_cache = 0;
    n_cached_targets = 0;
}

static int cache_find(const char *target)
{
    for (int i = 0; i < n_cache; ++i)
        if (!strcmp(cache[i].target, target))
            return i;
    return -1;
}

/* 一种格式的数据：先查缓存，没有再向 QQ 要。返回 malloc 的副本；分配失败返回 -1（按没有数据处理）。 */
static long qq_data(const char *target, unsigned char **out)
{
    *out = NULL;
    int c = cache_find(target);
    if (c < 0 && (cb_write_only || source_owner == None))
        return -1;
    if (c < 0)
        return cb_x11_fetch(source_owner, cb_x11_atom(target), out);
    if (!cache[c].data)
        return -1;
    *out = malloc(cache[c].len + 1);
    if (!*out)
        return -1;   /* 分配失败按没有数据处理，别 memcpy 到 NULL 上 */
    memcpy(*out, cache[c].data, cache[c].len + 1);
    return cache[c].len;
}

/*
 * 取齐 QQ 这次复制的各种格式；QQ 一次没回应就不再等后面的。
 * QQ 回应了却给不出数据的格式（大图放不进一个 X 属性）记进 *missing，不挂到 Wayland 上。
 */
static void cache_fill(Window owner, const struct cb_mimes *targets, struct cb_mimes *missing)
{
    long total = 0;
    for (int i = 0; i < targets->n && n_cache < MAX_MIMES; ++i) {
        const char *t = targets->v[i];
        if (!cb_is_content_name(t))
            continue;
        unsigned char *data;
        long n = cb_x11_fetch(owner, cb_x11_atom(t), &data);
        if (n == CB_NO_ANSWER) {
            LOG("QQ did not provide %s, not caching the rest", t);
            break;
        }
        if (n < 0) {
            LOG("QQ has no data for %s (too large for one X property?), not offering it", t);
            cb_mimes_add(missing, t);
            continue;
        }
        if (total + n > CACHE_LIMIT || !data) {
            free(data);
            continue;
        }
        char *name = strdup(t);
        if (!name) {
            /* 名字没存住就别把这份数据挂进缓存：cache_find 会拿 NULL 做 strcmp。跳过这一个格式，其余照常。 */
            free(data);
            continue;
        }
        total += n;
        cache[n_cache].target = name;
        cache[n_cache].data = data;
        cache[n_cache].len = n;
        ++n_cache;
    }
}

/* QQ 复制的文件是否都在（复制图片时给的是缓存路径，原图没下载时并不存在） */
static int files_exist(void)
{
    unsigned char *raw;
    long n = qq_data("x-special/gnome-copied-files", &raw);
    if (n < 0)
        n = qq_data("text/uri-list", &raw);
    if (n < 0)
        return 0;
    int ok = 1, any = 0;
    char *save = NULL;
    for (char *line = strtok_r((char *)raw, "\r\n", &save); line; line = strtok_r(NULL, "\r\n", &save)) {
        if (!strcmp(line, "copy") || !strcmp(line, "cut") || !*line)
            continue;
        char path[4096];
        const char *p = !strncmp(line, "file://", 7) ? line + 7 : line;
        size_t o = 0;
        for (; *p && o + 1 < sizeof(path); ++p) {
            if (*p == '%' && p[1] && p[2]) {
                char h[3] = { p[1], p[2], 0 };
                path[o++] = (char)strtol(h, NULL, 16);
                p += 2;
            } else {
                path[o++] = *p;
            }
        }
        path[o] = 0;
        any = 1;
        if (access(path, R_OK) != 0) {
            LOG("copied file missing: %s", path);
            ok = 0;
        }
    }
    free(raw);
    return ok && any;
}

static void on_qq_copy(uint32_t generation)
{
    Window owner = cb_qq_owner();
    if (owner == None)
        return;
    struct timespec t0;
    clock_gettime(CLOCK_MONOTONIC, &t0);
    unsigned char *raw;
    long n = cb_x11_fetch(owner, cb_A_TARGETS, &raw);
    if (n <= 0) {
        LOG("QQ copied but did not answer TARGETS");
        free(raw);
        return;
    }
    cache_clear();
    source_owner = owner;
    source_generation = generation;
    struct cb_mimes targets = { 0 }, offer = { 0 }, missing = { 0 };
    for (long i = 0; i < n / (long)sizeof(Atom); ++i) {
        Atom a = ((Atom *)raw)[i];
        char *name = cb_x11_name(a);
        if (name)
            cb_mimes_add(&targets, name);
        free(name);
        if (n_cached_targets < MAX_MIMES)
            cached_targets[n_cached_targets++] = a;
    }
    free(raw);
    cache_fill(owner, &targets, &missing);
    if (missing.n) {
        struct cb_mimes kept = { 0 };
        for (int i = 0; i < targets.n; ++i)
            if (!cb_mimes_has(&missing, targets.v[i]))
                cb_mimes_add(&kept, targets.v[i]);
        cb_mimes_clear(&targets);
        targets = kept;
        cb_mimes_clear(&missing);
    }
    int files = cb_mimes_has(&targets, "x-special/gnome-copied-files") || cb_mimes_has(&targets, "text/uri-list");
    cb_offers_from_qq(&targets, !files || files_exist(), &offer);
    cb_mimes_clear(&targets);
    if (!offer.n) {
        LOG("QQ copied but no transferable format");
        return;
    }
    if (cb_wl_set_source(&offer) == 0) {
        char list[1024];
        cb_mimes_join(&offer, list, sizeof(list));
        LOG("QQ copied -> Wayland (%d formats cached in %d ms): %s", n_cache, -ms_left(&t0), list);
    }
    cb_mimes_clear(&offer);
}

/* 别的程序要我们放上去的某个格式（文本、文件列表按需转换），交给写线程 */
void cb_on_send(const char *mime, int fd)
{
    unsigned char *data = NULL;
    long n = -1;
    if (cb_is_text_name(mime)) {
        n = qq_data("UTF8_STRING", &data);
    } else if (!strcmp(mime, "text/uri-list") || !strcmp(mime, "x-special/gnome-copied-files")) {
        unsigned char *raw;
        long rn = qq_data("x-special/gnome-copied-files", &raw);
        if (rn < 0)
            rn = qq_data("text/uri-list", &raw);
        if (rn >= 0) {
            long len;
            char *uris = cb_paths_to_uris(raw, rn, !strcmp(mime, "text/uri-list") ? "\r\n" : "\n", &len);
            if (!strcmp(mime, "text/uri-list")) {
                data = (unsigned char *)uris;
                n = uris ? len : 0;
            } else {   /* "copy\n" + 每行一个 URI，末尾不带换行 */
                n = 5 + (len > 0 ? len - 1 : 0);
                data = malloc(n + 1);
                memcpy(data, "copy\n", 5);
                if (len > 0)
                    memcpy(data + 5, uris, len - 1);
                free(uris);
            }
            free(raw);
        }
    } else {
        n = qq_data(mime, &data);
    }
    if (n < 0) {
        LOG("paste request %s: QQ did not provide data", mime);
        free(data);
        close(fd);
        return;
    }
    struct write_job *j = malloc(sizeof(*j));
    *j = (struct write_job){ fd, data, n };
    if (spawn(writer, j) < 0) {
        close(fd);
        free(data);
        free(j);
    }
}

/* 我们放上去的内容被别人替换了：告诉 QQ 它不再是剪贴板的主人 */
void cb_on_cancelled(void)
{
    cache_clear();
    Window w = cb_qq_lost(source_generation);
    if (w != None)
        cb_x11_clear(w);
}

void cb_on_selection(struct cb_offer *offer)
{
    cb_offer_free(current);
    current = offer;
    cb_set_foreign(current != NULL);
}

/* 按 QQ 那次复制缓存的内容回答；缓存里没有就返回 0 */
static int serve_cached(const struct cb_request *r)
{
    if (r->target == cb_A_TARGETS) {
        if (!n_cached_targets)
            return 0;
        cb_x11_reply(r, XA_ATOM, 32, cached_targets, n_cached_targets);
        return 1;
    }
    char *target = cb_x11_name(r->target);
    int c = target ? cache_find(target) : -1;
    free(target);
    if (c < 0)
        return 0;
    cb_x11_reply(r, r->target, 8, cache[c].data, cache[c].len);
    return 1;
}

/* ---------------- QQ 粘贴 ← Wayland ---------------- */

static void handle_request(const struct cb_request *r)
{
    /* 剪贴板上是 QQ 自己复制的内容：从缓存给；QQ 刚又复制、还没取齐，或者缓存里没有，才交给 QQ 自己回应 */
    Window owner = cb_qq_owner();
    if (owner != None) {
        int fresh = owner == source_owner && cb_copy_generation() == source_generation;
        if (!fresh || !serve_cached(r))
            cb_x11_forward(owner, r);
        return;
    }
    if (!current) {
        cb_x11_refuse(r);
        return;
    }
    if (r->target == cb_A_TARGETS) {
        Atom t[MAX_MIMES + 8];
        long n = cb_targets_for_qq(&current->mimes, t, sizeof(t) / sizeof(*t));
        cb_x11_reply(r, XA_ATOM, 32, t, n);
        return;
    }
    char *target = cb_x11_name(r->target);
    int to_gnome = 0;
    const char *mime = target ? cb_mime_for_target(&current->mimes, target, &to_gnome) : NULL;
    int fd = mime ? cb_wl_receive(current, mime) : -1;
    if (fd < 0) {
        LOG("QQ paste %s: not available", target ? target : "?");
        cb_x11_refuse(r);
        free(target);
        return;
    }
    struct read_job *j = calloc(1, sizeof(*j));
    j->req = *r;
    j->target = target;
    j->mime = strdup(mime);
    j->fd = fd;
    j->to_gnome = to_gnome;
    if (spawn(reader, j) < 0) {
        close(fd);
        cb_x11_refuse(r);
        free(j->target);
        free(j->mime);
        free(j);
    }
}

static void finish_reads(void)
{
    pthread_mutex_lock(&done_mu);
    struct read_job *j = done;
    done = NULL;
    pthread_mutex_unlock(&done_mu);
    while (j) {
        struct read_job *next = j->next;
        if (!j->complete) {
            LOG("QQ paste %s: %s did not arrive within %d ms", j->target, j->mime, READ_TIMEOUT_MS);
            cb_x11_refuse(&j->req);
        } else {
            unsigned char *data = j->data;
            long len = j->len;
            if (j->to_gnome) {
                data = (unsigned char *)cb_uris_to_gnome(j->data, j->len, &len);
                free(j->data);
            }
            cb_x11_reply(&j->req, j->req.target, 8, data, len);
            LOG("QQ paste %s <- %s: %ld bytes", j->target, j->mime, len);
            j->data = data;
        }
        free(j->data);
        free(j->target);
        free(j->mime);
        free(j);
        j = next;
    }
}

/* ---------------- 外部写入 ----------------
 *
 * QQ 主进程里 Electron 的 clipboard（原生 Wayland 的 wl_data_device）写进去的内容，在别的程序里
 * 粘贴不到；闪传卡片（inject/flashcard.cjs）复制图片、链接时就改走这里，用 data-control 放上去，
 * 跟 QQ 自己复制的内容一样由缓存提供。
 *
 * socket：$XDG_RUNTIME_DIR/linuxqq-wayland-fix/clip-<pid>.sock（0600）。协议：客户端先发一行
 * 「MIME<TAB>MIME…\n」，后面跟数据，写完 shutdown(SHUT_WR)；本线程放好后回「ok\n」或「error …\n」。
 * 文本（text/plain…）会同时按 UTF8_STRING 等名字提供，QQ 自己粘贴也走得通。
 */
#define EXT_TIMEOUT_MS 10000
static char ext_path[108];
static int ext_fd = -1;

struct ext_job {
    int fd, ok;
    struct cb_mimes mimes;
    unsigned char *data;
    long len;
    struct ext_job *next;
};
static pthread_mutex_t ext_mu = PTHREAD_MUTEX_INITIALIZER;
static struct ext_job *ext_done;

static void ext_unlink(void)
{
    if (ext_path[0])
        unlink(ext_path);
}

/* 被杀掉的 QQ 来不及删自己的 socket：进程已经不在的 clip-<pid>.sock 删掉 */
static void ext_clean_stale(const char *dir)
{
    DIR *d = opendir(dir);
    if (!d)
        return;
    struct dirent *e;
    while ((e = readdir(d))) {
        int pid;
        char tail[8];
        if (sscanf(e->d_name, "clip-%d.so%7s", &pid, tail) != 2 || strcmp(tail, "ck") || pid <= 0)
            continue;
        if (kill(pid, 0) < 0 && errno == ESRCH) {
            char p[160];
            if (snprintf(p, sizeof(p), "%s/%s", dir, e->d_name) < (int)sizeof(p))
                unlink(p);
        }
    }
    closedir(d);
}

static int ext_open(void)
{
    const char *rt = getenv("XDG_RUNTIME_DIR");
    if (!rt || !*rt)
        return -1;
    char dir[96];
    if (snprintf(dir, sizeof(dir), "%s/linuxqq-wayland-fix", rt) >= (int)sizeof(dir))
        return -1;
    mkdir(dir, 0700);
    ext_clean_stale(dir);
    struct sockaddr_un a = { .sun_family = AF_UNIX };
    if (snprintf(a.sun_path, sizeof(a.sun_path), "%s/clip-%d.sock", dir, (int)getpid()) >= (int)sizeof(a.sun_path))
        return -1;
    int fd = socket(AF_UNIX, SOCK_STREAM | SOCK_CLOEXEC | SOCK_NONBLOCK, 0);
    if (fd < 0)
        return -1;
    unlink(a.sun_path);
    mode_t old = umask(077);
    int r = bind(fd, (struct sockaddr *)&a, sizeof(a));
    umask(old);
    if (r < 0 || listen(fd, 4) < 0) {
        close(fd);
        return -1;
    }
    memcpy(ext_path, a.sun_path, sizeof(ext_path));
    atexit(ext_unlink);
    return fd;
}

/* 辅助线程：读完一次写入（或超时、超限）后交给后台线程 */
static void *ext_reader(void *arg)
{
    struct ext_job *j = arg;
    size_t cap = 65536, len = 0;
    unsigned char *buf = malloc(cap);
    struct timespec end = deadline(EXT_TIMEOUT_MS);
    int eof = 0;
    while (buf) {
        int left = ms_left(&end);
        struct pollfd p = { j->fd, POLLIN, 0 };
        int pr = left > 0 ? poll(&p, 1, left) : 0;
        if (pr < 0 && errno == EINTR)
            continue;
        if (pr <= 0)
            break;
        if (len == cap) {
            if (cap >= (size_t)CACHE_LIMIT)
                break;
            unsigned char *nb = realloc(buf, cap * 2);
            if (!nb)
                break;
            buf = nb;
            cap *= 2;
        }
        ssize_t n = read(j->fd, buf + len, cap - len);
        if (n < 0 && (errno == EINTR || errno == EAGAIN))
            continue;
        if (n <= 0) {
            eof = n == 0;
            break;
        }
        len += n;
    }
    unsigned char *nl = eof && buf ? memchr(buf, '\n', len) : NULL;
    if (nl) {
        *nl = 0;
        char *save = NULL;
        for (char *m = strtok_r((char *)buf, "\t", &save); m; m = strtok_r(NULL, "\t", &save))
            if (*m && strlen(m) < 256)
                cb_mimes_add(&j->mimes, m);
        j->len = (long)(len - (nl + 1 - buf));
        j->data = malloc(j->len + 1);
        if (j->data) {
            memcpy(j->data, nl + 1, j->len);
            j->data[j->len] = 0;
            j->ok = j->mimes.n > 0;
        }
    }
    free(buf);
    pthread_mutex_lock(&ext_mu);
    j->next = ext_done;
    ext_done = j;
    pthread_mutex_unlock(&ext_mu);
    cb_wake();
    return NULL;
}

static void ext_accept(void)
{
    for (;;) {
        int c = accept4(ext_fd, NULL, NULL, SOCK_CLOEXEC);
        if (c < 0) {
            /* 只有「没有新连接」（EAGAIN/EWOULDBLOCK，监听 socket 本就是非阻塞的）可以马上返回。
             * 其它错误（EMFILE、ENFILE、ECONNABORTED、EINTR…）若直接回 poll 主循环，poll 会立刻
             * 再次报告这个 fd 可读，于是忙转一圈不停打日志、还会把 CPU 转满。记录一次，退避一下
             * 再由 poll 的下一次可读唤醒；真正持续性的错误也要让主循环有机会先处理别的事件。 */
            if (errno == EAGAIN || errno == EWOULDBLOCK)
                return;
            LOG("accept on the clipboard socket failed (%s), backing off", strerror(errno));
            struct timespec ts = { .tv_sec = 0, .tv_nsec = 100 * 1000 * 1000 };
            nanosleep(&ts, NULL);
            return;
        }
        struct ext_job *j = calloc(1, sizeof(*j));
        j->fd = c;
        if (spawn(ext_reader, j) < 0) {
            close(c);
            free(j);
        }
    }
}

static void ext_reply(int fd, const char *msg)
{
    (void)!write(fd, msg, strlen(msg));
    close(fd);
}

/* 后台线程：把读好的内容放到剪贴板上 */
static void ext_apply(struct ext_job *j)
{
    if (!j->ok)
        return ext_reply(j->fd, "error bad request\n");
    /* QQ 之前复制的内容不再是剪贴板的主人：它再粘贴时就从 Wayland（也就是这里放的内容）取 */
    Window w = cb_qq_lost(cb_copy_generation());
    if (w != None)
        cb_x11_clear(w);
    cache_clear();
    source_owner = None;
    source_generation = cb_copy_generation();
    struct cb_mimes offer = { 0 };
    int text = 0;
    for (int i = 0; i < j->mimes.n; ++i) {
        const char *m = j->mimes.v[i];
        cb_mimes_add(&offer, m);
        if (cb_is_text_name(m))
            text = 1;
        else if (cache_find(m) < 0 && n_cache < MAX_MIMES) {
            cache[n_cache].target = strdup(m);
            cache[n_cache].data = malloc(j->len + 1);
            memcpy(cache[n_cache].data, j->data, j->len + 1);
            cache[n_cache].len = j->len;
            ++n_cache;
        }
    }
    if (text) {   /* cb_on_send 对所有文本格式都按 UTF8_STRING 取 */
        static const char *const names[] = { "text/plain;charset=utf-8", "text/plain", "UTF8_STRING", "STRING", "TEXT" };
        for (size_t i = 0; i < sizeof(names) / sizeof(*names); ++i)
            cb_mimes_add(&offer, names[i]);
        if (n_cache < MAX_MIMES) {
            cache[n_cache].target = strdup("UTF8_STRING");
            cache[n_cache].data = j->data;
            cache[n_cache].len = j->len;
            ++n_cache;
            j->data = NULL;
        }
    }
    int r = cb_wl_set_source(&offer);
    char list[512];
    cb_mimes_join(&offer, list, sizeof(list));
    LOG("injected -> Wayland (%ld bytes): %s", j->len, list);
    cb_mimes_clear(&offer);
    ext_reply(j->fd, r == 0 ? "ok\n" : "error no data-control device\n");
}

static void ext_finish(void)
{
    pthread_mutex_lock(&ext_mu);
    struct ext_job *j = ext_done;
    ext_done = NULL;
    pthread_mutex_unlock(&ext_mu);
    while (j) {
        struct ext_job *next = j->next;
        ext_apply(j);
        cb_mimes_clear(&j->mimes);
        free(j->data);
        free(j);
        j = next;
    }
}

/* ---------------- 主循环 ---------------- */

/*
 * worker 退出（Wayland 连接断开、或回退到 X11）时的收尾。
 * 顺序不能反：先 cb_go_x11() 关 native（新来的 XConvertSelection 改走真实 X11、不再入队），
 * 再排空（drain）队列里已收到的粘贴请求——一个一个回绝（SelectionNotify 无属性），
 * 否则已入队的请求没人回应，QQ 在主线程上等 SelectionNotify 就会一直卡住。
 * push_request 在锁里看 native，与这里的「关 native → 排空」配合，能保证已入队的
 * 请求必被排空看到、尚未入队的必被拒在门外（去走真实 X11），没有半路漏掉的。
 * 只在 cb_xdpy 还在时才回绝：cb_x11_refuse 要用这条连接发 SelectionNotify。
 */
static void worker_exit(void)
{
    cb_go_x11();
    struct cb_request req;
    while (cb_pop_request(&req)) {
        if (cb_xdpy)
            cb_x11_refuse(&req);
    }
}

void *cb_worker(void *arg)
{
    (void)arg;
    sigset_t all;
    sigfillset(&all);
    pthread_sigmask(SIG_BLOCK, &all, NULL);

    int xfd = -1;
    if (!cb_write_only) {
        xfd = cb_x11_open();
        if (xfd < 0) {
            LOG("cannot connect to X11 (DISPLAY=%s)", getenv("DISPLAY"));
            worker_exit();
            return NULL;
        }
    }
    int wfd = cb_wl_open();
    if (wfd < 0) {
        worker_exit();
        return NULL;
    }
    if (cb_write_only) {
        LOG("write-only (KDE, pid %d, %s): QQ's own clipboard is left to KWin", (int)getpid(), cb_wl_protocol());
    } else {
        cb_go_native(cb_xwin, cb_A_CLIPBOARD);
        LOG("ready (pid %d, %s): QQ's clipboard is the Wayland clipboard", (int)getpid(), cb_wl_protocol());
    }
    ext_fd = ext_open();
    if (ext_fd < 0)
        LOG("cannot open the clipboard socket for injected JS");

    uint32_t seen = cb_copy_generation();
    for (;;) {
        /* 读事件前先排队里积压的事件。连接已坏（cb_wdpy 为 NULL、或 dispatch/read 出错）时
         * prepare_read 会一直返回非 0，这里的 while 就变成空转：poll 永远等不到、worker
         * 再也出不来。任何致命错误都立刻回退 X11——先关拦截、排空队列里的粘贴请求再退出。 */
        while (wl_display_prepare_read(cb_wdpy) != 0) {
            if (!cb_wdpy) {
                LOG("Wayland connection lost while preparing to read; QQ falls back to the X11 clipboard");
                worker_exit();
                return NULL;
            }
            if (wl_display_dispatch_pending(cb_wdpy) < 0 || wl_display_get_error(cb_wdpy) != 0) {
                LOG("Wayland connection lost (error %d) while preparing to read; QQ falls back to the X11 clipboard",
                    wl_display_get_error(cb_wdpy));
                worker_exit();
                return NULL;
            }
        }
        wl_display_flush(cb_wdpy);

        struct pollfd p[4] = {
            { wfd, POLLIN, 0 },
            { cb_wake_fd(), POLLIN, 0 },
            { xfd, POLLIN, 0 },
            { ext_fd, POLLIN, 0 },
        };
        int r = poll(p, ext_fd >= 0 ? 4 : 3, cb_xdpy && XPending(cb_xdpy) ? 0 : -1);
        if (r > 0 && (p[0].revents & POLLIN))
            wl_display_read_events(cb_wdpy);
        else
            wl_display_cancel_read(cb_wdpy);
        if (wl_display_dispatch_pending(cb_wdpy) < 0 || (p[0].revents & (POLLERR | POLLHUP))) {
            LOG("Wayland connection lost; QQ falls back to the X11 clipboard");
            worker_exit();
            return NULL;
        }
        if (p[1].revents & POLLIN) {
            char buf[64];
            (void)!read(cb_wake_fd(), buf, sizeof(buf));
        }
        if (cb_xdpy)
            cb_x11_drain();

        uint32_t g = cb_copy_generation();
        if (g != seen) {
            seen = g;
            on_qq_copy(g);
        }
        if (ext_fd >= 0 && (p[3].revents & POLLIN))
            ext_accept();
        ext_finish();
        finish_reads();
        struct cb_request req;
        while (cb_pop_request(&req))
            handle_request(&req);
    }
}
