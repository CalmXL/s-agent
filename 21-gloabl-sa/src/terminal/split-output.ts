import {
  clearScreenDown,
  createInterface,
  cursorTo,
  moveCursor,
  type Interface,
} from "node:readline";
import { Writable } from "node:stream";

export interface InteractiveTerminal {
  rl: Interface;
  beginPrompt(): void;
  endPrompt(): void;
  restore(): void;
}

export interface TerminalStreams {
  stdin?: NodeJS.ReadStream;
  stdout?: NodeJS.WriteStream;
  stderr?: NodeJS.WriteStream;
}

export function createInteractiveTerminal(
  streams: TerminalStreams = {},
): InteractiveTerminal {
  const stdin = streams.stdin ?? process.stdin;
  const stdout = streams.stdout ?? process.stdout;
  const stderr = streams.stderr ?? process.stderr;
  const originalStdoutWrite = stdout.write.bind(stdout);
  const originalStderrWrite = stderr.write.bind(stderr);

  const rlOutput = new Writable({
    write(chunk, _encoding, callback) {
      originalStdoutWrite(chunk);
      callback();
    },
  });
  Object.defineProperties(rlOutput, {
    isTTY: { get: () => stdout.isTTY },
    columns: { get: () => stdout.columns },
    rows: { get: () => stdout.rows },
  });

  const rl = createInterface({
    input: stdin,
    output: rlOutput as unknown as NodeJS.WriteStream,
  });

  const splitEnabled = Boolean(
    stdout.isTTY && stdin.isTTY && process.env.TERM !== "dumb",
  );

  let active = false;
  let redrawing = false;
  let pending = "";
  let timer: ReturnType<typeof setTimeout> | null = null;

  function flush(): void {
    timer = null;
    if (!pending) return;
    const chunk = pending;
    pending = "";
    const output = chunk.endsWith("\n") ? chunk : `${chunk}\n`;
    if (!active || !splitEnabled) {
      originalStdoutWrite(output);
      return;
    }
    redrawing = true;
    try {
      const cursor = rl.getCursorPos();
      moveCursor(stdout, 0, -cursor.rows);
      cursorTo(stdout, 0);
      clearScreenDown(stdout);
      originalStdoutWrite(output);
      (rl as unknown as { prevRows: number }).prevRows = 0;
      rl.prompt(true);
    } finally {
      redrawing = false;
    }
  }

  function capture(originalWrite: typeof stdout.write): typeof stdout.write {
    return ((
      chunk: any,
      encodingOrCb?: any,
      cb?: any,
    ): boolean => {
      if (!active || redrawing || !splitEnabled) {
        return originalWrite(chunk, encodingOrCb, cb);
      }
      const encoding =
        typeof encodingOrCb === "string"
          ? (encodingOrCb as BufferEncoding)
          : "utf8";
      const text =
        typeof chunk === "string"
          ? chunk
          : Buffer.from(chunk).toString(encoding);
      pending += text;
      const callback =
        typeof encodingOrCb === "function" ? encodingOrCb : cb;
      if (callback) callback();
      if (text.includes("\n") || pending.length > 4096) {
        if (timer) {
          clearTimeout(timer);
          timer = null;
        }
        flush();
      } else if (!timer) {
        timer = setTimeout(flush, 30);
      }
      return true;
    }) as typeof stdout.write;
  }

  if (splitEnabled) {
    stdout.write = capture(originalStdoutWrite);
    stderr.write = capture(originalStderrWrite);
  }

  function beginPrompt(): void {
    active = true;
  }

  function endPrompt(): void {
    active = false;
    if (timer) {
      clearTimeout(timer);
      timer = null;
    }
    if (pending) {
      const chunk = pending;
      pending = "";
      originalStdoutWrite(chunk.endsWith("\n") ? chunk : `${chunk}\n`);
    }
  }

  function restore(): void {
    stdout.write = originalStdoutWrite;
    stderr.write = originalStderrWrite;
    endPrompt();
  }

  return { rl, beginPrompt, endPrompt, restore };
}
