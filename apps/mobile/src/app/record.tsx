import { CameraView, useCameraPermissions } from 'expo-camera';
import { useRouter } from 'expo-router';
import { useCallback, useEffect, useRef, useState } from 'react';
import { ActivityIndicator, Pressable, StyleSheet, Text, View } from 'react-native';
import { GestureDetector, usePinchGesture } from 'react-native-gesture-handler';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { MAX_CLIP_MS, MIN_CLIP_MS } from '../config';
import { colors, radius, spacing } from '../theme';

const TICK_MS = 100;

/**
 * How much of the zoom range a full doubling pinch covers.
 *
 * CameraView's `zoom` is "a percentage of device's max zoom" — a 0..1 fraction of whatever
 * that device happens to support, with no API to ask what it is. So there is no real
 * magnification factor to map a gesture onto, and anything labelled "2x" here would be
 * invented. 0.5 means spreading two fingers to twice their starting distance moves through
 * half the range, which leaves fine adjustment possible without a huge hand movement.
 */
const PINCH_RANGE_PER_SCALE = 0.5;

/** Step for the +/- buttons: ten taps crosses the whole range. */
const ZOOM_STEP = 0.1;

/**
 * Clamp to the 0..1 the camera accepts, rounded to whole percent.
 *
 * The rounding is what lets repeated button presses land exactly on 0 and 1 — accumulating
 * `+= 0.1` in binary floats otherwise drifts and the ends become unreachable.
 */
function clampZoom(value: number): number {
  return Math.min(1, Math.max(0, Math.round(value * 100) / 100));
}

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

  const [zoom, setZoom] = useState(0);
  // Mirrored in a ref because both the pinch callbacks and the buttons need the current
  // value without being re-created on every zoom change, and a stale closure here would
  // make each gesture start over from whatever the zoom was when it was last rendered.
  const zoomRef = useRef(0);
  const zoomAtPinchStartRef = useRef(0);

  const applyZoom = useCallback((next: number) => {
    const clamped = clampZoom(next);
    zoomRef.current = clamped;
    setZoom(clamped);
  }, []);

  const pinch = usePinchGesture({
    // react-native-reanimated is present (expo-router pulls it in), so without this the
    // callbacks below are compiled as worklets running on the UI thread, where calling a
    // React setState would crash.
    runOnJS: true,
    // Anchor to where the zoom was when the fingers went down, so the gesture is absolute
    // rather than relative — otherwise each update compounds on the last and the zoom runs
    // away to an end of the range.
    onBegin: () => {
      zoomAtPinchStartRef.current = zoomRef.current;
    },
    onUpdate: (event) => {
      applyZoom(zoomAtPinchStartRef.current + (event.scale - 1) * PINCH_RANGE_PER_SCALE);
    },
  });

  const zoomPercent = Math.round(zoom * 100);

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
        // Zoom is read from the ref, not from state: this callback was created when
        // recording started and its closure still holds whatever the zoom was then.
        // It travels with the clip because digital zoom crops the frame, which is the
        // single biggest influence on whether a plate ends up legible.
        params: {
          videoUri: result.uri,
          durationMs: String(durationMs),
          zoom: String(zoomRef.current),
        },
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
    // Wraps the whole screen rather than a dedicated hit area: a pinch needs two fingers
    // and every control here is a one-finger tap, so they cannot be confused for each
    // other and the Stop button keeps working through the detector.
    <GestureDetector gesture={pinch}>
      <View style={styles.screen}>
        <CameraView
          ref={cameraRef}
          style={StyleSheet.absoluteFill}
          facing="back"
          mode="video"
          videoQuality="720p"
          // 0..1, a fraction of this device's maximum zoom — not a magnification factor.
          zoom={zoom}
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

        {/*
          Buttons as well as the pinch gesture, for two reasons: a pinch leaves no trace on
          screen so nothing tells a first-time user it exists, and this clip is being
          recorded one-handed at the roadside, where a two-finger gesture is awkward.
        */}
        <View style={styles.zoomColumn}>
          <ZoomButton
            label="+"
            accessibilityLabel="Zoom in"
            disabled={zoom >= 1}
            onPress={() => applyZoom(zoomRef.current + ZOOM_STEP)}
          />
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={`Zoom is ${zoomPercent} percent of maximum. Tap to reset.`}
            disabled={zoom === 0}
            onPress={() => applyZoom(0)}
            style={styles.zoomReadout}
          >
            <Text style={styles.zoomReadoutLabel}>ZOOM</Text>
            {/* Percent of the device maximum, because that is the only honest unit the
                camera gives us — see PINCH_RANGE_PER_SCALE. */}
            <Text style={styles.zoomReadoutValue}>{zoomPercent}%</Text>
          </Pressable>
          <ZoomButton
            label="−"
            accessibilityLabel="Zoom out"
            disabled={zoom <= 0}
            onPress={() => applyZoom(zoomRef.current - ZOOM_STEP)}
          />
        </View>

        <View style={styles.progressTrack}>
          <View style={[styles.progressFill, { width: `${progress * 100}%` }]} />
        </View>

        <View style={[styles.bottomBar, { paddingBottom: insets.bottom + spacing.lg }]}>
          <Text style={styles.hint}>
            Keep the rider in frame — pinch or use +/− to zoom. Recording stops on its own
            after {MAX_CLIP_MS / 1000}s.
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
    </GestureDetector>
  );
}

function ZoomButton({
  label,
  accessibilityLabel,
  disabled,
  onPress,
}: {
  label: string;
  accessibilityLabel: string;
  disabled: boolean;
  onPress: () => void;
}) {
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={accessibilityLabel}
      disabled={disabled}
      onPress={onPress}
      style={({ pressed }) => [
        styles.zoomButton,
        pressed && styles.zoomButtonPressed,
        disabled && styles.zoomButtonDisabled,
      ]}
    >
      <Text style={styles.zoomButtonText}>{label}</Text>
    </Pressable>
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

  // Right edge, vertically centred: reachable with a thumb while the phone is held, and
  // clear of both the REC pill above and the Stop button below.
  zoomColumn: {
    position: 'absolute',
    right: spacing.lg,
    top: '35%',
    alignItems: 'center',
    gap: spacing.sm,
  },
  zoomButton: {
    width: 48,
    height: 48,
    borderRadius: 24,
    backgroundColor: 'rgba(11,17,32,0.75)',
    alignItems: 'center',
    justifyContent: 'center',
  },
  zoomButtonPressed: { opacity: 0.6 },
  zoomButtonDisabled: { opacity: 0.3 },
  zoomButtonText: { color: colors.text, fontSize: 26, fontWeight: '700', lineHeight: 30 },
  zoomReadout: {
    backgroundColor: 'rgba(11,17,32,0.75)',
    borderRadius: radius.md,
    paddingHorizontal: spacing.sm,
    paddingVertical: spacing.xs,
    alignItems: 'center',
    minWidth: 48,
  },
  zoomReadoutLabel: { color: colors.textMuted, fontSize: 9, fontWeight: '700', letterSpacing: 1 },
  zoomReadoutValue: { color: colors.text, fontSize: 13, fontWeight: '700' },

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
