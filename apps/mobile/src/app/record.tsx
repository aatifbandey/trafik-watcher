import { CameraView, useCameraPermissions, type LensInfo } from 'expo-camera';
import { useRouter } from 'expo-router';
import { useCallback, useEffect, useRef, useState } from 'react';
import { ActivityIndicator, Platform, Pressable, StyleSheet, Text, View } from 'react-native';
import { GestureDetector, usePinchGesture } from 'react-native-gesture-handler';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import {
  AUTO_ZOOM_DIGITAL,
  AUTO_ZOOM_WITH_TELEPHOTO,
  MAX_CLIP_MS,
  MIN_CLIP_MS,
} from '../config';
import { colors, radius, spacing } from '../theme';

const TICK_MS = 100;

/**
 * The iOS `deviceType` for the telephoto lens.
 *
 * Switching to it is the one form of "zoom" here that actually resolves more detail
 * instead of enlarging a crop, which is exactly what a number plate needs. There is no
 * Android equivalent — `selectedLens` and `getAvailableLensesAsync` are both iOS-only — so
 * Android falls back to digital zoom.
 *
 * This was briefly removed in favour of digital zoom from the default camera, to make the
 * frame widenable. Real footage settled it: the image was visibly worse at the same
 * apparent framing, because a digital crop enlarges pixels the telephoto would have
 * resolved. The optics win, and the cost is accepted below.
 *
 * KNOWN LIMITATION, deliberately accepted: `zoom` is a fraction of the *selected* lens's
 * range, so sitting on the telephoto at `AUTO_ZOOM_WITH_TELEPHOTO = 0` means the frame
 * cannot be widened — the `−` button is correctly disabled, because there is nothing below
 * this lens's own field of view.
 *
 * The repair is NOT a button that switches back to a wider lens. Recording begins moments
 * after this screen opens, so such a control would be live during the recording, and while
 * expo-camera documents nothing about changing `selectedLens` mid-recording, it does say
 * under `recordAsync` that "Flipping camera during a recording results in stopping it".
 * A lens switch is also a capture-device change, so a stray tap would likely cost the whole
 * clip. The fix, if the narrow frame proves a problem in use, is a framing window *before*
 * `recordAsync` is called, where lens choice is safe.
 */
const TELEPHOTO_DEVICE_TYPE = 'AVCaptureDeviceTypeBuiltInTelephotoCamera';

/**
 * How long to wait for the preview to come back after switching lenses before giving up
 * and recording anyway.
 *
 * A bound, not a delay: the wait ends as soon as `onCameraReady` fires again. Starting
 * `recordAsync` while the capture session is still reconfiguring is the failure this
 * avoids, and never starting at all because the callback did not re-fire would be worse
 * than a slightly early start.
 */
const LENS_SETTLE_TIMEOUT_MS = 1200;

/**
 * Pause between setting the zoom and starting the recording.
 *
 * `zoom` is a React prop, so it reaches the native view a render later. The expo-camera
 * docs say nothing about whether changing it mid-recording takes effect, so the zoom is
 * applied *before* `recordAsync` rather than during — which only works if the prop has
 * actually landed first.
 */
