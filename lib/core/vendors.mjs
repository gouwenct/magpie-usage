
export const vendorNames = {
  anthropic: 'Claude', openai: 'OpenAI', google: 'Gemini', zhipu: '智谱',
  xai: 'xAI', deepseek: 'DeepSeek', moonshot: 'Kimi', qwen: 'Qwen', minimax: 'MiniMax',
  github: 'GitHub', aws: 'AWS', cursor: 'Cursor', magpie: 'Magpie'
};
const patterns = [
  ['anthropic', /anthropic|claude/], ['openai', /openai|chatgpt|gpt|codex|^o[134](?:-|$)/],
  ['google', /google|gemini|antigravity|^agy$/], ['zhipu', /zhipu|glm|zcode|bigmodel|^zai$/],
  ['xai', /grok|^xai$/], ['deepseek', /deepseek/], ['moonshot', /kimi|moonshot/],
  ['qwen', /qwen|dashscope|aliyun/], ['minimax', /minimax/], ['github', /copilot|github/],
  ['aws', /bedrock|^aws$/], ['cursor', /cursor/], ['magpie', /magpie/]
];
export function matchVendor(value) {
  const text = String(value || '').toLowerCase();
  return patterns.find(([, re]) => re.test(text))?.[0];
}
export function vendorOf(value) {
  const leaf = String(value || 'unknown').toLowerCase().split('/').at(-1);
  const safe = leaf.replace(/[^a-z0-9_.-]+/g, '-').slice(0, 48);
  return matchVendor(leaf) || (safe && !['__proto__', 'constructor', 'prototype'].includes(safe) ? safe : 'unknown');
}
export function parseProvider(value) {
  const provider = String(value || 'unknown');
  const parts = provider.split('/');
  const leaf = parts.pop();
  return { provider, leaf, via: parts, vendor: leaf === '~keys' ? 'magpie' : vendorOf(leaf), origin: parts.length ? '远端 ' + parts.join('/') : '本机' };
}
export function vendorColor(name) {
  let hash = 0;
  for (const char of name) hash = (Math.imul(hash, 31) + char.codePointAt(0)) >>> 0;
  return 'hsl(' + (hash % 360) + ' 42% 52%)';
}
