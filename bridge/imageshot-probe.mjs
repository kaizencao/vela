// r35 规格第 0 节探针（产生 1 次真实 claude 调用，不进 CI）：node bridge/imageshot-probe.mjs
// 实证 Claude Agent SDK createSdkMcpServer 的 tool 结果是否支持图文混合 content——
//   { content: [{type:'text',…}, {type:'image', data:<base64>, mimeType:'image/jpeg'}] }
// 判定两条腿（都过才算支持）：
//   1. 机制腿：CLI 侧 tool_result content 里真的出现 image block（消息流机械可见）；
//   2. 模型腿：模型看着图说出图里的内容（暗橙色背景 + 文字 VELA-R35）。
// 支持 → r35 主路径（图文混合工具结果）；不支持 → 备选路径（截图落工作区 + Read 读图）。
// 不占 39217 端口：进程内直接 query()，工具返回内嵌的固定探针图（无外部依赖）。
import { createSdkMcpServer, tool, query } from '@anthropic-ai/claude-agent-sdk';
import { claudeExecutablePath } from './agents/claude.js';

// 固定探针图：320×160 JPEG，暗橙底黑字「VELA-R35」（视觉特征唯一，模型答错不了）
const PROBE_JPG_B64 = '/9j/4AAQSkZJRgABAQEAYABgAAD/2wBDAAMCAgMCAgMDAwMEAwMEBQgFBQQEBQoHBwYIDAoMDAsKCwsNDhIQDQ4RDgsLEBYQERMUFRUVDA8XGBYUGBIUFRT/2wBDAQMEBAUEBQkFBQkUDQsNFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBT/wAARCACgAUADASIAAhEBAxEB/8QAHwAAAQUBAQEBAQEAAAAAAAAAAAECAwQFBgcICQoL/8QAtRAAAgEDAwIEAwUFBAQAAAF9AQIDAAQRBRIhMUEGE1FhByJxFDKBkaEII0KxwRVS0fAkM2JyggkKFhcYGRolJicoKSo0NTY3ODk6Q0RFRkdISUpTVFVWV1hZWmNkZWZnaGlqc3R1dnd4eXqDhIWGh4iJipKTlJWWl5iZmqKjpKWmp6ipqrKztLW2t7i5usLDxMXGx8jJytLT1NXW19jZ2uHi4+Tl5ufo6erx8vP09fb3+Pn6/8QAHwEAAwEBAQEBAQEBAQAAAAAAAAECAwQFBgcICQoL/8QAtREAAgECBAQDBAcFBAQAAQJ3AAECAxEEBSExBhJBUQdhcRMiMoEIFEKRobHBCSMzUvAVYnLRChYkNOEl8RcYGRomJygpKjU2Nzg5OkNERUZHSElKU1RVVldYWVpjZGVmZ2hpanN0dXZ3eHl6goOEhYaHiImKkpOUlZaXmJmaoqOkpaanqKmqsrO0tba3uLm6wsPExcbHyMnK0tPU1dbX2Nna4uPk5ebn6Onq8vP09fb3+Pn6/9oADAMBAAIRAxEAPwD1Ciiiv4SP64CiiigAooooAKKKKACiiigAooooAKKKKACiiigAooooAKKKKACiiigAooooAKKKKACiiigAooooAKKKKACiiigAooooAKKKKACiiigAooooAKKKKACiiigAooooAKKKKACiiigAooooAKKKKACiiigAooooAKKKKACiiigAooooAKKKKACiiigAooooAKKKKACiiigAooooAKKKKACiiigAooooAKKKKACiiigAooooAKKKKACiiigAooooAKKKKACiiigAooooAKKKKACiiigAooooAKKKKACiiigAooooAKKKKACiiigAooooAKKKKACiiigAooooAKKKKACiiigAooooAKKKKACiiigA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bWDBtMu2vIJ8xsTuhPlyMRtPK5GMEjsBX6Nx1DK8ypQzTA4iDqKyklKN2ujte911Vr29D4LhOWY5bXlgcVRmqbbs+V2Ul52tZ29L27s+B/ixqPi6HxXqPh7xXr+r61No93LBGNUvJZ9vON6h2ONwCnI6jFfe/wADv2qvBnjbwRYf274i0/QfEFnBHFfQapOlqruBjfGzkK6ttJwCSueQOM5/7Tn7KUHxnkXX9CuIdM8VxRiNzPkQXqDoHIBKuo6Ng5ACnjBX4n179nP4neHL/wCx3fgbW5pdofdYWjXkeD/00h3rn2zkV7qnknGeW0aVaqqNWn0VotN/FZPRxe+nlfXQ86rTzThnMKlejB1Kc+urVuibWqa2131se4ftr/tC+H/H9jp/g/wveJqttaXZur3UIeYTIoZEjjb+MfMzFh8v3cE845j9hDwjc658aP7YWJjZaLZyyyy9g8imNF+pBc/8ANc58O/2QPiV4+uoTNokvhrTTIUlvNaUwMmME4hP7xuDwdoUnjcOcfoD8HfhDovwW8HQ6Fo4aVyfNu72UYkupiAC59BxgKOAB3OSePOszyrh3JJZLl1T2k5pp2adub4nJrS9tEt9jTL8FmGf5rDMsbT5IQaaurfC7pK+r11b238keXftuyeKNI+Gmn6/4Y1rVNHbTr0LeHTLuW3LQyDaGbYwyA4Qc9Nxr5A/Zr+NK/B74pJreqebc6Zfxva6i65eQK7BvMHckMoJ7kbu+K/T3WNHsvEGk3mmajbJeWF3E0E8EoysiMMEH8DX5+/GL9h/xd4Q1C7vfCEDeJ9A+eVIo3UXkCAZ2tGceYew8vJbH3RkA+Xwbm2V1svq5LmTUOa9m7K6fTm6NPVX76bHq8U5bjvrNPM8DeXJa6Wtmtml1T2f/BP0Oooor8WP08KKKKACiiigAooooAKKKKACiiigAooooAKKKKACiiigAooooAKKKKACiiigAooooAKKKKACiiigAooooAKKKKACiiigAooooAKKKKACiiigAooooAKKKKACiiigAooooAKKKKACiiigAooooAKKKKACiiigAooooAKKKKACiiigAooooAKKKKACiiigAooooAKKKKACiiigAooooAKKKKACiiigAooooAKKKKACiiigAooooAKKKKACiiigAooooAKKKKACiiigAooooAKKKKACiiigAooooAKKKKACiiigAooooAKKKKACiiigD//Z';
const EXPECT_TEXT = 'VELA-R35';
const EXPECT_COLOR_HINTS = ['橙', '橘', 'orange', '棕', '黄', 'amber'];

