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
  /**
   * People sharing one two-wheeler, as judged across all the frames. Undefined when the
   * model was not reached or gave no usable number — never silently 0, which would read as
   * "an empty bike" and could clear an overloaded one.
   */
  personCount?: number;
  /**
   * The two-wheeler's licence plate as read off the frames, or null when it could not be
   * read cleanly. Never a partial or inferred plate: a single wrong character names a
   * different vehicle, so an unreadable plate must stay unreadable rather than become a
   * plausible guess.
   */
  plate?: string | null;
  confidence?: number;
  analysis?: string;
  debug?: {
    configured: boolean;
    apiUrl: string;
    model: string;
    tokenConfigured: boolean;
    /**
     * What the model offered as a plate when parsePlate threw it away. Present only on a
     * rejection, and it is the one way to tell "the model saw no plate" apart from "the
     * model guessed and we refused it" — which is the difference between needing better
     * frames and needing a better prompt.
     */
    plateRejected?: string;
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
  + 'as containing a person riding a vehicle (motorcycle, bicycle, car, bus, or truck). The frames are '
  + 'from one clip, so the same vehicle usually appears in several of them. Reason across all frames '
  + 'about three things: whether the rider is wearing a helmet, how many people are riding on a '
  + 'single two-wheeler, and what the vehicle\'s licence plate reads. '
  + 'Respond with JSON only (no markdown, no commentary), matching exactly this '
  + 'shape: {"human": boolean, "ridingVehicle": boolean, "helmet": boolean, "personCount": integer, '
  + '"plate": string or null, "violation": boolean, "confidence": number between 0 and 1, '
  + '"analysis": string}. '
  + '"helmet" is true only if every rider you can see is wearing one. '
  + '"personCount" is the largest number of people you can see on one two-wheeler in any single frame '
  + '— count the same riders once, not once per frame, and do not count pedestrians or people on other '
  + 'vehicles. Use 0 if no two-wheeler is present. '
  + '"plate" is the licence plate of the vehicle the rider is on, transcribed exactly as the '
  + 'characters appear, and nothing else — no quotes, no trailing notes, no confidence figure. '
  + 'Use the clearest frame; a plate often becomes legible in only one of them. '
  + 'Use null — not a partial string — if no plate is visible, if it is too small or blurred to read, '
  + 'or if you can make out only some of the characters. Do not infer missing characters from the '
  + 'plate format, the region, or what would look plausible: a plate with one character wrong '
  + 'identifies somebody else\'s vehicle, which is worse than reporting none. '
  + 'The "plate" field and "analysis" must agree. If you state a plate anywhere in "analysis", that '
  + 'same plate belongs in "plate" — a plate legible enough to write in a sentence is legible enough '
  + 'for the field, and setting the field to null while describing the plate in prose gives a reader '
  + 'the worst of both. If you are unsure, put the uncertainty in "analysis" and still fill in the '
  + 'field; null means you genuinely could not read it. '
  + '"violation" is true when a rider is clearly on a vehicle without a helmet. Overloading is judged '
  + 'from personCount by the caller, so do not factor it into "violation" yourself, and never let the '
  + 'plate affect it. '
  + 'In "analysis", say how many riders you counted and how sure you are of that count, and if you '
  + 'read a plate, say which frame it was legible in and how confident you are of the reading.';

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

/** Longer than any real plate; anything beyond this is a sentence, not a transcription. */
const PLATE_MAX_LENGTH = 16;

/**
 * Words a model reaches for instead of honouring `null`. Each of these would otherwise be
 * displayed to the user as if it were the vehicle's plate.
 */
const PLATE_NON_ANSWERS =
  /^(null|none|nil|na|unknown|unreadable|unclear|illegible|notvisible|notlegible|notreadable|blurred|blurry|obscured|hidden|[-?x]+)$/i;

/**
 * Turns the model's `plate` field into a plate or into null, with no middle ground.
 *
 * Everything here is one rule applied repeatedly: display nothing rather than display
 * something wrong. A plate is the one field in this report that names a specific person's
 * vehicle, so a value that is merely plausible is a liability, not a partial success.
 */
export function parsePlate(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;

  // Uppercased and with runs of whitespace collapsed, because the same plate comes back as
  // "MH 12 AB 1234" or "MH12AB1234" depending on the frame, and those must not look like
  // two different vehicles to anything downstream.
  //
  // Surrounding quotes and sentence punctuation are stripped as well. A model that answers
  // '"MH12AB1234".' has transcribed the plate and formatted it like prose — that is a
  // presentation artefact, not a signal of doubt, and rejecting it would throw away a good
  // reading. Only the outer edges are trimmed: punctuation *inside* the value still fails
  // the check below, so "MH12AB1234 (partial)" is still refused.
  const cleaned = raw
    .trim()
    .replace(/^["'`([{.,;:\s]+|["'`)\]}.,;:\s]+$/g, '')
    .replace(/\s+/g, ' ')
    .toUpperCase();
  if (!cleaned || cleaned.length > PLATE_MAX_LENGTH) return null;

  const alphanumeric = cleaned.replace(/[^A-Z0-9]/g, '');

  // Checked without separators so "N/A" and "- - -" are caught as readily as "NA".
  if (PLATE_NON_ANSWERS.test(alphanumeric)) return null;

  // Plates are alphanumeric with at most spaces and hyphens. Punctuation means prose.
  if (!/^[A-Z0-9][A-Z0-9 -]*$/.test(cleaned)) return null;

  // Three characters is below every real plate format, so anything shorter is a fragment
  // the model should have reported as null.
  if (alphanumeric.length < 3) return null;

  return cleaned;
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
        plate: null,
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
          plate: null,
          confidence: 0,
          analysis: `Vision API response was not valid JSON: ${content.slice(0, 300)}`,
          debug,
        };
      }

      // Left undefined unless the model returned a finite, non-negative number. A model
      // that omits the field or answers "a few" must not be read as a count of zero.
      const rawCount = Number(parsed.personCount);
      const personCount =
        Number.isFinite(rawCount) && rawCount >= 0 ? Math.round(rawCount) : undefined;

      const plate = parsePlate(parsed.plate);
      const plateRejected =
        plate === null && typeof parsed.plate === 'string' && parsed.plate.trim()
          ? parsed.plate.trim().slice(0, 40)
          : undefined;

      return {
        ok: true,
        human: Boolean(parsed.human ?? false),
        ridingVehicle: Boolean(parsed.ridingVehicle ?? false),
        helmet: Boolean(parsed.helmet ?? false),
        violation: Boolean(parsed.violation ?? false),
        personCount,
        plate,
        confidence: Number(parsed.confidence ?? 0),
        analysis: String(parsed.analysis ?? 'Vision API returned a JSON answer.'),
        debug: plateRejected ? { ...debug, plateRejected } : debug,
      };
    } catch (error) {
      const timedOut = error instanceof Error && error.name === 'AbortError';
      return {
        ok: false,
        human: false,
        ridingVehicle: false,
        helmet: false,
        violation: false,
        plate: null,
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
