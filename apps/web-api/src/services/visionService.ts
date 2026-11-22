export type VisionProviderResult = {
  /**
   * True only when the model was reachable AND returned a parseable verdict. Every other
   * outcome — unconfigured, network failure, non-JSON reply — leaves the helmet fields at
   * their defaults, which must not be read as "no violation".
   */
  ok: boolean;
  human?: boolean;
  ridingVehicle?: boolean;
  helmet?: boolean;
  violation?: boolean;
  confidence?: number;
  analysis?: string;
  debug?: {
    configured: boolean;
    apiUrl: string;
    model: string;
    tokenConfigured: boolean;
  };
};

type ChatContentPart =
  | { type: 'text'; text: string }
  | { type: 'image_url'; image_url: { url: string } };

type ChatCompletionsPayload = {
  model: string;
  messages: Array<{ role: 'user'; content: ChatContentPart[] }>;
};

const PROMPT = 'These are sample frames from a video clip that a local YOLO model already flagged '
  + 'as containing a person riding a vehicle (motorcycle, bicycle, car, bus, or truck). Reason across '
  + 'all frames about whether the rider is wearing a helmet. Respond with JSON only (no markdown, no '
  + 'commentary), matching exactly this shape: '
  + '{"human": boolean, "ridingVehicle": boolean, "helmet": boolean, "violation": boolean, '
  + '"confidence": number between 0 and 1, "analysis": string}. "violation" is true only when a rider '
  + 'is clearly on a vehicle without a helmet.';

function extractJson(content: string): Record<string, unknown> | null {
  const fenced = content.match(/```(?:json)?\s*([\s\S]*?)```/i);
  const candidate = fenced ? fenced[1] : content;
  const match = candidate.match(/\{[\s\S]*\}/);
  if (!match) return null;

  try {
    return JSON.parse(match[0]);
  } catch {
    return null;
  }
}

// A locally hosted model on consumer hardware can take a long time over several images,
// so this is generous — but it must exist. Without it a stalled provider holds the HTTP
// request open forever, and the phone just sits on the progress spinner.
const DEFAULT_TIMEOUT_MS = 180_000;

export class VisionService {
  // Read per call rather than in field initialisers. Field initialisers run when this
  // module is first imported, which can be before .env has been loaded, and would then
  // cache empty strings for the lifetime of the process — indistinguishable from the
  // provider genuinely not being configured.
  private get apiUrl(): string {
    return process.env.VISION_API_URL ?? '';
  }

  private get token(): string {
    return process.env.VISION_API_TOKEN ?? '';
  }

  private get model(): string {
    return process.env.VISION_API_MODEL ?? 'Qwen/Qwen2.5-VL-72B-Instruct';
  }

  private get timeoutMs(): number {
    return Number(process.env.VISION_TIMEOUT_MS) || DEFAULT_TIMEOUT_MS;
  }

  async inspectFrames(frames: Buffer[]): Promise<VisionProviderResult> {
    const debug = {
      configured: Boolean(this.apiUrl),
      apiUrl: this.apiUrl,
      model: this.model,
      tokenConfigured: Boolean(this.token),
    };

    if (!this.apiUrl) {
      return {
        ok: false,
        human: false,
        ridingVehicle: false,
        helmet: false,
        violation: false,
        confidence: 0,
        analysis: 'Vision API is not configured, so no helmet check was performed.',
        debug,
      };
    }

    const payload: ChatCompletionsPayload = {
      model: this.model,
      messages: [
        {
          role: 'user',
          content: [
            { type: 'text', text: PROMPT },
            ...frames.map((frame): ChatContentPart => ({
              type: 'image_url',
              image_url: { url: `data:image/jpeg;base64,${frame.toString('base64')}` },
            })),
          ],
        },
      ],
    };

    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
    };

    if (this.token) {
      headers.Authorization = `Bearer ${this.token}`;
    }

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);

    try {
      const response = await fetch(this.apiUrl, {
        method: 'POST',
        headers,
        body: JSON.stringify(payload),
        signal: controller.signal,
      });

      if (!response.ok) {
        const body = await response.text();
        throw new Error(`Vision API returned ${response.status}: ${body.slice(0, 500)}`);
      }

      const data = await response.json() as any;
      const content = String(data?.choices?.[0]?.message?.content ?? '');
      const parsed = extractJson(content);

      if (!parsed) {
        return {
          ok: false,
          human: false,
          ridingVehicle: false,
          helmet: false,
          violation: false,
          confidence: 0,
          analysis: `Vision API response was not valid JSON: ${content.slice(0, 300)}`,
          debug,
        };
      }

      return {
        ok: true,
        human: Boolean(parsed.human ?? false),
        ridingVehicle: Boolean(parsed.ridingVehicle ?? false),
        helmet: Boolean(parsed.helmet ?? false),
        violation: Boolean(parsed.violation ?? false),
        confidence: Number(parsed.confidence ?? 0),
        analysis: String(parsed.analysis ?? 'Vision API returned a JSON answer.'),
        debug,
      };
    } catch (error) {
      const timedOut = error instanceof Error && error.name === 'AbortError';
      return {
        ok: false,
        human: false,
        ridingVehicle: false,
        helmet: false,
        violation: false,
        confidence: 0,
        analysis: timedOut
          ? `Vision model did not answer within ${Math.round(this.timeoutMs / 1000)}s. `
            + 'A local model may need a smaller model, fewer frames, or a longer VISION_TIMEOUT_MS.'
          : `Vision API call failed: ${error instanceof Error ? error.message : 'unknown error'}`,
        debug,
      };
    } finally {
      clearTimeout(timer);
    }
  }
}
