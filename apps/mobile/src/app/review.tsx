import { useLocalSearchParams, useRouter } from 'expo-router';
import { useCallback, useEffect, useRef, useState } from 'react';
import {
  ActivityIndicator,
  Image,
  Platform,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  View,
} from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { submitFrames, type ViolationReport } from '../api/client';
import { FRAME_QUALITY, MAX_CLIP_MS, frameCountForDuration } from '../config';
import { extractFrames, type ExtractedFrame } from '../lib/frames';
import { colors, radius, spacing } from '../theme';

type Phase =
  | { kind: 'extracting'; done: number; total: number }
  | { kind: 'uploading' }
  | { kind: 'done'; report: ViolationReport }
  | { kind: 'error'; message: string };

export default function ReviewScreen() {
  const router = useRouter();
  const insets = useSafeAreaInsets();
  const params = useLocalSearchParams<{
    videoUri?: string;
    durationMs?: string;
    zoom?: string;
    lens?: string;
  }>();

  const videoUri = params.videoUri ?? '';
  const durationMs = Number(params.durationMs) || MAX_CLIP_MS;
  // Router params are always strings, and `|| 0` would also swallow a genuine 0 — which is
  // the common case, so it has to survive as 0 rather than become NaN.
  const zoom = Number.isFinite(Number(params.zoom)) ? Number(params.zoom) : 0;
  // Record screen sends '' when no lens was selected; undefined keeps it out of the meta
  // entirely rather than reporting an empty string as if it were a lens name.
  const lens = params.lens ? params.lens : undefined;
  const frameCount = frameCountForDuration(durationMs);

  const [phase, setPhase] = useState<Phase>({ kind: 'extracting', done: 0, total: frameCount });
  const [frames, setFrames] = useState<ExtractedFrame[]>([]);
  // Router params can re-resolve on re-render; the pipeline must not run twice over the
  // same clip or the API would be hit with duplicate reports.
  const hasRunRef = useRef(false);

  const run = useCallback(async () => {
    if (!videoUri) {
      setPhase({ kind: 'error', message: 'No recording was handed to this screen.' });
      return;
    }

    setFrames([]);
    setPhase({ kind: 'extracting', done: 0, total: frameCount });

    try {
      const extracted = await extractFrames({
        videoUri,
        count: frameCount,
        durationMs,
        quality: FRAME_QUALITY,
        onProgress: (done, total) => setPhase({ kind: 'extracting', done, total }),
      });

      setFrames(extracted);
      setPhase({ kind: 'uploading' });

      const report = await submitFrames(extracted, {
        capturedAt: new Date().toISOString(),
        durationMs,
        frameTimesMs: extracted.map((frame) => frame.timeMs),
        zoom,
        lens,
      });

      setPhase({ kind: 'done', report });
    } catch (error) {
      setPhase({
        kind: 'error',
        message: error instanceof Error ? error.message : 'Something went wrong.',
      });
    }
  }, [videoUri, durationMs, frameCount, zoom, lens]);

  useEffect(() => {
    if (hasRunRef.current) return;
    hasRunRef.current = true;
    void run();
  }, [run]);

  const retry = useCallback(() => {
    hasRunRef.current = true;
    void run();
  }, [run]);

  return (
    <ScrollView
      style={styles.screen}
      contentContainerStyle={[styles.content, { paddingBottom: insets.bottom + spacing.xl }]}
    >
      {phase.kind === 'extracting' && (
        <Busy
          title="Reading the clip"
          detail={`Pulling frame ${phase.done} of ${phase.total} out of the recording.`}
        />
      )}

      {phase.kind === 'uploading' && (
        <Busy
          title="Checking for violations"
          detail={`${frames.length} frames sent. Looking for a rider on a vehicle, then for a helmet and how many people are on it.`}
        />
      )}

      {phase.kind === 'error' && (
        <View style={styles.card}>
          <Text style={styles.cardTitle}>Could not finish the report</Text>
          <Text style={styles.cardBody}>{phase.message}</Text>
        </View>
      )}

      {phase.kind === 'done' && <Verdict report={phase.report} />}

      {frames.length > 0 && (
        <View style={styles.framesBlock}>
          <Text style={styles.sectionLabel}>FRAMES ANALYSED</Text>
          <ScrollView horizontal showsHorizontalScrollIndicator={false} contentContainerStyle={styles.filmstrip}>
            {frames.map((frame) => (
              <View key={frame.uri} style={styles.thumbWrap}>
                <Image source={{ uri: frame.uri }} style={styles.thumb} resizeMode="cover" />
                <Text style={styles.thumbLabel}>{(frame.timeMs / 1000).toFixed(1)}s</Text>
              </View>
            ))}
          </ScrollView>
        </View>
      )}

      <View style={styles.actions}>
        {phase.kind === 'error' && (
          <Pressable style={styles.primaryButton} onPress={retry}>
            <Text style={styles.primaryButtonText}>Try again</Text>
          </Pressable>
        )}
        {(phase.kind === 'done' || phase.kind === 'error') && (
          <>
            <Pressable style={styles.primaryButton} onPress={() => router.replace('/record')}>
              <Text style={styles.primaryButtonText}>Record another</Text>
            </Pressable>
            <Pressable style={styles.ghostButton} onPress={() => router.replace('/')}>
              <Text style={styles.ghostButtonText}>Back to home</Text>
            </Pressable>
          </>
        )}
      </View>
    </ScrollView>
  );
}

