import { maskValues } from '../secrets/mask.js';
import type { SessionUpdateParams } from './connection.js';

interface TextChunk extends SessionUpdateParams {
  update: { sessionUpdate: string; content: { type: 'text'; text: string }; [key: string]: unknown };
}

function isTextChunk(params: SessionUpdateParams): params is TextChunk {
  const content = params.update.content as { type?: unknown; text?: unknown } | undefined;
  return params.update.sessionUpdate.endsWith('_chunk') && content?.type === 'text' && typeof content.text === 'string';
}

function withText(chunk: TextChunk, text: string): TextChunk {
  return { ...chunk, update: { ...chunk.update, content: { ...chunk.update.content, text } } };
}

/** Masks secret values in everything a harness sends, including a value streamed across several text chunks. */
export class SecretMask {
  private readonly secrets: readonly string[];
  private held: TextChunk | null = null;

  constructor(secrets: readonly string[]) {
    this.secrets = secrets.filter((secret) => secret.length > 0);
  }

  text(text: string): string {
    return maskValues(text, this.secrets);
  }

  message<T>(value: T): T {
    if (this.secrets.length === 0) return value;
    return this.deep(value) as T;
  }

  /** The updates now safe to deliver; a text ending that could begin a secret is held for the next chunk. */
  update(params: SessionUpdateParams): SessionUpdateParams[] {
    if (this.secrets.length === 0) return [params];
    if (!isTextChunk(params)) return [...this.flush(), this.message(params)];
    const continues = this.held?.sessionId === params.sessionId && this.held.update.sessionUpdate === params.update.sessionUpdate && this.held.update.messageId === params.update.messageId;
    const before = continues ? [] : this.flush();
    const text = this.text((this.held?.update.content.text ?? '') + params.update.content.text);
    const keep = this.secretStartLength(text);
    this.held = keep > 0 ? withText(params, text.slice(text.length - keep)) : null;
    const ready = text.slice(0, text.length - keep);
    return ready || keep === 0 ? [...before, this.message(withText(params, ready))] : before;
  }

  flush(): SessionUpdateParams[] {
    const held = this.held;
    this.held = null;
    return held ? [held] : [];
  }

  private secretStartLength(text: string): number {
    let longest = 0;
    for (const secret of this.secrets) {
      for (let length = Math.min(secret.length - 1, text.length); length > longest; length--) {
        if (text.endsWith(secret.slice(0, length))) longest = length;
      }
    }
    return longest;
  }

  private deep(value: unknown): unknown {
    if (typeof value === 'string') return this.text(value);
    if (Array.isArray(value)) return value.map((item) => this.deep(item));
    if (value !== null && typeof value === 'object') {
      return Object.fromEntries(Object.entries(value).map(([key, item]) => [this.text(key), this.deep(item)]));
    }
    return value;
  }
}
