import test from 'node:test';
import assert from 'node:assert/strict';
import {CommandEngine} from './commands.mjs';

const engine = new CommandEngine({
  db: {listTodos: () => []},
  config: {
    allowedGroups: ['工作群'], requireAtInGroup: true, wechat: {botName: '机器人'},
    bitrefill: {buyAllowedGroups: ['工作群'], buyAdmins: ['owner']},
  },
});
const ask = (text, extra={}) => engine.handleMessageEx({
  text, chatId:'工作群', isGroup:true, senderId:'owner', depositBridge:true, ...extra
});
test('按指定账号充值 USD 和 BSC USDT', async () => {
  for (const [text,amount,account] of [['@机器人 账号-1 充值 10','10.00',1],['@机器人\u2005账号-2 充值 12.35USDT','12.35',2]]) {
    assert.deepEqual((await ask(text)).deposit, {account, currency:'USD', method:'usdt_bsc', amount});
  }
});
test('非店主、错群、未提及、私聊及旧客户端不能触发充值', async () => {
  for (const opt of [{senderId:'other'},{chatId:'其他群'},{isGroup:false},{depositBridge:false}])
    assert.equal((await ask('@机器人 账号-2 充值 10', opt)).deposit, undefined);
  for (const text of ['账号-1 充值 10','@其他人 账号-2 充值 10','@机器人 充值 10','@机器人 账号-3 充值 10']) assert.equal((await ask(text)).deposit,undefined);
});
test('拒绝额外参数、负数、精度错误与超额', async () => {
  for (const s of ['0','-1','10.011','10 ETH','10\n充值 20','2001','1e2'])
    assert.equal((await ask('@机器人 账号-1 充值 '+s)).deposit,undefined);
});
