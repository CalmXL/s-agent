import type { CommandHandler } from "./index.js";

export const ragCommands: CommandHandler[] = [
  (cmd, ctx) => {
    if (cmd !== "/rag" && cmd !== "rag") return false;
    const vs = ctx.vectorStore;
    if (!vs) {
      console.log("\n[知识库] RAG 未启用（可在 super-agent.config.json 中开启 rag.enabled）\n");
      return true;
    }
    console.log(`\n[知识库] ${vs.size()} 个片段`);
    const sources = vs.sources();
    if (sources.length > 0) console.log(`  来源: ${sources.join(", ")}`);
    console.log("");
    return true;
  },

  (cmd, ctx) => {
    if (!cmd.startsWith("ingest ")) return false;
    const ragIngestTool = ctx.registry
      .getActiveTools()
      .find((t) => t.name === "rag_ingest");
    if (!ragIngestTool) {
      console.log("\n[导入] RAG 未启用或当前角色无权使用 rag_ingest\n");
      return true;
    }
    const path = cmd.slice("ingest ".length).trim();
    console.log(`\n[导入] 正在处理 ${path}...`);
    ragIngestTool.execute!({ path }).then((result: any) => {
      console.log(`  ${result}\n`);
      ctx.ask();
    });
    return "async";
  },
];
