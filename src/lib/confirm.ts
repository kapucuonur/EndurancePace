import { Alert, Platform } from 'react-native';

/**
 * Cancel / destructive-confirm dialog that also works on web, where
 * react-native-web's `Alert.alert` is a silent no-op.
 */
export function confirmDestructive(
  title: string,
  body: string,
  confirmLabel: string,
  cancelLabel: string,
  onConfirm: () => void,
): void {
  if (Platform.OS === 'web') {
    if (window.confirm(`${title}\n\n${body}`)) onConfirm();
    return;
  }
  Alert.alert(title, body, [
    { text: cancelLabel, style: 'cancel' },
    { text: confirmLabel, style: 'destructive', onPress: onConfirm },
  ]);
}