function Busy({ title, detail }: { title: string; detail: string }) {
  return (
    <View style={styles.card}>
      <ActivityIndicator color={colors.accent} size="large" />
      <Text style={styles.cardTitle}>{title}</Text>
      <Text style={styles.cardBody}>{detail}</Text>
    </View>
  );
}

/** Headline and explanation for a clip that broke at least one rule. */
function violationOutcome(report: ViolationReport) {
  const reasons = report.violationReasons ?? [];
  const noHelmet = reasons.includes('no-helmet');
  const overloaded = reasons.includes('overloaded');
  const riders = report.personCount;

  // Named separately rather than joined from a list, because a clip breaking both rules is
  // the worst case and should not read like a single infraction.
  if (noHelmet && overloaded) {
    return {
      headline: 'Two violations',
      tone: colors.danger,
      blurb:
        `${riders} people on one two-wheeler, over the limit of ${report.maxRiders}, `
        + 'and at least one rider is not wearing a helmet.',
    };
  }

  if (overloaded) {
    return {
      headline: 'Too many riders',
      tone: colors.danger,
      blurb: `${riders} people are on one two-wheeler. The limit is ${report.maxRiders}.`,
    };
  }

  return {
    headline: 'No helmet',
    tone: colors.danger,
    blurb: 'A rider appears to be on a vehicle without a helmet.',
  };
}

function Verdict({ report }: { report: ViolationReport }) {
  // These outcomes have to stay distinct, because collapsing any two of them tells the
  // user something false: a clip with nobody in it, a rider who was checked and cleared,
  // and a rider the vision model never got to look at.
  const noRider = !report.ridingVehicle;
  const unchecked = report.ridingVehicle && !report.helmetChecked;

  const outcome = report.violation
    ? violationOutcome(report)
    : noRider
      ? {
          headline: 'No rider found',
          tone: colors.warning,
          blurb: 'No person riding a vehicle was found in the frames from this clip.',
        }
      : unchecked
        ? {
            headline: 'Not checked',
            tone: colors.warning,
            blurb:
              'A rider was found, but the vision model could not be reached — so neither the '
              + 'helmet nor the number of riders was checked, and this clip has not been cleared.',
          }
        : {
            headline: 'No violation',
            tone: colors.success,
            blurb:
              `Everyone appears to be wearing a helmet, and ${report.personCount ?? 0} `
              + `${report.personCount === 1 ? 'person is' : 'people are'} on the two-wheeler, `
              + `within the limit of ${report.maxRiders}.`,
          };

  return (
    <View style={styles.verdictBlock}>
      <View
        style={[styles.verdictBanner, { borderColor: outcome.tone, backgroundColor: `${outcome.tone}1A` }]}
      >
        <Text style={[styles.verdictHeadline, { color: outcome.tone }]}>{outcome.headline}</Text>
        <Text style={styles.verdictBlurb}>{outcome.blurb}</Text>
      </View>

      <View style={styles.factRow}>
        <Fact label="Rider" value={report.ridingVehicle ? 'Yes' : 'No'} />
        <Fact
          label="On the bike"
          // null means nothing counted, which is not the same as counting zero — showing
          // "0" here would claim an empty bike.
          value={
            report.personCount === null || report.personCount === undefined
              ? '—'
              : `${report.personCount} / ${report.maxRiders}`
          }
          tone={report.overloaded ? colors.danger : undefined}
        />
        <Fact label="Helmet" value={report.helmetChecked ? (report.helmet ? 'Yes' : 'No') : '—'} />
        <Fact
          label="Confidence"
          value={report.helmetChecked ? `${Math.round((report.confidence ?? 0) * 100)}%` : '—'}
        />
      </View>

      <Plate report={report} />

      <View style={styles.card}>
        <Text style={styles.sectionLabel}>MODEL NOTES</Text>
        <Text style={styles.cardBody}>{report.analysis}</Text>
      </View>
    </View>
  );
}

