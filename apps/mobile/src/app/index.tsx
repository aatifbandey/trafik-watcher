import { useRouter } from 'expo-router';
import { Pressable, ScrollView, StyleSheet, Text, View } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { getApiUrl } from '../api/client';
import { MAX_CLIP_MS, MIN_CLIP_MS } from '../config';
import { colors, radius, spacing } from '../theme';

export default function HomeScreen() {
  const router = useRouter();
  const insets = useSafeAreaInsets();
  const apiUrl = getApiUrl();

  return (
    <ScrollView
      style={styles.screen}
      contentContainerStyle={[styles.content, { paddingBottom: insets.bottom + spacing.xl }]}
    >
      <View style={styles.hero}>
        <Text style={styles.eyebrow}>TRAFFIC SAFETY</Text>
        <Text style={styles.title}>Spotted a violation?</Text>
        <Text style={styles.subtitle}>
          Record {MIN_CLIP_MS / 1000}–{MAX_CLIP_MS / 1000} seconds. We pull frames from the clip on
          your phone and check them for riders without a helmet and for too many people on one
          two-wheeler, reading the number plate where it is legible.
        </Text>
      </View>

      <Pressable
        accessibilityRole="button"
        style={({ pressed }) => [styles.cta, pressed && styles.ctaPressed]}
        onPress={() => router.push('/record')}
      >
        <View style={styles.ctaDot} />
        <Text style={styles.ctaText}>Report Violation</Text>
      </Pressable>

      <View style={styles.steps}>
        <Step
          index={1}
          title="Record"
          body={`Stop any time after ${MIN_CLIP_MS / 1000}s; the camera stops itself at ${MAX_CLIP_MS / 1000}s.`}
        />
        <Step index={2} title="Extract" body="Frames are taken from the clip on-device, 3 to 12 depending on length." />
        <Step
          index={3}
          title="Detect"
          body="Frames are checked for a rider on a vehicle, then for a helmet, the number of riders, and the plate."
        />
      </View>

      <View style={styles.footer}>
        <Text style={styles.footerLabel}>API endpoint</Text>
        <Text style={styles.footerValue} numberOfLines={2}>
          {apiUrl || 'Not configured — set EXPO_PUBLIC_API_URL'}
        </Text>
      </View>
    </ScrollView>
  );
}

function Step({ index, title, body }: { index: number; title: string; body: string }) {
  return (
    <View style={styles.step}>
      <View style={styles.stepBadge}>
        <Text style={styles.stepBadgeText}>{index}</Text>
      </View>
      <View style={styles.stepBody}>
        <Text style={styles.stepTitle}>{title}</Text>
        <Text style={styles.stepText}>{body}</Text>
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  screen: { flex: 1, backgroundColor: colors.bg },
  content: { padding: spacing.lg, gap: spacing.xl },
  hero: { gap: spacing.sm, marginTop: spacing.md },
  eyebrow: {
    color: colors.accent,
    fontSize: 12,
    fontWeight: '700',
    letterSpacing: 1.5,
  },
  title: { color: colors.text, fontSize: 30, fontWeight: '700', lineHeight: 36 },
  subtitle: { color: colors.textMuted, fontSize: 15, lineHeight: 22 },
  cta: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: spacing.sm,
    backgroundColor: colors.danger,
    paddingVertical: 18,
    borderRadius: radius.pill,
  },
  ctaPressed: { opacity: 0.8, transform: [{ scale: 0.99 }] },
  ctaDot: { width: 10, height: 10, borderRadius: 5, backgroundColor: colors.text },
  ctaText: { color: colors.text, fontSize: 17, fontWeight: '700' },
  steps: { gap: spacing.md },
  step: { flexDirection: 'row', gap: spacing.md, alignItems: 'flex-start' },
  stepBadge: {
    width: 28,
    height: 28,
    borderRadius: 14,
    backgroundColor: colors.surfaceAlt,
    alignItems: 'center',
    justifyContent: 'center',
  },
  stepBadgeText: { color: colors.accent, fontWeight: '700' },
  stepBody: { flex: 1, gap: 2 },
  stepTitle: { color: colors.text, fontSize: 15, fontWeight: '600' },
  stepText: { color: colors.textMuted, fontSize: 13, lineHeight: 19 },
  footer: {
    borderTopWidth: StyleSheet.hairlineWidth,
    borderTopColor: colors.border,
    paddingTop: spacing.md,
    gap: spacing.xs,
  },
  footerLabel: { color: colors.textMuted, fontSize: 11, letterSpacing: 1, fontWeight: '700' },
  footerValue: { color: colors.textMuted, fontSize: 12, fontFamily: 'Courier' },
});
