/**
 * scripts/check-local.mjs — 本机模型服务体检（排查"为什么本地后端不可用"）。
 *
 * 用法：
 *   node scripts/check-local.mjs                                  # 自动探测 11434 / 8888 / 1234 / 8000 / 8080
 *   node scripts/check-local.mjs http://127.0.0.1:8888            # 只测指定地址
 *   node scripts/check-local.mjs http://127.0.0.1:8888 sk-unsloth-xxx   # 带 API Key
 *
 * 它做三件事：找到服务 → 列出模型 → 发一条最小对话验证鉴权与流式输出，
 * 最后打印可以直接照抄的设置项。扩展页面本身不受 CORS 限制（有 host 权限），
 * 所以这个脚本能通，扩展通常也能通；只剩下服务端的 Origin 白名单需要单独确认。
 */

import { discoverLocalEndpoint, probeLocal, streamChat } from '../lib/providers.js';

const [argBaseUrl, argApiKey = ''] = process.argv.slice(2);
const apiKey = argApiKey.trim();

function line() {
  console.log('─'.repeat(58));
}

function fail(message, error) {
  console.error(`\n✗ ${message}`);
  if (error?.friendly) console.error(`  ${error.friendly}`);
  if (error?.hint) console.error(`  提示：${error.hint}`);
  if (error?.detail) console.error(`  详情：${error.detail}`);
  process.exitCode = 1;
}

async function main() {
  line();
  console.log('Summarize It · 本地模型服务体检');
  line();

  let endpoint;
  const startedAt = Date.now();

  if (argBaseUrl) {
    console.log(`探测指定地址：${argBaseUrl}`);
    try {
      const probe = await probeLocal(argBaseUrl, { apiKey, timeoutMs: 5000 });
      endpoint = { ...probe, label: '手动指定' };
    } catch (error) {
      fail('这个地址没有可用的模型服务。', error);
      return;
    }
  } else {
    console.log('自动探测端口：11434 (Ollama) / 8888 (Unsloth Studio) / 1234 (LM Studio) / 8000 (vLLM) / 8080');
    try {
      endpoint = await discoverLocalEndpoint({ apiKey });
    } catch (error) {
      fail('没有探测到可用的本地模型服务。', error);
      return;
    }
  }

  console.log(`✓ 服务可达：${endpoint.baseUrl}（${endpoint.label}，协议 ${endpoint.mode}）`);

  const models = endpoint.models || [];
  if (models.length === 0) {
    fail('服务可达，但没有返回模型列表。', {
      friendly: '请先在本地服务里加载/下载一个模型。',
      hint: '也可以到设置页手动填写模型 ID。',
    });
    return;
  }
  console.log(`✓ 可用模型 ${models.length} 个，前几个：`);
  for (const model of models.slice(0, 6)) console.log(`   · ${model}`);

  const model = models[0];
  console.log(`\n用 ${model} 发一条最小对话（流式）…`);
  const chatStart = Date.now();
  let deltas = 0;
  let reasoning = 0;
  let text = '';
  try {
    const result = await streamChat({
      kind: endpoint.mode,
      baseUrl: endpoint.baseUrl,
      model,
      apiKey,
      messages: [{ role: 'user', content: '用一句话回答：2+2 等于几？' }],
      temperature: 0,
      stream: true,
      onDelta: (payload) => {
        if (payload.reasoning) reasoning += 1;
        else deltas += 1;
      },
    });
    text = result.text;
  } catch (error) {
    fail('服务可以列出模型，但补全请求失败。', error);
    return;
  }

  console.log(`✓ 补全成功：${Date.now() - chatStart} ms，${deltas} 个增量块${reasoning ? `（另有 ${reasoning} 个思考块，不进入正文）` : ''}`);
  console.log(`  回复：${String(text).replace(/\s+/g, ' ').slice(0, 120)}`);

  line();
  console.log(`总共耗时 ${Date.now() - startedAt} ms`);
  console.log('\n在扩展设置页（本地模型）中照此填写：');
  console.log(
    JSON.stringify(
      {
        baseUrl: endpoint.baseUrl,
        mode: endpoint.mode,
        model,
        apiKey: apiKey || '<服务端未开启鉴权时可留空>',
      },
      null,
      2,
    ),
  );
  console.log('\n或者什么都不填：扩展会在默认地址不可用时自动探测这些端口并选中已加载的模型。');
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
