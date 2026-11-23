import { useLocalSearchParams, useRouter } from 'expo-router';
import { useCallback, useEffect, useRef, useState } from 'react';
import { ActivityIndicator, Image, Pressable, ScrollView, StyleSheet, Text, View } from 'react-native';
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
  const params = useLocalSearchParams<{ videoUri?: string; durationMs?: string }>();

  const videoUri = params.videoUri ?? '';
  const durationMs = Number(params.durationMs) || MAX_CLIP_MS;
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
      });

      setPhase({ kind: 'done', report });
    } catch (error) {
      setPhase({
        kind: 'error',
        message: error instanceof Error ? error.message : 'Something went wrong.',
      });
    }
  }, [videoUri, durationMs, frameCount]);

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

      <View style={styles.card}>
        <Text style={styles.sectionLabel}>MODEL NOTES</Text>
        <Text style={styles.cardBody}>{report.analysis}</Text>
      </View>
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
