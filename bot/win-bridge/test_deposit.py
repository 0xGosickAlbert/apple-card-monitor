import os
import tempfile
import threading
import unittest
from types import SimpleNamespace
from unittest.mock import patch, Mock
import bridge

ADDRESS = "0x" + "a1" * 20
ADDRESS_2 = "0x" + "b2" * 20
INVOICE_ID = "ab123456-abcd-abcd-abcd-123456789abc"


class DepositTests(unittest.TestCase):
    def test_send_deposit_qr_and_dedup(self):
        sent = []

        def send(path):
            self.assertTrue(os.path.isfile(path))
            sent.append(path)

        chat = SimpleNamespace(SendFiles=send)
        b = SimpleNamespace(
            cfg={},
            wx=None,
            _send_lock=threading.RLock(),
            _send_reply=Mock(return_value=True),
        )
        job1 = dict(
            account=1,
            currency="USD",
            method="usdt_bsc",
            amount="10.00",
            address=ADDRESS,
            invoiceId=INVOICE_ID,
            text=f"----Bitrefill 充值账单 (账号1)------\n应付金额: 10.00 USDT\n收款地址: {ADDRESS}",
        )
        info1 = dict(chat_name="工作群", content="@机器人 账号-1 充值 10")
        qr = Mock()
        qr.make.return_value.save.side_effect = lambda path: open(path, "wb").close()

        with tempfile.TemporaryDirectory() as profile, patch.object(
            bridge, "_PROFILE_ROOT", profile
        ), patch.dict("sys.modules", qrcode=qr, PIL=Mock()):
            bridge._send_deposit(b, chat, info1, job1)
            qr.make.assert_called_once_with(ADDRESS)
            self.assertFalse(os.path.exists(sent[0]))
            self.assertIn("10.00 USDT", b._send_reply.call_args[0][2])

            # 同一地址不允许重复发送
            with self.assertRaises(bridge.DepositError):
                bridge._send_deposit(b, chat, info1, job1)

            # 账号不匹配被拦截
            job2 = dict(job1, account=2, address=ADDRESS_2)
            with self.assertRaises(bridge.DepositError):
                bridge._send_deposit(b, chat, info1, job2)

            # 账号 2 正常出码
            info2 = dict(chat_name="工作群", content="@机器人 账号-2 充值 10")
            bridge._send_deposit(b, chat, info2, job2)
            self.assertEqual(len(sent), 2)

            # 非法网络 / 零地址 / 非法地址必须拒绝
            for bad in [
                dict(job1, address="0x" + "00" * 20),
                dict(job1, address="not-an-address"),
                dict(job1, method="usdt_erc20", address="0x" + "c3" * 20),
                dict(job1, currency="EUR", address="0x" + "d4" * 20),
            ]:
                with self.assertRaises(bridge.DepositError):
                    bridge._send_deposit(b, chat, info1, bad)
            self.assertEqual(len(sent), 2)


if __name__ == "__main__":
    unittest.main()