/**
 * The vehicle's plate, or a reason there isn't one.
 *
 * Its own card rather than a fifth stat tile: a plate is the only field here that names a
 * specific vehicle, so it has to be readable character by character — hence monospace, wide
 * letter spacing, and no truncation. The "not readable" case names which step fell short,
 * because "no plate" from an unreachable model and "no plate" from a blurred frame call for
 * completely different fixes.
 */
function Plate({ report }: { report: ViolationReport }) {
  if (report.plate) {
    return (
      <View style={styles.card}>
        <Text style={styles.sectionLabel}>NUMBER PLATE</Text>
        <Text style={styles.plateValue} selectable>
          {report.plate}
        </Text>
        <Text style={styles.plateCaveat}>
          Read from the clip by the vision model. Check it against the footage before relying on it.
        </Text>
      </View>
    );
  }

  /**
   * A reading that exists but was not corroborated.
   *
   * Shown, because withholding the only lead there is helps nobody — and labelled
   * unverified in the same breath, because one model reading one image gets a character
   * wrong often enough to name a different vehicle. The visual treatment is deliberately
   * unlike a confirmed plate: dimmer, smaller, and under a heading that says so.
   */
  if (report.plateUnverified) {
    return (
      <View style={styles.card}>
        <Text style={styles.sectionLabel}>NUMBER PLATE — UNVERIFIED</Text>
        <Text style={styles.plateUnverifiedValue} selectable>
          {report.plateUnverified}
        </Text>
        <Text style={styles.cardBody}>
          One read produced this and nothing confirmed it, so it is not being reported as
          the plate. Check it against the footage yourself before using it — a single
          character wrong names somebody else&apos;s vehicle.
        </Text>
      </View>
    );
  }

  return (
    <View style={styles.card}>
      <Text style={styles.sectionLabel}>NUMBER PLATE</Text>
      <Text style={styles.plateMissing}>Not readable</Text>
      <Text style={styles.cardBody}>
        {/*
          `helmetChecked: false` has two causes that look identical here and are not:
          the local detector found no rider on a vehicle, so the vision model was never
          asked; or it was asked and could not be reached. The first is the pipeline
          working — a parked bike with nobody on it should produce exactly this — and
          reporting it as a model failure sent someone looking for an outage that was not
          happening. `ridingVehicle` is what separates them.
        */}
        {!report.ridingVehicle
          ? 'No rider on a vehicle was found in this clip, so there was nothing to read a '
            + 'plate from. If the vehicle was parked with nobody on it, that is the expected '
            + 'result rather than a failure.'
          : !report.helmetChecked
            ? 'The vision model was not reached, so the plate was never checked.'
            : report.plateDiscarded
              ? 'A reading was offered but was not corroborated by a second independent read, '
                + 'so it was discarded rather than shown. An uncorroborated plate is wrong '
                + 'often enough to name somebody else\'s vehicle.'
              : 'No plate was legible in these frames — too small, blurred, angled away or out '
                + 'of shot. A partly readable plate is reported as none rather than guessed at.'}
      </Text>
    </View>
  );
}

