import { Stack } from 'expo-router';
import { StatusBar } from 'expo-status-bar';
import { SafeAreaProvider } from 'react-native-safe-area-context';
import { colors } from '../theme';

export default function RootLayout() {
  return (
    // Provided explicitly rather than relying on the navigator's internal fallback, so
    // useSafeAreaInsets is correct on the camera screen, which draws under the status bar.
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
  );
}
