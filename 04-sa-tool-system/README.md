# Tool 到底是什么？

1. 一段描述: 告诉模型 "这个工具干什么、什么时候该用"
2. 一份参数 Schema: 告诉模型"调用时需要传什么参数、什么类型"
3. 一个执行函数: 真正干活的代码

```ts
interface ToolDefinition {
  name: string;
  description: string; // 给模型看的描述
  parameters: Record<string, unknown>; // JSON Schema
  execute: (input: any) => Promise<unknown>;

  // 元数据——给 Agent Loop 做决策用
  isConcurrencySafe?: boolean; // 能否并行
  isReadOnly?: boolean; // 是否只读
  maxResultChars?: number; // 结果最大长度
}
```