function Fact({ label, value, tone }: { label: string; value: string; tone?: string }) {
  return (
    <View style={styles.fact}>
      <Text style={styles.factLabel}>{label}</Text>
      <Text style={[styles.factValue, tone ? { color: tone } : null]}>{value}</Text>
    </View>
  );
}

const styles = StyleSheet.create({
  screen: { flex: 1, backgroundColor: colors.bg },
  content: { padding: spacing.lg, gap: spacing.lg },
  card: {
    backgroundColor: colors.surface,
    borderRadius: radius.md,
    padding: spacing.lg,
    gap: spacing.sm,
    alignItems: 'flex-start',
  },
  cardTitle: { color: colors.text, fontSize: 18, fontWeight: '700' },
  cardBody: { color: colors.textMuted, fontSize: 14, lineHeight: 21 },
  sectionLabel: {
    color: colors.textMuted,
    fontSize: 11,
    fontWeight: '700',
    letterSpacing: 1.2,
  },

  verdictBlock: { gap: spacing.md },
  verdictBanner: { borderWidth: 1, borderRadius: radius.md, padding: spacing.lg, gap: spacing.xs },
  verdictHeadline: { fontSize: 22, fontWeight: '800' },
  verdictBlurb: { color: colors.text, fontSize: 14, lineHeight: 21 },

  // Wraps rather than squeezing four tiles across a phone: at three-ish tiles the values
  // start truncating, so they fall into a second row instead.
  factRow: { flexDirection: 'row', flexWrap: 'wrap', gap: spacing.sm },
  fact: {
    flexBasis: '47%',
    flexGrow: 1,
    backgroundColor: colors.surfaceAlt,
    borderRadius: radius.sm,
    padding: spacing.md,
    gap: spacing.xs,
  },
  factLabel: { color: colors.textMuted, fontSize: 11, fontWeight: '700', letterSpacing: 1 },
  factValue: { color: colors.text, fontSize: 17, fontWeight: '700' },

  plateValue: {
    color: colors.text,
    fontSize: 26,
    fontWeight: '700',
    letterSpacing: 3,
    // Monospace so 0/O and 1/I/l can be told apart, which is the whole point of showing a
    // plate. Android has no "Courier", so the family has to be picked per platform.
    fontFamily: Platform.select({ ios: 'Courier', android: 'monospace', default: 'monospace' }),
  },
  plateCaveat: { color: colors.textMuted, fontSize: 12, lineHeight: 18 },
  plateMissing: { color: colors.warning, fontSize: 17, fontWeight: '700' },
  /**
   * An uncorroborated reading. Monospace like a real plate, because the characters still
   * need telling apart — but deliberately smaller and in the warning colour, so it never
   * reads as a confirmed identification at a glance.
   */
  plateUnverifiedValue: {
    color: colors.warning,
    fontSize: 20,
    fontWeight: '700',
    letterSpacing: 2,
    marginBottom: spacing.xs,
    fontFamily: Platform.select({ ios: 'Courier', android: 'monospace', default: 'monospace' }),
  },

  framesBlock: { gap: spacing.sm },
  filmstrip: { gap: spacing.sm, paddingRight: spacing.lg },
  thumbWrap: { gap: spacing.xs },
  thumb: {
    width: 96,
    height: 128,
    borderRadius: radius.sm,
    backgroundColor: colors.surfaceAlt,
  },
  thumbLabel: { color: colors.textMuted, fontSize: 11, textAlign: 'center' },

  actions: { gap: spacing.sm },
  primaryButton: {
    backgroundColor: colors.accent,
    paddingVertical: spacing.md,
    borderRadius: radius.pill,
    alignItems: 'center',
  },
  primaryButtonText: { color: colors.bg, fontWeight: '700', fontSize: 15 },
  ghostButton: { paddingVertical: spacing.md, alignItems: 'center' },
  ghostButtonText: { color: colors.textMuted, fontWeight: '600', fontSize: 14 },
});
