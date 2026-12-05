# Microcompact + LLM 压缩摘要

- Compaction(紧凑化) 不改对话结构，只缩小内容。
- Summarization(摘要化) 用 LLM 生成摘要替换整段对话，原始的这段对话内容会丢失。

我们的原则是 先 Compaction 后 Summariztion 。

## 上下文里什么最占空间

上下文里三类内容：

- System Prompt(身份、规则、工具定义)
- 对话历史（用户消息 + 模型回复）
- 工具调用记录 （调用参数 + 返回结果）

能压缩的是 对话历史 + 工具调用记录。
因为System Prompt 不能压——压了模型就不知道自己是谁了、指令也给忘了。
