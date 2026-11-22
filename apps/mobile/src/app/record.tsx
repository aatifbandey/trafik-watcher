import { CameraView, useCameraPermissions } from 'expo-camera';
import { useRouter } from 'expo-router';
import { useCallback, useEffect, useRef, useState } from 'react';
import { ActivityIndicator, Pressable, StyleSheet, Text, View } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { MAX_CLIP_MS, MIN_CLIP_MS } from '../config';
import { colors, radius, spacing } from '../theme';

const TICK_MS = 100;

export default function RecordScreen() {
  const router = useRouter();
  const insets = useSafeAreaInsets();
  const [permission, requestPermission] = useCameraPermissions();

  const cameraRef = useRef<CameraView | null>(null);
  const startedAtRef = useRef(0);
  // recordAsync must be fired exactly once per mount: the preview becoming ready can
  // notify more than once, and a second call while recording throws.
  const hasStartedRef = useRef(false);

  const [isReady, setIsReady] = useState(false);
  const [isRecording, setIsRecording] = useState(false);
  const [elapsedMs, setElapsedMs] = useState(0);
  const [error, setError] = useState<string | null>(null);

  const remainingSeconds = Math.max(0, Math.ceil((MAX_CLIP_MS - elapsedMs) / 1000));
  const progress = Math.min(1, elapsedMs / MAX_CLIP_MS);
  // Stopping before the minimum would produce a clip too short to sample usefully.
  const canStop = isRecording && elapsedMs >= MIN_CLIP_MS;
  const secondsUntilStoppable = Math.max(0, Math.ceil((MIN_CLIP_MS - elapsedMs) / 1000));

  const startRecording = useCallback(async () => {
    const camera = cameraRef.current;
    if (!camera || hasStartedRef.current) return;

    hasStartedRef.current = true;
    startedAtRef.current = Date.now();
    setIsRecording(true);

    try {
      // maxDuration is in seconds, and the promise resolves on whichever comes first:
      // that limit, or an explicit stopRecording() from the Stop button.
      const result = await camera.recordAsync({ maxDuration: MAX_CLIP_MS / 1000 });

      if (!result?.uri) {
        throw new Error('The camera finished without producing a video file.');
      }

      // Real elapsed time, so a clip stopped early is sampled across its actual length
      // instead of across a 30s window that is mostly past the end of the file.
      const durationMs = Math.min(MAX_CLIP_MS, Date.now() - startedAtRef.current);

      // replace, not push: the camera screen unmounts and releases the hardware, and the
      // back button from the report goes home rather than into a dead camera.
      router.replace({
        pathname: '/review',
        params: { videoUri: result.uri, durationMs: String(durationMs) },
      });
    } catch (recordError) {
      setIsRecording(false);
      setError(recordError instanceof Error ? recordError.message : 'Recording failed.');
    }
  }, [router]);

  // Ask for camera access as soon as the screen opens.
  useEffect(() => {
    if (permission && !permission.granted && permission.canAskAgain) {
      void requestPermission();
    }
  }, [permission, requestPermission]);

  // Begin as soon as the preview is live — the user already committed by tapping
  // "Report Violation", so a second tap to start would only lose footage.
  useEffect(() => {
    if (isReady && permission?.granted) {
      void startRecording();
    }
  }, [isReady, permission?.granted, startRecording]);

  useEffect(() => {
    if (!isRecording) return;
    const interval = setInterval(() => {
      setElapsedMs(Date.now() - startedAtRef.current);
    }, TICK_MS);
    return () => clearInterval(interval);
  }, [isRecording]);

  const stopEarly = useCallback(() => {
    cameraRef.current?.stopRecording();
  }, []);

  // Navigating to /record while already on /record would not remount this screen, so a
  // retry has to clear the one-shot guard and re-arm locally instead.
  const retry = useCallback(() => {
    hasStartedRef.current = false;
    setElapsedMs(0);
    setError(null);
    void startRecording();
  }, [startRecording]);

  if (!permission) {
    return (
      <Centered>
        <ActivityIndicator color={colors.accent} />
      </Centered>
    );
  }

  if (!permission.granted) {
    return (
      <Centered>
        <Text style={styles.blockTitle}>Camera access needed</Text>
        <Text style={styles.blockText}>
          Trafik Watcher records a short clip to check for violations. Nothing is recorded
          until you open this screen.
        </Text>
        {permission.canAskAgain ? (
          <Pressable style={styles.secondaryButton} onPress={() => void requestPermission()}>
            <Text style={styles.secondaryButtonText}>Allow camera</Text>
          </Pressable>
        ) : (
          <Text style={styles.blockText}>
            Camera access was denied. Enable it for this app in your device settings.
          </Text>
        )}
        <Pressable style={styles.linkButton} onPress={() => router.back()}>
          <Text style={styles.linkButtonText}>Go back</Text>
        </Pressable>
      </Centered>
    );
  }

  if (error) {
    return (
      <Centered>
        <Text style={styles.blockTitle}>Recording failed</Text>
        <Text style={styles.blockText}>{error}</Text>
        <Pressable style={styles.secondaryButton} onPress={retry}>
          <Text style={styles.secondaryButtonText}>Try again</Text>
        </Pressable>
        <Pressable style={styles.linkButton} onPress={() => router.replace('/')}>
          <Text style={styles.linkButtonText}>Back to home</Text>
        </Pressable>
      </Centered>
    );
  }

  return (
    <View style={styles.screen}>
      <CameraView
        ref={cameraRef}
        style={StyleSheet.absoluteFill}
        facing="back"
        mode="video"
        videoQuality="720p"
        // Audio is never analysed, so recording silently avoids asking for the microphone.
        mute
        onCameraReady={() => setIsReady(true)}
      />

      <View style={[styles.topBar, { paddingTop: insets.top + spacing.sm }]}>
        <View style={styles.recordingPill}>
          <View style={[styles.recDot, !isRecording && styles.recDotIdle]} />
          <Text style={styles.recordingText}>
            {isRecording ? `REC  ${remainingSeconds}s left` : 'Starting camera…'}
          </Text>
        </View>
      </View>

      <View style={styles.progressTrack}>
        <View style={[styles.progressFill, { width: `${progress * 100}%` }]} />
      </View>

      <View style={[styles.bottomBar, { paddingBottom: insets.bottom + spacing.lg }]}>
        <Text style={styles.hint}>
          Keep the rider in frame. Recording stops on its own after {MAX_CLIP_MS / 1000}s.
        </Text>
        <Pressable
          accessibilityRole="button"
          disabled={!canStop}
          style={({ pressed }) => [
            styles.stopButton,
            pressed && styles.stopButtonPressed,
            !canStop && styles.stopButtonDisabled,
          ]}
          onPress={stopEarly}
        >
          <View style={styles.stopSquare} />
        </Pressable>
        <Text style={styles.hintSmall}>
          {canStop
            ? 'Tap to stop'
            : isRecording
              ? `Stop available in ${secondsUntilStoppable}s`
              : `Minimum clip is ${MIN_CLIP_MS / 1000}s`}
        </Text>
      </View>
    </View>
  );
}

