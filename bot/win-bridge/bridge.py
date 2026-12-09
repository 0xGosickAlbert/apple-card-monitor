#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
Windows PC 微信 -> 飞牛 NAS 礼品卡机器人桥接脚本
- 自动兼容微信 4.x (wxauto4 回调/轮询模式) 与微信 3.9 (wxauto 轮询模式)
- 仅监听配置中指定的群聊/私聊，群聊默认要求 @机器人 才触发（由 NAS 统一校验）
- 内置防重复处理、防自回循环、限频分段发送与后台心跳上报
"""

import collections
import concurrent.futures
import inspect
import json
import os
import re
import socket
import subprocess
import sys
import threading
import time
import urllib.error
import urllib.request

BRIDGE_VERSION = "1.4.1"
BASE_DIR = os.path.dirname(os.path.abspath(__file__))
CONFIG_PATH = os.path.join(BASE_DIR, "bridge_config.json")
# 显式绕过 Windows 系统代理/PAC，确保局域网直连 NAS 毫秒级响应
_DIRECT_OPENER = urllib.request.build_opener(urllib.request.ProxyHandler({}))


def load_config():
    default_cfg = {
        "nas_url": os.environ.get("NAS_BOT_URL", "http://127.0.0.1:3457").rstrip("/"),
        "listen_chats": ["Card库存管理"],
        "private_chats": [],
        "bot_name": "",
        "console_token": os.environ.get("BOT_CONSOLE_TOKEN", ""),
        "poll_interval_sec": 0.3,
        "min_send_interval_sec": 0.5,
    }
    if os.path.exists(CONFIG_PATH):
        try:
            with open(CONFIG_PATH, "r", encoding="utf-8-sig") as f:
                user_cfg = json.load(f)
            if isinstance(user_cfg, dict):
                default_cfg.update(user_cfg)
        except Exception as exc:
            print(f"[警告] 读取 {CONFIG_PATH} 失败，将使用默认配置: {exc}")
    else:
        with open(CONFIG_PATH, "w", encoding="utf-8") as f:
            json.dump(default_cfg, f, ensure_ascii=False, indent=2)
        print(f"[提示] 已生成默认配置文件: {CONFIG_PATH}")

    default_cfg["nas_url"] = str(default_cfg["nas_url"]).strip().rstrip("/")
    default_cfg["listen_chats"] = [
        str(x).strip() for x in (default_cfg.get("listen_chats") or []) if str(x).strip()
    ]
    default_cfg["private_chats"] = [
        str(x).strip() for x in (default_cfg.get("private_chats") or []) if str(x).strip()
    ]
    return default_cfg


def post_json(url, payload, token="", timeout=15):
    data = json.dumps(payload, ensure_ascii=False).encode("utf-8")
    headers = {"Content-Type": "application/json; charset=utf-8"}
    if token:
        headers["X-Console-Token"] = token
    req = urllib.request.Request(url, data=data, headers=headers, method="POST")
    with _DIRECT_OPENER.open(req, timeout=timeout) as resp:
        raw = resp.read().decode("utf-8", errors="replace")
        return json.loads(raw) if raw else {}


def split_long_text(text, max_len=2000):
    s = str(text or "")
    if len(s) <= max_len:
        return [s]
    chunks = []
    cur = ""
    for line in s.split("\n"):
        if cur and len(cur) + 1 + len(line) > max_len:
            chunks.append(cur)
            cur = line
        else:
            cur = f"{cur}\n{line}" if cur else line
    if cur:
        chunks.append(cur)
    return chunks


class WinWeChatBridge:
    def __init__(self, cfg):
        self.cfg = cfg
        self.wx = None
        self.lib_name = ""
        self.bot_name = cfg.get("bot_name", "").strip()
        self.private_set = set(cfg.get("private_chats") or [])
        self.all_targets = list(
            dict.fromkeys((cfg.get("listen_chats") or []) + (cfg.get("private_chats") or []))
        )

        self._send_lock = threading.Lock()
        self._dedup_lock = threading.Lock()
        self._last_sent_at = 0.0
        self._recent_replies = collections.deque(maxlen=80)
        self._seen_fingerprints = collections.OrderedDict()
        self._stop_event = threading.Event()
        self._executor = concurrent.futures.ThreadPoolExecutor(max_workers=4, thread_name_prefix="wx-worker")
        self._send_supports_exact = False

    def _ensure_pywin32_ready(self):
        """修复全新 Win10 上 pywin32 312 缺失 mfc140u.dll 导致 import win32ui 失败的问题"""
        if os.name != "nt":
            return
        try:
            import site

            for sp in list(site.getsitepackages() or []) + [site.getusersitepackages()]:
                for sub in ("pythonwin", "pywin32_system32"):
                    p = os.path.join(sp, sub)
                    if os.path.isdir(p) and hasattr(os, "add_dll_directory"):
                        try:
                            os.add_dll_directory(p)
                        except Exception:
                            pass
        except Exception:
            pass

        try:
            import win32ui  # type: ignore  # noqa: F401

            return
        except Exception as exc:
            if os.environ.get("BRIDGE_PYWIN32_FIXED") == "1":
                return
            if "win32ui" not in str(exc) and "DLL load failed" not in str(exc):
                return
            print("[修复] 检测到当前 pywin32 缺少 mfc140u.dll，自动安装内置完整运行库的 pywin32==311 ...")
            proc = subprocess.run(
                [
                    sys.executable,
                    "-m",
                    "pip",
                    "install",
                    "--force-reinstall",
                    "--no-deps",
                    "-i",
                    "https://pypi.tuna.tsinghua.edu.cn/simple",
                    "pywin32==311",
                ],
                check=False,
            )
            if proc.returncode == 0:
                print("[修复] pywin32==311 安装完成，自动重新加载桥接进程...")
                env = dict(os.environ)
                env["BRIDGE_PYWIN32_FIXED"] = "1"
                rc = subprocess.call([sys.executable] + sys.argv, env=env)
                sys.exit(rc)

    def _import_wx(self):
        self._ensure_pywin32_ready()
        errors = []

        # 1. 优先使用 wechatauto (wechatauto-replica)，原生适配微信 4.1.12 ~ 4.2.1+
        try:
            from wechatauto import WeChat  # type: ignore

            # wechatauto.logger 会用默认块缓冲重包 sys.stdout，这里恢复行缓冲保证黑框实时打印
            if hasattr(sys.stdout, "reconfigure"):
                try:
                    sys.stdout.reconfigure(line_buffering=True)
                except Exception:
                    pass
            self.lib_name = "wechatauto"
            return WeChat
        except ModuleNotFoundError:
            print("[依赖] 正在自动安装微信 4.2.x 适配库 wechatauto-replica（清华镜像源）...", flush=True)
            try:
                proc = subprocess.run(
                    [
                        sys.executable,
                        "-m",
                        "pip",
                        "install",
                        "-i",
                        "https://pypi.tuna.tsinghua.edu.cn/simple",
                        "wechatauto-replica",
                    ],
                    check=False,
                )
                if proc.returncode == 0:
                    from wechatauto import WeChat  # type: ignore

                    if hasattr(sys.stdout, "reconfigure"):
                        try:
                            sys.stdout.reconfigure(line_buffering=True)
                        except Exception:
                            pass
                    self.lib_name = "wechatauto"
                    return WeChat
                errors.append(f"pip install wechatauto-replica 返回码 {proc.returncode}")
            except Exception as exc:
                errors.append(f"wechatauto 自动安装/导入失败: {exc}")
        except Exception as exc:
            errors.append(f"wechatauto 导入失败: {exc}")

        # 2. 回退尝试 wxauto4（适配微信 4.0 ~ 4.1.8）
        try:
            from wxauto4 import WeChat  # type: ignore

            self.lib_name = "wxauto4"
            return WeChat
        except Exception as exc:
            errors.append(f"wxauto4 导入失败: {exc}")

        # 3. 回退尝试 wxauto（适配微信 3.9）
        try:
            from wxauto import WeChat  # type: ignore

            self.lib_name = "wxauto"
            return WeChat
        except Exception as exc:
            errors.append(f"wxauto 导入失败: {exc}")

        print("[错误] 无法加载任何可用的微信自动化驱动：")
        for err in errors:
            print(f"       - {err}")
        print("       可手动执行: pip install -i https://pypi.tuna.tsinghua.edu.cn/simple wechatauto-replica")
        sys.exit(1)

    def _detect_bot_name(self):
        if self.bot_name:
            return self.bot_name
        for attr in ("nickname", "Nickname", "myname", "username"):
            val = getattr(self.wx, attr, None)
            if isinstance(val, str) and val.strip():
                self.bot_name = val.strip()
                return self.bot_name
        return ""

    def _extract_msg_fields(self, msg, fallback_chat=""):
        msg_type = str(getattr(msg, "type", "") or "").strip().lower()
        attr = str(getattr(msg, "attr", "") or "").strip().lower()
        sender = str(
            getattr(msg, "sender_remark", None)
            or getattr(msg, "sender", None)
            or getattr(msg, "sender_name", None)
            or ""
        ).strip()
        raw_content = str(getattr(msg, "content", "") or "").strip()
        # 微信 4.x 本地数据库群消息正文可能带有 "wxid_xxx:\n正文" 前缀，自动剥离
        content = re.sub(
            r"^(?:wxid_[0-9a-zA-Z_]+|[a-zA-Z][a-zA-Z0-9_-]{5,31}):\s*\r?\n",
            "",
            raw_content,
        ).strip()
        msg_id = str(
            getattr(msg, "local_id", None)
            or getattr(msg, "id", None)
            or getattr(msg, "sort_seq", None)
            or ""
        ).strip()
        chat_name = str(fallback_chat or "").strip()
        return {
            "msg_id": msg_id,
            "type": msg_type,
            "attr": attr,
            "sender": sender,
            "content": content,
            "chat_name": chat_name,
        }

    def _is_ignored_message(self, info):
        if not info["content"]:
            return True
        if info["type"] in ("self", "sys", "time", "recall", "base", "tickle", "system"):
            return True
        if info["attr"] in ("self", "system", "time", "tickle"):
            return True
        sender_low = info["sender"].lower()
        if sender_low in ("self", "sys", "system", "time", "recall"):
            return True
        if self.bot_name and info["sender"] == self.bot_name:
            return True
        # 避免自身回复内容被微信 UI 二次捕获形成死循环
        if info["content"] in self._recent_replies:
            return True
        return False

    def _is_duplicate(self, info):
        with self._dedup_lock:
            now = time.time()
            # 清理 120 秒前的去重记录
            expired = [k for k, ts in self._seen_fingerprints.items() if now - ts > 120]
            for k in expired:
                self._seen_fingerprints.pop(k, None)

            fp = (
                f"id:{info['msg_id']}"
                if info["msg_id"]
                else f"{info['chat_name']}|{info['sender']}|{info['content']}"
            )
            if fp in self._seen_fingerprints:
                return True
            self._seen_fingerprints[fp] = now
            if len(self._seen_fingerprints) > 1000:
                self._seen_fingerprints.popitem(last=False)
            return False

    def _send_reply(self, chat_obj, chat_name, reply_text):
        chunks = split_long_text(reply_text, 2000)
        ok_all = True
        min_gap = min(0.8, max(0.25, float(self.cfg.get("min_send_interval_sec", 0.5))))
        with self._send_lock:
            for chunk in chunks:
                wait = min_gap - (time.time() - self._last_sent_at)
                if wait > 0:
                    time.sleep(wait)
                self._recent_replies.append(chunk.strip())
                res = None
                try:
                    if chat_obj is not None and hasattr(chat_obj, "SendMsg"):
                        res = chat_obj.SendMsg(chunk)
                    elif self._send_supports_exact:
                        res = self.wx.SendMsg(chunk, who=chat_name, exact=True)
                    else:
                        res = self.wx.SendMsg(chunk, who=chat_name)
                except TypeError:
                    res = self.wx.SendMsg(chunk, chat_name)
                if res is not None and hasattr(res, "success") and not bool(res):
                    ok_all = False
                    print(f"[发送失败] [{chat_name}] {getattr(res, 'message', res)}")
                self._last_sent_at = time.time()
        return ok_all

    def _resolve_target_name(self, target):
        db = getattr(self.wx, "_db", None)
        if db is None:
            return target
        try:
            if target in ("filehelper", "文件传输助手"):
                return target
            if db.username_by_nickname(target) is not None:
                return target
            # 容忍群名空格或大小写微小差异，自动在最近会话中模糊匹配
            norm = re.sub(r"\s+", "", target).lower()
            candidates = []
            for s in db.get_sessions(limit=60) or []:
                uname = s.get("username") or ""
                nick = str(db.get_nickname(uname) or "").strip()
                if not nick:
                    continue
                candidates.append(nick)
                if re.sub(r"\s+", "", nick).lower() == norm:
                    print(f"[匹配] 自动将「{target}」匹配为实际群/会话名「{nick}」")
                    return nick
            if candidates:
                print(f"[提示] 未找到精确会话「{target}」，当前最近会话: {', '.join(candidates[:12])}")
        except Exception:
            pass
        return target

    def handle_incoming(self, msg, chat_obj=None, chat_name_hint=""):
        t0 = time.time()
        chat_name = chat_name_hint or str(getattr(chat_obj, "who", "") or "").strip()
        info = self._extract_msg_fields(msg, fallback_chat=chat_name)
        if self._is_ignored_message(info):
            return
        if self._is_duplicate(info):
            return

        is_group = info["chat_name"] not in self.private_set
        preview = info["content"].replace("\n", " / ")[:60]
        print(f"[收到] [{info['chat_name']}] {info['sender'] or '未知'}: {preview}", flush=True)

        payload = {
            "chatId": info["chat_name"],
            "chatName": info["chat_name"],
            "senderId": info["sender"],
            "senderName": info["sender"] or "群成员",
            "text": info["content"],
            "isGroup": is_group,
            "botName": self.bot_name,
        }

        def _worker():
            try:
                t_nas0 = time.time()
                resp = post_json(
                    f"{self.cfg['nas_url']}/api/bridge/message",
                    payload,
                    token=self.cfg.get("console_token", ""),
                    timeout=45,
                )
                nas_ms = int((time.time() - t_nas0) * 1000)
                raw_replies = resp.get("replies")
                if isinstance(raw_replies, list) and raw_replies:
                    reply_list = [str(x).strip() for x in raw_replies if str(x or "").strip()]
                else:
                    single = str(resp.get("reply") or "").strip()
                    reply_list = [single] if single else []

                if reply_list:
                    t_send0 = time.time()
                    ok_all = True
                    for item in reply_list:
                        if not self._send_reply(chat_obj, info["chat_name"], item):
                            ok_all = False
                    send_ms = int((time.time() - t_send0) * 1000)
                    total_ms = int((time.time() - t0) * 1000)
                    if ok_all:
                        total_chars = sum(len(x) for x in reply_list)
                        cnt_tag = f"{len(reply_list)}条/" if len(reply_list) > 1 else ""
                        print(
                            f"[回复] [{info['chat_name']}] 已发送 ({cnt_tag}{total_chars}字 | NAS={nas_ms}ms, 发信={send_ms}ms, 总计={total_ms}ms)",
                            flush=True,
                        )
            except Exception as exc:
                print(f"[错误] 转发消息到 NAS 失败: {exc}", flush=True)

        self._executor.submit(_worker)

    def _heartbeat_loop(self):
        host = socket.gethostname()
        while not self._stop_event.is_set():
            try:
                post_json(
                    f"{self.cfg['nas_url']}/api/bridge/heartbeat",
                    {
                        "botName": self.bot_name,
                        "listenChats": self.all_targets,
                        "libName": self.lib_name,
                        "hostName": host,
                        "version": BRIDGE_VERSION,
                    },
                    token=self.cfg.get("console_token", ""),
                    timeout=8,
                )
            except Exception as exc:
                print(f"[心跳失败] 无法连接 NAS ({self.cfg['nas_url']}): {exc}")
            self._stop_event.wait(20)

    def run(self):
        if not self.all_targets:
            print("[错误] bridge_config.json 中 listen_chats 不能为空，请至少填写一个群名。")
            sys.exit(1)

        # 先检查 NAS 连通性（显式绕过系统代理直连局域网）
        try:
            with _DIRECT_OPENER.open(f"{self.cfg['nas_url']}/health", timeout=8) as r:
                h = json.loads(r.read().decode("utf-8", errors="replace"))
            print(f"[NAS] 连接正常: {self.cfg['nas_url']} (当前在库 {h.get('totalCards', 0)} 张)")
        except Exception as exc:
            print(f"[警告] 暂无法连上 NAS ({self.cfg['nas_url']}): {exc}")
            print("       请确认飞牛 IP 与端口 3457 可在当前 Win10 虚拟机访问。")

        WeChat = self._import_wx()
        print(f"[微信] 正在接管已登录的 PC 微信窗口 (驱动: {self.lib_name})...")
        self.wx = WeChat()
        self._detect_bot_name()
        print(f"[微信] 已连接小号: {self.bot_name or '(未自动识别昵称，请确认群内 @ 触发)'}")

        # 探测 SendMsg 是否支持 exact 参数，并尽可能调低驱动内部监听扫描间隔
        try:
            send_sig = inspect.signature(self.wx.SendMsg)
            self._send_supports_exact = "exact" in send_sig.parameters
        except Exception:
            self._send_supports_exact = False
        fast_interval = min(0.4, max(0.2, float(self.cfg.get("poll_interval_sec", 0.3))))
        for attr_name in ("_listener_interval", "listener_interval", "poll_interval", "_poll_interval", "listen_interval"):
            cur_val = getattr(self.wx, attr_name, None)
            if isinstance(cur_val, (int, float)) and cur_val > fast_interval:
                try:
                    setattr(self.wx, attr_name, fast_interval)
                    print(f"[提速] 已将驱动监听间隔 {attr_name} 调整为 {fast_interval}s", flush=True)
                except Exception:
                    pass

        # 启动后台心跳线程
        t = threading.Thread(target=self._heartbeat_loop, daemon=True)
        t.start()

        sig = inspect.signature(self.wx.AddListenChat)
        has_callback = "callback" in sig.parameters
        has_interval = "interval" in sig.parameters

        if has_callback:
            print(f"[模式] 使用 {self.lib_name} 回调监听模式（极速异步响应）")

            def _make_cb(target_name):
                def _cb(msg, chat):
                    self.handle_incoming(msg, chat_obj=chat, chat_name_hint=target_name)

                return _cb

            bound_targets = []
            missing_targets = []
            for raw_target in self.all_targets:
                target = self._resolve_target_name(raw_target)
                print(f"[监听] 正在绑定聊天窗口: {target}", flush=True)
                if has_interval:
                    res = self.wx.AddListenChat(target, _make_cb(target), interval=fast_interval)
                else:
                    res = self.wx.AddListenChat(target, _make_cb(target))
                if res is not None and hasattr(res, "success") and not bool(res):
                    print(f"[提示] 当前本地库暂未同步会话「{target}」: {getattr(res, 'message', res)}", flush=True)
                    missing_targets.append(target)
                else:
                    bound_targets.append(target)

            # 若只监听单群且驱动支持 ChatWith，预先切到目标群窗口减少首次发信切窗耗时
            if len(bound_targets) == 1 and hasattr(self.wx, "ChatWith"):
                try:
                    self.wx.ChatWith(bound_targets[0])
                except Exception:
                    pass

            # 若新装 PC 微信尚未同步到目标群，使用 wechatauto 全局自动发现模式按目标群名过滤，收到群首条消息即可自动响应无需重启
            if missing_targets and hasattr(self.wx, "AddListenAll"):
                wanted_norms = {re.sub(r"\s+", "", t).lower(): t for t in missing_targets}

                def _on_all_msg(msg, chat):
                    cname = str(
                        getattr(chat, "nickname", "") or getattr(chat, "who", "") or ""
                    ).strip()
                    who_id = str(getattr(chat, "who", "") or "").strip()
                    if (not cname or cname.endswith("@chatroom")) and who_id:
                        db = getattr(self.wx, "_db", None)
                        if db is not None:
                            try:
                                cname = str(db.get_nickname(who_id) or cname).strip()
                            except Exception:
                                pass
                    if not cname:
                        return
                    norm = re.sub(r"\s+", "", cname).lower()
                    if norm not in wanted_norms:
                        return
                    # 用真实群显示名走 self.wx.SendMsg(chunk, who=cname)，避免 @chatroom ID 进微信搜索框搜不到
                    self.handle_incoming(msg, chat_obj=None, chat_name_hint=cname)

                all_res = self.wx.AddListenAll(_on_all_msg, discover=True)
                if all_res is None or bool(all_res):
                    print(
                        f"[监听] 已开启自动发现模式，等待目标群同步新消息即刻生效: {', '.join(missing_targets)}",
                        flush=True,
                    )
                else:
                    print(f"[警告] 自动发现开启失败: {getattr(all_res, 'message', all_res)}", flush=True)

            if bound_targets and not missing_targets:
                self.all_targets = bound_targets

            print("==========================================", flush=True)
            print("  Win10 微信桥接已上线！保持微信窗口不要最小化关闭。", flush=True)
            print(f"  监听列表: {', '.join(self.all_targets)}", flush=True)
            print("  群内请 @机器人 后发送: 入库 / 出库 / 查询 / 查价 / 统计", flush=True)
            print("==========================================", flush=True)

            if hasattr(self.wx, "KeepRunning"):
                self.wx.KeepRunning()
            else:
                if hasattr(self.wx, "_listener_start"):
                    try:
                        self.wx._listener_start()
                    except Exception:
                        pass
                while not self._stop_event.is_set():
                    time.sleep(1)
        else:
            print(f"[模式] 使用 {self.lib_name} 轮询监听模式")
            for target in self.all_targets:
                print(f"[监听] 正在绑定聊天窗口: {target}")
                try:
                    self.wx.AddListenChat(who=target, savepic=False)
                except TypeError:
                    self.wx.AddListenChat(target)

            # 首次空读一次，把启动前残留的历史消息标记跳过，防止重启重复出库
            try:
                init_msgs = self.wx.GetListenMessage() or {}
                for chat, msgs in init_msgs.items():
                    cname = str(getattr(chat, "who", "") or "")
                    for m in msgs or []:
                        self._is_duplicate(self._extract_msg_fields(m, fallback_chat=cname))
            except Exception:
                pass

            print("==========================================")
            print("  Win10 微信桥接已上线！保持微信窗口不要最小化关闭。")
            print(f"  监听列表: {', '.join(self.all_targets)}")
            print("  群内请 @机器人 后发送: 入库 / 出库 / 查询 / 查价 / 统计")
            print("==========================================")

            poll_sec = min(0.5, max(0.2, float(self.cfg.get("poll_interval_sec", 0.3))))
            while not self._stop_event.is_set():
                try:
                    msgs_map = self.wx.GetListenMessage() or {}
                    for chat, one_msgs in msgs_map.items():
                        cname = str(getattr(chat, "who", "") or "")
                        for msg in one_msgs or []:
                            self.handle_incoming(msg, chat_obj=chat, chat_name_hint=cname)
                except KeyboardInterrupt:
                    break
                except Exception as exc:
                    print(f"[轮询异常] {exc}")
                time.sleep(poll_sec)


def main():
    cfg = load_config()
    bridge = WinWeChatBridge(cfg)
    try:
        bridge.run()
    except KeyboardInterrupt:
        print("\n[退出] 正在关闭桥接服务...")
    finally:
        bridge._stop_event.set()
        bridge._executor.shutdown(wait=False)
        if bridge.wx is not None and hasattr(bridge.wx, "StopListening"):
            try:
                bridge.wx.StopListening()
            except Exception:
                pass


if __name__ == "__main__":
    main()