const ZOOM_SETTLE_MS = 250;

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
  // Separate one-shot guard for the zoom/lens setup. It cannot share hasStartedRef,
  // because selecting a lens makes the preview reconfigure and fire onCameraReady a
  // second time — which must not restart the setup it was triggered by.
  const hasPreparedRef = useRef(false);
  // Resolvers waiting for the *next* onCameraReady, used to tell when a lens switch has
  // finished reconfiguring the capture session.
  const readyWaitersRef = useRef<(() => void)[]>([]);

  const [isReady, setIsReady] = useState(false);
  // iOS-only. Left undefined on Android and on iPhones with no telephoto lens, which makes
  // expo-camera keep the default camera for the current position.
  const [selectedLens, setSelectedLens] = useState<string | undefined>(undefined);
  /**
   * Which lens was used, and what else the hardware offered.
   *
   * Mirrored in a ref so startRecording's closure can read it — that closure is built
   * before the lens is chosen, so a state value would always read as undefined.
   *
   * Carries the available lenses too, not just the chosen one, because that is what
   * separates "this phone has no telephoto, so the optics were the limit" from "it had one
   * and the framing was still wrong" when `plateWidthPx` comes back small.
   */
  const lensRef = useRef<string | undefined>(undefined);
  // What auto-zoom did, shown on screen so a misframed clip can be explained afterwards.
  const [autoZoomNote, setAutoZoomNote] = useState<string | null>(null);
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
          // Read from the ref for the same reason as zoom: this closure was built when
          // recording started. Empty string rather than undefined, because router params
          // are strings and an absent key would read as "no lens info" on the other side.
          lens: lensRef.current ?? '',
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

  /**
   * Marks the preview live and releases anything waiting on a reconfiguration.
   *
   * Fires more than once per mount: selecting a lens tears the capture session down and
   * builds it again, and this is the only signal expo-camera gives that it came back.
   */
  const handleCameraReady = useCallback(() => {
    setIsReady(true);
    const waiters = readyWaitersRef.current;
    readyWaitersRef.current = [];
    waiters.forEach((resolve) => resolve());
  }, []);

  /** Resolves on the next `onCameraReady`, or after `timeoutMs`, whichever comes first. */
  const waitForCameraReady = useCallback((timeoutMs: number) => {
    return new Promise<void>((resolve) => {
      const timer = setTimeout(resolve, timeoutMs);
      readyWaitersRef.current.push(() => {
        clearTimeout(timer);
        resolve();
      });
    });
  }, []);

  /**
   * Frame tightly, then record — in that order.
   *
   * The order is the whole point. This screen used to call `recordAsync` the instant the
   * preview was live, which meant the zoom could only ever be changed *during* a
   * recording, and expo-camera documents nothing about whether that takes effect. Doing
   * the framing first and accepting a short pre-roll sidesteps the question entirely.
   *
   * Optical is preferred over digital wherever the hardware offers it: the telephoto lens
   * resolves detail that a digital crop can only enlarge, and a plate is precisely the
   * fine detail that distinction decides. Confirmed against real footage — see
   * TELEPHOTO_DEVICE_TYPE.
   */
  const prepareAndStart = useCallback(async () => {
    if (hasPreparedRef.current) return;
    hasPreparedRef.current = true;

    let digitalZoom = AUTO_ZOOM_DIGITAL;
    let note = `Auto-zoom ${Math.round(AUTO_ZOOM_DIGITAL * 100)}%`;

    // Both the lens query and the selectedLens prop are iOS-only; on Android this block
    // is skipped and the digital fallback above stands.
    if (Platform.OS === 'ios') {
      try {
        const lenses: LensInfo[] = (await cameraRef.current?.getAvailableLensesAsync()) ?? [];
        const available = lenses.map((lens) => lens.localizedName).join(', ');
        const telephoto = lenses.find((lens) => lens.deviceType === TELEPHOTO_DEVICE_TYPE);

        if (telephoto) {
          setSelectedLens(telephoto.deviceType);
          digitalZoom = AUTO_ZOOM_WITH_TELEPHOTO;
          note = telephoto.localizedName;
          lensRef.current = `${telephoto.localizedName}; available: ${available}`;
          await waitForCameraReady(LENS_SETTLE_TIMEOUT_MS);
        } else if (available) {
          // No telephoto to switch to, so the digital fallback stands — but record what the
          // phone does have, since that is what explains a small plateWidthPx.
          lensRef.current = `default; available: ${available}`;
        }
      } catch {
        // A device that cannot list its lenses still records perfectly well on the default
        // one. Falling through to digital zoom is the right outcome, not an error worth
        // showing at the roadside.
      }
    }

    applyZoom(digitalZoom);
    setAutoZoomNote(note);

    await new Promise((resolve) => setTimeout(resolve, ZOOM_SETTLE_MS));

    void startRecording();
  }, [applyZoom, startRecording, waitForCameraReady]);

  // Begin as soon as the preview is live — the user already committed by tapping
  // "Report Violation", so a second tap to start would only lose footage.
  useEffect(() => {
    if (isReady && permission?.granted) {
      void prepareAndStart();
    }
  }, [isReady, permission?.granted, prepareAndStart]);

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
    // Cleared as well, so a retry re-runs the lens and zoom setup rather than recording
    // at whatever framing the failed attempt left behind.
    hasPreparedRef.current = false;
    setElapsedMs(0);
    setError(null);
    void prepareAndStart();
  }, [prepareAndStart]);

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
          /*
           * The single most important number in this app.
           *
           * It was "720p", and every stored report confirmed the cost: frames arrived
           * 720x1280, so a licence plate 6% of the frame's width was 47 pixels across and
           * the reader answered "too blurred to read any characters" — which at that size
           * is indistinguishable from "too few pixels to be any sharper".
           *
           * Asking for the top tier rather than a specific one because the docs say "If
           * the chosen quality is not available for a device, the highest available is
           * chosen" — and because these tiers are documented as `Android only` for 16:9,
           * so what iOS does with them is not promised. The honest way to find out is to
           * ask for the most and read `debug.yolo.frameSizes` on the next report.
           *
           * This costs upload bytes, not model tokens: the vision call downscales to
           * VISION_FRAME_MAX_PX either way, while the plate stage crops at native
           * resolution — so the extra pixels land exactly where they are needed and
           * nowhere else. The server's per-frame cap was raised to match.
           */
          videoQuality="2160p"
          // 0..1, a fraction of the SELECTED lens's maximum zoom — not a magnification
          // factor, and not spanning the whole camera system when a lens is pinned below.
          zoom={zoom}
          // iOS-only, and undefined until the telephoto lens is found and chosen. An
          // unrecognised or absent value makes expo-camera fall back to the default
          // camera for this position, so there is no bad state to guard against.
          selectedLens={selectedLens}
          // Audio is never analysed, so recording silently avoids asking for the microphone.
          mute
          onCameraReady={handleCameraReady}
        />

        <View style={[styles.topBar, { paddingTop: insets.top + spacing.sm }]}>
          <View style={styles.recordingPill}>
            <View style={[styles.recDot, !isRecording && styles.recDotIdle]} />
            <Text style={styles.recordingText}>
              {isRecording ? `REC  ${remainingSeconds}s left` : 'Framing…'}
            </Text>
          </View>

          {/*
            Says which of the two mechanisms actually fired — the lens's own name when the
            telephoto was selected, the digital percentage otherwise. Worth the pixels
            because the two look identical through the viewfinder but behave differently:
            only one of them is resolving real detail, and only one of them leaves the
            frame widenable.
          */}
          {autoZoomNote && (
            <View style={styles.lensPill}>
              <Text style={styles.lensText}>{autoZoomNote}</Text>
            </View>
          )}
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
          {/*
            Tapping the readout drops straight to this lens's minimum. The fast path that
            matters: a rider leaving the shot is a problem measured in a second or two, and
            three taps of the minus button is slower than the rider.

            Labelled "min", never "widest". When the telephoto is pinned, zoom 0 is that
            lens's own field of view and still narrower than the camera system can go —
            calling it the widest view would be false.
          */}
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={`Zoom is ${zoomPercent} percent of this lens's maximum. Tap for its minimum.`}
            disabled={zoom === 0}
            onPress={() => applyZoom(0)}
            style={styles.zoomReadout}
          >
            <Text style={styles.zoomReadoutLabel}>ZOOM</Text>
            {/* Percent of the selected lens's maximum, because that is the only honest unit
                the camera gives us — see PINCH_RANGE_PER_SCALE. */}
            <Text style={styles.zoomReadoutValue}>{zoomPercent}%</Text>
            <Text style={styles.zoomReadoutHint}>{zoom === 0 ? 'min' : 'tap = min'}</Text>
          </Pressable>
          <ZoomButton
            label="−"
            accessibilityLabel="Zoom out"
            // Correctly dead at 0: there is nothing below the selected lens's own field of
            // view, and when the telephoto is pinned that is where auto-zoom starts. See
            // the KNOWN LIMITATION note on TELEPHOTO_DEVICE_TYPE.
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
  lensPill: {
    marginTop: spacing.xs,
    backgroundColor: 'rgba(11,17,32,0.6)',
    paddingHorizontal: spacing.sm,
    paddingVertical: spacing.xs,
    borderRadius: radius.pill,
  },
  lensText: { color: colors.textMuted, fontSize: 11, letterSpacing: 0.4 },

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
  zoomReadoutHint: { color: colors.textMuted, fontSize: 8, letterSpacing: 0.3 },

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