function Centered({ children }: { children: React.ReactNode }) {
  return <View style={styles.centered}>{children}</View>;
}

const styles = StyleSheet.create({
  screen: { flex: 1, backgroundColor: '#000' },
  centered: {
    flex: 1,
    backgroundColor: colors.bg,
    alignItems: 'center',
    justifyContent: 'center',
    padding: spacing.lg,
    gap: spacing.md,
  },
  blockTitle: { color: colors.text, fontSize: 20, fontWeight: '700', textAlign: 'center' },
  blockText: { color: colors.textMuted, fontSize: 14, lineHeight: 21, textAlign: 'center' },
  secondaryButton: {
    backgroundColor: colors.accent,
    paddingHorizontal: spacing.lg,
    paddingVertical: spacing.md,
    borderRadius: radius.pill,
    marginTop: spacing.sm,
  },
  secondaryButtonText: { color: colors.bg, fontWeight: '700', fontSize: 15 },
  linkButton: { paddingVertical: spacing.sm },
  linkButtonText: { color: colors.textMuted, fontSize: 14 },

  topBar: { position: 'absolute', top: 0, left: 0, right: 0, alignItems: 'center' },
  recordingPill: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.sm,
    backgroundColor: 'rgba(11,17,32,0.75)',
    paddingHorizontal: spacing.md,
    paddingVertical: spacing.sm,
    borderRadius: radius.pill,
  },
  recDot: { width: 10, height: 10, borderRadius: 5, backgroundColor: colors.danger },
  recDotIdle: { backgroundColor: colors.textMuted },
  recordingText: { color: colors.text, fontWeight: '700', fontSize: 13, letterSpacing: 0.5 },

  progressTrack: {
    position: 'absolute',
    left: 0,
    right: 0,
    bottom: 0,
    height: 3,
    backgroundColor: 'rgba(241,245,249,0.2)',
  },
  progressFill: { height: 3, backgroundColor: colors.danger },

  bottomBar: {
    position: 'absolute',
    left: 0,
    right: 0,
    bottom: 0,
    alignItems: 'center',
    gap: spacing.sm,
    paddingHorizontal: spacing.lg,
  },
  hint: {
    color: colors.text,
    fontSize: 13,
    textAlign: 'center',
    backgroundColor: 'rgba(11,17,32,0.6)',
    paddingHorizontal: spacing.md,
    paddingVertical: spacing.sm,
    borderRadius: radius.md,
    overflow: 'hidden',
  },
  hintSmall: { color: 'rgba(241,245,249,0.7)', fontSize: 12 },
  stopButton: {
    width: 72,
    height: 72,
    borderRadius: 36,
    borderWidth: 4,
    borderColor: colors.text,
    alignItems: 'center',
    justifyContent: 'center',
  },
  stopButtonPressed: { opacity: 0.7 },
  stopButtonDisabled: { opacity: 0.4 },
  stopSquare: { width: 26, height: 26, borderRadius: 5, backgroundColor: colors.danger },
});
