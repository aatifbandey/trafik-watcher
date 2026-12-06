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
   * The vehicle is clearly stationary and not in use — on its stand, unattended, or parked.
   *
   * Undefined when the model was not reached. A helmet is only required of someone riding,
   * so a parked machine cannot be a no-helmet violation however many bare heads stand near
   * it. Measured need: a parked motorcycle was reported as a no-helmet violation because
   * nothing in the pipeline asked this question.
   *
   * Deliberately asked as "parked" rather than "stationary": a rider waiting at a signal is
   * stationary and still committing the offence.
   */
  parked?: boolean;
  /**
   * The two-wheeler's licence plate as read off the frames, or null when it could not be
   * read cleanly. Never a partial or inferred plate: a single wrong character names a
   * different vehicle, so an unreadable plate must stay unreadable rather than become a
   * plausible guess.
   *
   * NOTE: this is one uncorroborated read of a downscaled whole frame. The caller must not
   * report it as the vehicle's plate on its own — see `analysisService`.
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

/** One model's answer about one plate crop. */
export type PlateReadResult = {
  /** True only when the model was reached and returned parseable JSON. */
  ok: boolean;
  /** The plate as accepted by `parsePlate`, or null when it was absent or refused. */
  plate: string | null;
  /**
   * What the model offered when `parsePlate` threw it away. The same distinction the
   * combined call records: "nothing was legible" and "a guess was refused" need different
   * fixes, and only the server can tell them apart.
   */
  rejected?: string;
  confidence?: number;
  /** The model's own stated uncertainty, kept out of `plate` by the prompt. */
  note?: string;
  error?: string;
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
  + '"parked": boolean, "plate": string or null, "violation": boolean, '
  + '"confidence": number between 0 and 1, "analysis": string}. '
  + '"helmet" is true only if every rider you can see is wearing one. '
  + '"parked" is true only when the two-wheeler is clearly stationary and not in use — '
  + 'standing on its stand, unattended, or parked at the roadside with nobody riding it. '
  + 'A vehicle waiting in traffic or stopped at a signal with a rider sitting on it is NOT '
  + 'parked; it is in use. Set it false if you cannot tell. '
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
  + '"violation" is true only when there is at least one person actually riding the vehicle AND '
  + 'that rider is not wearing a helmet. A parked or unattended vehicle is never a violation, no '
  + 'matter who is standing near it: a helmet is only required of someone riding. If personCount is '
  + '0, or "parked" is true, then "violation" must be false. Overloading is judged from personCount '
  + 'by the caller, so do not factor it into "violation" yourself, and never let the plate affect it. '
  + 'In "analysis", say how many riders you counted and how sure you are of that count, and if you '
  + 'read a plate, say which frame it was legible in and how confident you are of the reading.';

/**
 * The plate stage's prompt. Deliberately about one thing.
 *
 * The combined prompt above has to balance three questions at once, and the plate is the
 * only one of them that turns on fine detail rather than scene understanding. By the time
 * this runs, the image is a tight crop of one plate filling the frame, so every sentence
 * about riders, helmets and which vehicle to pick is not just unnecessary but misleading —
 * there is no vehicle in the picture to find.
 */
const PLATE_PROMPT = 'This image is a crop from a traffic photograph, centred on a vehicle\'s '
  + 'licence plate, enlarged. It is a real roadside photograph, so expect some softness, '
  + 'motion blur, glare and a non-frontal angle — that is normal and does not by itself mean '
  + 'the plate is unreadable. Look carefully before deciding. '
  + 'Transcribe the registration characters and nothing else. '
  + 'Respond with JSON only (no markdown, no commentary), matching exactly this shape: '
  + '{"plate": string or null, "confidence": number between 0 and 1, "note": string}. '
  + '"plate" is the characters exactly as they appear, in reading order. '
  + 'If the plate is stacked on two lines, transcribe the top line, then a single space, '
  + 'then the bottom line. '
  + 'Ignore anything that is not part of the registration itself: country or state badges, '
  + 'hologram stickers, dealer names, slogans, screw heads and the frame around the plate. '
  + 'Report every character you can genuinely resolve. If you can read the whole plate, give '
  + 'it, and put your degree of certainty in "confidence" — a reading you are only moderately '
  + 'sure of is still worth reporting with a lower confidence, because it is checked against '
  + 'other frames before being used. '
  + 'Use null — not a partial string — only if you genuinely cannot resolve the characters, '
  + 'or if you can make out just some of them. '
  + 'Never infer missing characters from the plate format, the region, or what would look '
  + 'plausible: a plate with one character wrong identifies somebody else\'s vehicle, which '
  + 'is worse than reporting none. Guessing is the one thing worse than reporting null. '
  + 'Put any uncertainty in "note", never in "plate".';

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

/** Fewer characters than this is a fragment rather than a plate. See `parsePlate`. */
const PLATE_MIN_CHARACTERS = Number(process.env.PLATE_MIN_CHARACTERS) || 6;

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

  /**
   * Below this many characters it is a fragment, not a plate.
   *
   * Was 3, which is below every real format but also below every *partial* read, so it
   * rejected nothing that mattered. Measured against real footage: every fragment the
   * models produced was five characters or fewer — `2085`, `6101`, `5011`, `U2106`,
   * `MP04C` — while every genuine reading was eight or more: `MP04CY2095`,
   * `TN 07 AL 1000`, `04CY2095`. The gap between those two sets is wide and empty.
   *
   * Six is deliberately below the Indian minimum of eight rather than at it. The purpose is
   * to catch fragments, not to enforce a national format: a plate shortened by a missing
   * state code is still identifying, older and non-standard plates exist, and a reading
   * that survives this still has to be corroborated by a second read before it is reported.
   * Tunable because the right floor is jurisdictional.
   */
  if (alphanumeric.length < PLATE_MIN_CHARACTERS) return null;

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

    const result = await this.complete(PROMPT, frames);

    if (!result.ok) {
      return {
        ok: false,
        human: false,
        ridingVehicle: false,
        helmet: false,
        violation: false,
        plate: null,
        confidence: 0,
        analysis: result.error,
        debug,
      };
    }

    const parsed = result.json;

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
      // Left undefined unless the model actually answered, so a model that omits the field
      // is treated as "unknown" rather than as "not parked" — the caller only suppresses a
      // violation on a positive `true`.
      parked: typeof parsed.parked === 'boolean' ? parsed.parked : undefined,
      plate,
      confidence: Number(parsed.confidence ?? 0),
      analysis: String(parsed.analysis ?? 'Vision API returned a JSON answer.'),
      debug: plateRejected ? { ...debug, plateRejected } : debug,
    };
  }

  /**
   * Read a plate off one tight, enlarged crop.
   *
   * Separate from `inspectFrames` because it is a separate question asked of a separate
   * image. The caller runs several of these over different frames and only trusts a reading
   * that more than one of them agrees on, which is why this returns exactly what the model
   * said about this one crop and makes no attempt to be clever on its own.
   */
  async readPlate(crop: Buffer): Promise<PlateReadResult> {
    if (!this.apiUrl) {
      return { ok: false, plate: null, error: 'Vision API is not configured.' };
    }

    const result = await this.complete(PLATE_PROMPT, [crop]);

    if (!result.ok) {
      return { ok: false, plate: null, error: result.error };
    }

    const plate = parsePlate(result.json.plate);
    const rejected =
      plate === null && typeof result.json.plate === 'string' && result.json.plate.trim()
        ? result.json.plate.trim().slice(0, 40)
        : undefined;

    return {
      ok: true,
      plate,
      rejected,
      confidence: Number(result.json.confidence ?? 0),
      note: typeof result.json.note === 'string' ? result.json.note.slice(0, 200) : undefined,
    };
  }

  /**
   * One chat-completions round trip: prompt plus images in, parsed JSON out.
   *
   * Shared by both prompts so that the timeout, the auth header, the HTTP error text and
   * the fenced-JSON unwrapping have exactly one implementation. The plate stage makes
   * several of these calls per report, and a second copy of this logic would be a second
   * place for a stalled request to escape the abort controller.
   */
  private async complete(
    prompt: string,
    images: Buffer[],
  ): Promise<{ ok: true; json: Record<string, unknown> } | { ok: false; error: string }> {
    const payload: ChatCompletionsPayload = {
      model: this.model,
      messages: [
        {
          role: 'user',
          content: [
            { type: 'text', text: prompt },
            ...images.map((image): ChatContentPart => ({
              type: 'image_url',
              image_url: { url: `data:image/jpeg;base64,${image.toString('base64')}` },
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
        return {
          ok: false,
          error: `Vision API returned ${response.status}: ${body.slice(0, 500)}`,
        };
      }

      const data = await response.json() as any;
      const content = String(data?.choices?.[0]?.message?.content ?? '');
      const parsed = extractJson(content);

      if (!parsed) {
        return {
          ok: false,
          error: `Vision API response was not valid JSON: ${content.slice(0, 300)}`,
        };
      }

      return { ok: true, json: parsed };
    } catch (error) {
      const timedOut = error instanceof Error && error.name === 'AbortError';
      return {
        ok: false,
        error: timedOut
          ? `Vision model did not answer within ${Math.round(this.timeoutMs / 1000)}s. `
            + 'A local model may need a smaller model, fewer frames, or a longer VISION_TIMEOUT_MS.'
          : `Vision API call failed: ${error instanceof Error ? error.message : 'unknown error'}`,
      };
    } finally {
      clearTimeout(timer);
    }
  }
}
