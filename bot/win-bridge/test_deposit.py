import os
import tempfile
import threading
import unittest
from types import SimpleNamespace
from unittest.mock import patch, Mock
import bridge

EMAIL = "demo@example.com"
ADDRESS = "0x" + "a1" * 20
ID = "ab123456-abcd-abcd-abcd-123456789abc"
TEXT = f"USD Bitrefill 余额 USDT BNB Smart Chain {ADDRESS} 10.00 USDT {EMAIL} {ID} 1 USDT = 1.00 USD"


class DepositTests(unittest.TestCase):
    def test_invoice(self):
        self.assertEqual(bridge._invoice(TEXT, EMAIL, "10"), (ADDRESS, ID))
        for bad in [TEXT.replace("BNB Smart Chain", "Ethereum"), TEXT.replace(EMAIL, "wrong@example.com"),
                    TEXT.replace("10.00", "11.00"), TEXT + " 已过期", TEXT.replace(ID, ""),
                    TEXT + " 0x" + "2" * 40]:
            with self.assertRaises(bridge.DepositError):
                bridge._invoice(bad, EMAIL, "10")

    def test_chat(self):
        sent = []
        def send(path):
            self.assertTrue(os.path.isfile(path))
            sent.append(path)
        chat = SimpleNamespace(SendFiles=send)
        b = SimpleNamespace(cfg={"deposit_email": EMAIL, "deposit_email_2": "two@example.com"}, wx=None, _send_lock=threading.RLock(),
                            _send_reply=Mock(return_value=True))
        job = dict(account=1, currency="USD", method="usdt_bsc", amount="10.00")
        info = dict(chat_name="工作群", content="@机器人 账号-1 充值 10")
        qr = Mock()
        qr.make.return_value.save.side_effect = lambda path: open(path, "wb").close()
        with tempfile.TemporaryDirectory() as profile, patch.object(bridge, "_PROFILE_ROOT", profile), \
             patch.object(bridge, "_deposit_session", return_value=(ADDRESS, ID)) as session, patch.dict("sys.modules", qrcode=qr, PIL=Mock()):
            for account in (1, 2):
                os.mkdir(bridge._profile(account))
                open(os.path.join(bridge._profile(account), "login-ready"), "w").close()
            bridge._send_deposit(b, chat, info, job)
            qr.make.assert_called_once_with(ADDRESS)
            self.assertFalse(os.path.exists(sent[0]))
            self.assertIn("10.00 USDT", b._send_reply.call_args[0][2])
            session.assert_called_once_with(1, EMAIL, "10.00")
            job2 = dict(job, account=2)
            with self.assertRaises(bridge.DepositError):
                bridge._send_deposit(b, chat, info, job2)
            session.return_value = ("0x" + "b2" * 20, ID)
            bridge._send_deposit(b, chat, dict(info, content="@机器人 账号-2 充值 10"), job2)
            session.assert_called_with(2, "two@example.com", "10.00")
            self.assertIn("账号2", b._send_reply.call_args[0][2])
            for rejected in [job, dict(job, amount="20.00"), dict(job, method="usdt_erc20")]:
                b._deposit_at = {}
                with self.assertRaises(bridge.DepositError):
                    bridge._send_deposit(b, chat, info, rejected)
            self.assertEqual(len(sent), 2)

    def test_proxy_and_browser_fallback(self):
        p_http, k1 = bridge._parse_deposit_proxy("http://192.168.31.23:17891/", "1")
        self.assertEqual(p_http, {"server": "http://192.168.31.23:17891"})
        p_auth, _ = bridge._parse_deposit_proxy("socks5://u%401:p%232@127.0.0.1:7890", "2")
        self.assertEqual(p_auth, {"server": "socks5://127.0.0.1:7890", "username": "u@1", "password": "p#2"})
        for bad in ["ftp://127.0.0.1:21", "127.0.0.1:7890", "http://127.0.0.1:99999", "http://127.0.0.1:7890/path"]:
            with self.assertRaises(bridge.DepositError):
                bridge._parse_deposit_proxy(bad, "1")
        with self.assertRaises(bridge.DepositError):
            bridge._resolve_deposit_proxy(
                {"deposit_proxy": "http://192.168.31.23:17891", "deposit_proxy_2": "http://192.168.31.23:17891/"},
                1,
            )
        self.assertEqual(
            bridge._resolve_deposit_proxy(
                {"deposit_proxy": "http://192.168.31.23:17891", "deposit_proxy_2": "http://192.168.31.23:17892"},
                2,
            ),
            {"server": "http://192.168.31.23:17892"},
        )
        # Edge 缺失时自动回退到 Chrome，并透传代理配置
        calls = []
        class FakeChromium:
            def launch_persistent_context(self, profile, **kwargs):
                calls.append((profile, kwargs))
                if kwargs.get("channel") == "msedge":
                    raise RuntimeError("Chromium distribution 'msedge' is not found at C:\\Program Files\\...")
                return "CTX_OK"
        pw = SimpleNamespace(chromium=FakeChromium())
        ctx = bridge._launch_deposit_context(pw, "/tmp/p1", proxy_dict=p_http, browser="")
        self.assertEqual(ctx, "CTX_OK")
        self.assertEqual(calls[0][1]["channel"], "msedge")
        self.assertEqual(calls[1][1]["channel"], "chrome")
        self.assertEqual(calls[1][1]["proxy"], p_http)


if __name__ == "__main__":
    unittest.main()
