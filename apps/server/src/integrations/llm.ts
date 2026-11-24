/**
 * OpenRouter (OpenAI-compatible) chat completions. Used for the short "gist"
 * of a conversation and to compress the pre-meeting brief. Everything works
 * without it: callers fall back to deterministic text.
 */
export interface LlmOptions {
  apiKey: string;
  model: string;
  fetchImpl?: typeof fetch;
}

export class Llm {
  private readonly f: typeof fetch;
  constructor(private readonly o: LlmOptions) {
    this.f = o.fetchImpl ?? fetch;
  }

  async complete(system: string, user: string, maxTokens = 300): Promise<string | null> {
    const res = await this.f('https://openrouter.ai/api/v1/chat/completions', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${this.o.apiKey}`,
        'Content-Type': 'application/json',
        'X-Title': 'EYELINE',
      },
      body: JSON.stringify({
        model: this.o.model,
        max_tokens: maxTokens,
        temperature: 0.2,
        messages: [
          { role: 'system', content: system },
          { role: 'user', content: user },
        ],
      }),
    });
    if (!res.ok) return null;
    const j = (await res.json()) as { choices?: { message?: { content?: string } }[] };
    return j.choices?.[0]?.message?.content?.trim() ?? null;
  }

  /** 2-3 bullet gist of a conversation transcript, from the wearer's point of view. */
  async gist(transcript: string): Promise<string[] | null> {
    const out = await this.complete(
      'You summarise a conversation for the person wearing smart glasses ("you"). ' +
        'Return 2-3 bullets, each under 90 characters, plain text, starting with "- ". ' +
        'Only state what was actually said. No advice, no financial recommendations.',
      transcript.slice(-12_000),
    );
    if (!out) return null;
    const bullets = out
      .split('\n')
      .map((l) => l.replace(/^[-*•]\s*/, '').trim())
      .filter((l) => l.length > 0)
      .slice(0, 3);
    return bullets.length ? bullets : null;
  }
}
