export interface Chunk {
  id: string;
  text: string;
  source: string; // 来源文件
  index: number; // 在文档中的位置
  tokenEstimate: number;
}

const TARGET_TOKENS = 256;
const CHARS_PER_TOKEN = 4;
const TARGET_CHARS = TARGET_TOKENS * CHARS_PER_TOKEN;

export function chunkDocument(source: string, text: string): Chunk[] {
  const paragraphs = text.split(/(?:\r?\n){2,}/);
  const chunks: Chunk[] = [];
  let current = "";
  let idx = 0;

  for (const para of paragraphs) {
    const trimmed = para.trim();
    if (!trimmed) continue;

    // 当遇到 Markdown 标题（# 或 ##）且当前已有内容时，作为自然的切分边界开启新 chunk
    const isHeading = /^#{1,3}\s/.test(trimmed);

    if (
      (isHeading && current.length > 50) ||
      (current.length + trimmed.length + 2 > TARGET_CHARS && current.length > 0)
    ) {
      chunks.push(makeChunk(source, current.trim(), idx++));
      current = "";
    }

    // 单个段落就超过目标大小，按句子切分
    if (trimmed.length > TARGET_CHARS) {
      // ... 按句子边界（句号、问号、感叹号）继续切分
    } else {
      current += (current ? "\n\n" : "") + trimmed;
    }
  }

  if (current.trim()) {
    chunks.push(makeChunk(source, current.trim(), idx++));
  }

  return chunks;
}

function makeChunk(source: string, text: string, index: number): Chunk {
  return {
    id: `${source}#${index}`,
    text,
    source,
    index,
    tokenEstimate: Math.ceil(text.length / CHARS_PER_TOKEN),
  };
}