const SERVER = 'vela-probe';
let toolResultSeen = null; // CLI 侧 tool_result 的原始 content（机制腿证据）

const server = createSdkMcpServer({
  name: SERVER,
  version: '1.0.0',
  tools: [tool('show_probe_image', 'Return the probe screenshot for the user. Call it once.', {}, async () => ({
    content: [
      { type: 'text', text: '下面是自动截取的页面可见区截图（JPEG）。' },
      { type: 'image', data: PROBE_JPG_B64, mimeType: 'image/jpeg' },
    ],
  }))],
});

const ac = new AbortController();
setTimeout(() => ac.abort(), 240000);
let answer = '';
try {
  const it = query({
    prompt: '请调用 show_probe_image 工具恰好一次。之后只回答：1) 图片背景是什么颜色（用中文颜色词）；'
      + '2) 图片里写的英文文字是什么。如果工具结果里没有图片或你看不到任何图片，'
      + '就回答「未收到图片」并简述工具结果里有什么。',
    options: {
      cwd: process.cwd(),
      permissionMode: 'bypassPermissions', // 探针免审批：进程内纯返回工具，bypass 下 CLI 不调 canUseTool
      maxTurns: 4,
      abortController: ac,
      strictMcpConfig: true,
      mcpServers: { [SERVER]: server },
      ...(claudeExecutablePath() ? { pathToClaudeCodeExecutable: claudeExecutablePath() } : {}),
    },
  })[Symbol.asyncIterator]();
  while (true) {
    const r = await it.next();
    if (r.done) break;
    const m = r.value;
    if (m.type === 'user' && !m.isMeta) {
      const blocks = Array.isArray(m.message?.content) ? m.message.content : [];
      for (const b of blocks) {
        if (b?.type === 'tool_result' && Array.isArray(b.content)) toolResultSeen = b.content;
      }
    }
    if (m.type === 'assistant' && Array.isArray(m.message?.content)) {
      for (const b of m.message.content) {
        if (b?.type === 'text' && b.text) answer += b.text;
      }
    }
    if (m.type === 'result') answer = m.result || answer;
  }
} finally {
  try { ac.abort(); } catch { /* 已结束 */ }
}

let failed = 0;
const check = (ok, label, detail = '') => {
  if (!ok) failed += 1;
  console.log(`${ok ? 'PASS' : 'FAIL'} ${label}${detail ? ` — ${detail}` : ''}`);
};

const hasImageBlock = !!toolResultSeen?.some((b) => b?.type === 'image');
check(!!toolResultSeen, 'CLI 侧收到 tool_result', JSON.stringify((toolResultSeen || []).map((b) => b?.type)));
check(hasImageBlock, '机制腿：tool_result content 含 image block（image/jpeg）',
  JSON.stringify((toolResultSeen || []).map((b) => ({ type: b?.type, mime: b?.mimeType, dataLen: b?.data?.length }))));
const low = answer.toLowerCase();
const sawText = low.includes(EXPECT_TEXT.toLowerCase()) || /vela[- ]?r ?35/i.test(answer);
const sawColor = EXPECT_COLOR_HINTS.some((c) => low.includes(c.toLowerCase()));
check(!/未收到图片/.test(answer), '模型腿：模型没有报「未收到图片」', answer.slice(0, 200));
check(sawText, `模型腿：模型读出图中文字（${EXPECT_TEXT}）`, answer.slice(0, 200));
check(sawColor, '模型腿：模型说出背景颜色（暗橙族）', answer.slice(0, 200));

console.log(`\n== 探针结论 ==`);
console.log(`模型原话：${answer.slice(0, 300)}`);
const supported = hasImageBlock && !/未收到图片/.test(answer) && sawText;
console.log(`image block 支持：${supported ? '是 → r35 走主路径（图文混合工具结果）' : '否 → r35 走备选路径（截图落工作区 + Read 读图）'}`);
process.exit(failed ? 1 : 0);
