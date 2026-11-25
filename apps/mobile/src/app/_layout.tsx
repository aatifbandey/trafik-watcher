import { Stack } from 'expo-router';
import { StatusBar } from 'expo-status-bar';
import { StyleSheet } from 'react-native';
import { GestureHandlerRootView } from 'react-native-gesture-handler';
import { SafeAreaProvider } from 'react-native-safe-area-context';
import { colors } from '../theme';

export default function RootLayout() {
  return (
    // Required by react-native-gesture-handler, which the camera screen's pinch-to-zoom
    // uses. Stated here rather than assumed from expo-router's own tree: without it the
    // gesture silently never fires on Android, which looks like a broken feature rather
    // than missing setup.
    <GestureHandlerRootView style={styles.root}>
      {/*
        Provided explicitly rather than relying on the navigator's internal fallback, so
        useSafeAreaInsets is correct on the camera screen, which draws under the status bar.
      */}
      <SafeAreaProvider>
        <StatusBar style="light" />
        <Stack
          screenOptions={{
            headerStyle: { backgroundColor: colors.bg },
            headerTitleStyle: { color: colors.text },
            headerTintColor: colors.accent,
            contentStyle: { backgroundColor: colors.bg },
          }}
        >
          <Stack.Screen name="index" options={{ title: 'Trafik Watcher' }} />
          <Stack.Screen
            name="record"
            options={{
              title: 'Record Violation',
              // Full-bleed camera: the header would otherwise crop the preview.
              headerShown: false,
              animation: 'fade',
            }}
          />
          <Stack.Screen name="review" options={{ title: 'Report', headerBackVisible: false }} />
        </Stack>
      </SafeAreaProvider>
    </GestureHandlerRootView>
  );
}

const styles = StyleSheet.create({
  root: { flex: 1 },
});
