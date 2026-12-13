import test from 'node:test';
import assert from 'node:assert/strict';
import { CommandEngine } from './commands.mjs';
import { BitrefillClient } from './bitrefill-client.mjs';

function makeMockClient(account, email, addrPrefix) {
  let seq = 0;
  return {
    isConfigured: () => true,
    calls: [],
    async createDepositInvoice(params) {
      this.calls.push(params);
      seq += 1;
      const addr = `0x${addrPrefix.repeat(19)}${String(seq).padStart(2, '0')}`;
      return {
        invoiceId: `ab123456-abcd-abcd-abcd-1234567890${String(seq).padStart(2, '0')}`,
        email,
        currency: 'USD',
        method: 'usdt_bsc',
        payCurrency: 'USDT',
        amountRequested: params.amount,
        usdtAmount: Number(params.amount).toFixed(2),
        rawUsdtAmount: Number(params.amount).toFixed(6),
        priceUsd: params.amount,
        address: addr,
        expiresAt: '2026-12-13T19:41:30.867Z',
        expirationMinutes: 240,
        status: 'unpaid',
      };
    },
  };
}

function makeEngine(opts = {}) {
  const c1 = opts.c1 ?? makeMockClient(1, 'one@example.com', 'a1');
  const c2 = opts.c2 ?? makeMockClient(2, 'two@example.com', 'b2');
  const exitChecks = [];
  const engine = new CommandEngine({
    db: { listTodos: () => [] },
    config: {
      allowedGroups: ['工作群'],
      requireAtInGroup: true,
      wechat: { botName: '机器人' },
      bitrefill: {
        buyAllowedGroups: ['工作群'],
        buyAdmins: ['owner'],
        proxy: 'http://127.0.0.1:17891',
        proxy2: 'http://127.0.0.1:17892',
      },
    },
    bitrefillClients: { 1: c1, 2: c2 },
    checkExits: async (p1, p2) => {
      exitChecks.push([p1, p2]);
      if (opts.failExits) throw new Error('两个代理的出口 IP 相同');
      return ['1.1.1.1', '2.2.2.2'];
    },
  });
  return { engine, c1, c2, exitChecks };
}

test('按指定账号调用官方 API 创建 USD / BSC USDT 充值单', async () => {
  const { engine, c1, c2, exitChecks } = makeEngine();
  const ask = (text, extra = {}) =>
    engine.handleMessageEx({
      text,
      chatId: '工作群',
      isGroup: true,
      senderId: 'owner',
      depositBridge: true,
      ...extra,
    });

  const r1 = await ask('@机器人 账号-1 充值 10');
  assert.equal(r1.deposit.account, 1);
  assert.equal(r1.deposit.currency, 'USD');
  assert.equal(r1.deposit.method, 'usdt_bsc');
  assert.equal(r1.deposit.amount, '10.00');
  assert.match(r1.deposit.address, /^0x[a-f0-9]{40}$/i);
  assert.match(r1.deposit.text, /应付金额: 10\.00 USDT/);
  assert.match(r1.deposit.text, /one@example\.com/);
  assert.equal(c1.calls.length, 1);

  const r2 = await ask('@机器人\u2005账号-2 充值 12.35USDT');
  assert.equal(r2.deposit.account, 2);
  assert.equal(r2.deposit.amount, '12.35');
  assert.match(r2.deposit.text, /two@example\.com/);
  assert.equal(c2.calls.length, 1);
  assert.equal(exitChecks.length, 2);

  // 同账号 60 秒内重复请求被冷却拦截
  const dup = await ask('@机器人 账号-1 充值 10');
  assert.equal(dup.deposit, undefined);
  assert.match(dup.reply, /刚刚已创建过充值单/);
});

test('非店主、错群、未提及、私聊、旧客户端及双代理失败不能触发充值', async () => {
  const { engine } = makeEngine();
  const ask = (text, extra = {}) =>
    engine.handleMessageEx({
      text,
      chatId: '工作群',
      isGroup: true,
      senderId: 'owner',
      depositBridge: true,
      ...extra,
    });
  for (const opt of [{ senderId: 'other' }, { chatId: '其他群' }, { isGroup: false }, { depositBridge: false }]) {
    assert.equal((await ask('@机器人 账号-2 充值 10', opt)).deposit, undefined);
  }
  for (const text of ['账号-1 充值 10', '@其他人 账号-2 充值 10', '@机器人 充值 10', '@机器人 账号-3 充值 10']) {
    assert.equal((await ask(text)).deposit, undefined);
  }

  const badProxy = makeEngine({ failExits: true });
  const rBad = await badProxy.engine.handleMessageEx({
    text: '@机器人 账号-1 充值 10',
    chatId: '工作群',
    isGroup: true,
    senderId: 'owner',
    depositBridge: true,
  });
  assert.equal(rBad.deposit, undefined);
  assert.match(rBad.reply, /双代理检测未通过/);
});

test('拒绝额外参数、负数、精度错误与超额', async () => {
  const { engine } = makeEngine();
  for (const s of ['0', '-1', '10.011', '10 ETH', '10\n充值 20', '2001', '1e2']) {
    const r = await engine.handleMessageEx({
      text: '@机器人 账号-1 充值 ' + s,
      chatId: '工作群',
      isGroup: true,
      senderId: 'owner',
      depositBridge: true,
    });
    assert.equal(r.deposit, undefined);
  }
});

test('BitrefillClient.createDepositInvoice 严格解析并校验官方响应', async () => {
  const client = new BitrefillClient({ apiKey: 'k1' });
  client._request = async (ep, opts) => {
    assert.equal(ep, '/accounts/deposit');
    assert.equal(opts.method, 'POST');
    assert.deepEqual(opts.body, { currency: 'USD', payment_method: 'usdt_bsc', amount: 10 });
    return {
      data: {
        id: '642a62bb-49b9-42e2-9f95-968b4fea9d4f',
        user: { email: 'demo@example.com' },
        payment: {
          method: 'usdt_bsc',
          address: '0x2dd7080e659b44fB7b02fABBF1000b20d0AfFC58',
          currency: 'USDT',
          amount: '10.000000',
          price_usd: 10.01,
          expires_at: '2026-12-13T19:41:30.867Z',
          expiration_minutes: 240,
          status: 'unpaid',
        },
      },
    };
  };
  const dep = await client.createDepositInvoice({ currency: 'USD', paymentMethod: 'usdt_bsc', amount: 10 });
  assert.equal(dep.usdtAmount, '10.00');
  assert.equal(dep.address, '0x2dd7080e659b44fB7b02fABBF1000b20d0AfFC58');
  assert.equal(dep.email, 'demo@example.com');

  // 非法网络或零地址必须被拦截
  client._request = async () => ({
    data: {
      id: 'id-bad',
      payment: { method: 'usdt_erc20', address: '0x' + '11'.repeat(20), currency: 'USDT', amount: '10.000000', status: 'unpaid' },
    },
  });
  await assert.rejects(() => client.createDepositInvoice({ amount: 10 }), /网络或币种校验未通过/);

  client._request = async () => ({
    data: {
      id: 'id-zero',
      payment: { method: 'usdt_bsc', address: '0x' + '00'.repeat(20), currency: 'USDT', amount: '10.000000', status: 'unpaid' },
    },
  });
  await assert.rejects(() => client.createDepositInvoice({ amount: 10 }), /收款地址无效/);
});
