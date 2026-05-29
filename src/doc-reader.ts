import type { FeishuBot } from './feishu.js';

export type CloudDocument = {
  url: string;
  type: 'docx' | 'wiki' | 'unknown';
  token: string;
  title?: string;
  content: string;
};

const FEISHU_URL_RE = /https?:\/\/[^\s)>\]"]+/g;

export function extractFeishuDocRefs(text: string): Array<{ url: string; type: 'docx' | 'wiki' | 'unknown'; token: string }> {
  const refs = new Map<string, { url: string; type: 'docx' | 'wiki' | 'unknown'; token: string }>();
  for (const match of text.matchAll(FEISHU_URL_RE)) {
    const url = match[0];
    const parsed = parseDocUrl(url);
    if (parsed) refs.set(`${parsed.type}:${parsed.token}`, { ...parsed, url });
  }
  return [...refs.values()];
}

export async function readFeishuDocuments(bot: FeishuBot, text: string): Promise<CloudDocument[]> {
  const refs = extractFeishuDocRefs(text);
  const docs: CloudDocument[] = [];
  for (const ref of refs) {
    try {
      if (ref.type === 'docx') {
        const doc = await bot.readDocxRawContent(ref.token);
        docs.push({ ...ref, title: doc.title, content: doc.content });
        continue;
      }
      if (ref.type === 'wiki') {
        const node = await bot.resolveWikiNode(ref.token);
        if (node.objType === 'docx' && node.objToken) {
          const doc = await bot.readDocxRawContent(node.objToken);
          docs.push({ ...ref, title: node.title ?? doc.title, content: doc.content });
        } else {
          docs.push({
            ...ref,
            title: node.title,
            content: `暂不支持读取此 wiki 节点类型：${node.objType ?? 'unknown'}。`,
          });
        }
      }
    } catch (error) {
      docs.push({
        ...ref,
        content: `读取失败：${error instanceof Error ? error.message : String(error)}`,
      });
    }
  }
  return docs;
}

export async function resolveWritableDocx(
  bot: FeishuBot,
  text: string,
): Promise<{ url: string; documentId: string; title?: string } | undefined> {
  const ref = extractFeishuDocRefs(text)[0];
  if (!ref) return undefined;
  if (ref.type === 'docx') {
    const doc = await bot.readDocxRawContent(ref.token);
    return { url: ref.url, documentId: ref.token, title: doc.title };
  }
  if (ref.type === 'wiki') {
    const node = await bot.resolveWikiNode(ref.token);
    if (node.objType !== 'docx' || !node.objToken) {
      throw new Error(`暂不支持写入此 wiki 节点类型：${node.objType ?? 'unknown'}`);
    }
    return { url: ref.url, documentId: node.objToken, title: node.title };
  }
  throw new Error('暂不支持旧版 /docs/ 文档链接写入，请使用 /docx/ 或 /wiki/ 链接。');
}

function parseDocUrl(url: string): { type: 'docx' | 'wiki' | 'unknown'; token: string } | undefined {
  const patterns: Array<{ type: 'docx' | 'wiki' | 'unknown'; re: RegExp }> = [
    { type: 'docx', re: /\/docx\/([A-Za-z0-9]+)/ },
    { type: 'wiki', re: /\/wiki\/([A-Za-z0-9]+)/ },
    { type: 'unknown', re: /\/docs\/([A-Za-z0-9]+)/ },
  ];
  for (const pattern of patterns) {
    const match = url.match(pattern.re);
    if (match?.[1]) return { type: pattern.type, token: match[1] };
  }
  return undefined;
}
