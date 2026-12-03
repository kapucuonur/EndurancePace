import { Ionicons } from '@expo/vector-icons';
import * as Linking from 'expo-linking';
import { useLocalSearchParams } from 'expo-router';
import * as WebBrowser from 'expo-web-browser';
import { useEffect, useState } from 'react';
import { Platform, ScrollView, View } from 'react-native';

import { Button } from '@/components/ui/Button';
import { Card } from '@/components/ui/Card';
import { Screen } from '@/components/ui/Screen';
import { Text } from '@/components/ui/Text';
import { useT } from '@/i18n/useT';
import { confirmDestructive } from '@/lib/confirm';
import { timeAgo } from '@/lib/format';
import { useAppStore, useHuawei } from '@/store/useAppStore';
import { palette } from '@/theme/tokens';

/** Where the backend's /huawei/callback sends the native app back to. */
const NATIVE_RETURN_URL = 'endurancepace://huawei';
const REASONS = ['denied', 'expired_state', 'token_exchange_failed', 'not_configured'];

/** Outcome of the OAuth round-trip, from the callback's `?status=&reason=` query. */
type Returned = { status: string; reason?: string } | null;

export default function HuaweiScreen() {
  const t = useT();
  const huawei = useHuawei();
  const loadHuaweiStatus = useAppStore((s) => s.loadHuaweiStatus);
  const huaweiConnect = useAppStore((s) => s.huaweiConnect);
  const huaweiClaim = useAppStore((s) => s.huaweiClaim);
  const huaweiSync = useAppStore((s) => s.huaweiSync);
  const huaweiDisconnect = useAppStore((s) => s.huaweiDisconnect);

  // Web lands here after Huawei with the result in the query string.
  const params = useLocalSearchParams<{ status?: string; reason?: string; claim?: string }>();
  const [returned, setReturned] = useState<Returned>(
    params.status && !params.claim ? { status: params.status, reason: params.reason } : null,
  );

  /** The link only goes live once this signed-in app redeems the callback's claim. */
  const finish = async (status: string, reason?: string, claim?: string) => {
    if (status === 'connected' && claim) {
      const ok = await huaweiClaim(claim);
      setReturned(ok ? { status } : { status: 'error', reason: 'expired_state' });
    } else {
      setReturned({ status, reason });
    }
  };

  // Only on mount: the query string is the one-shot callback result.
  const [webClaim] = useState(params.status === 'connected' ? params.claim : undefined);
  useEffect(() => {
    if (!webClaim) {
      void loadHuaweiStatus();
      return;
    }
    void huaweiClaim(webClaim).then((ok) =>
      setReturned(ok ? { status: 'connected' } : { status: 'error', reason: 'expired_state' }),
    );
  }, [webClaim, huaweiClaim, loadHuaweiStatus]);

  const { status, loading, busy, lastSync, reconnect, error } = huawei;
  // An expired / errored link still exists: show it so it can be fixed or removed.
  const linked = status?.status != null;

  const onConnect = async () => {
    setReturned(null);
    if (Platform.OS === 'web') {
      const url = await huaweiConnect('web');
      if (url) window.location.assign(url);
      return;
    }
    const url = await huaweiConnect('native');
    if (!url) return;
    const res = await WebBrowser.openAuthSessionAsync(url, NATIVE_RETURN_URL);
    if (res.type === 'success') {
      const q = Linking.parse(res.url).queryParams ?? {};
      if (typeof q.status === 'string') {
        await finish(
          q.status,
          typeof q.reason === 'string' ? q.reason : undefined,
          typeof q.claim === 'string' ? q.claim : undefined,
        );
        return;
      }
    }
    await loadHuaweiStatus();
  };

  const onDisconnect = () =>
    confirmDestructive(
      t('huawei.disconnectTitle'),
      t('huawei.disconnectBody'),
      t('huawei.disconnect'),
      t('common.cancel'),
      () => {
        setReturned(null);
        void huaweiDisconnect();
      },
    );

  const returnedError =
    returned && returned.status !== 'connected'
      ? t(
          `huawei.reason.${REASONS.includes(returned.reason ?? '') ? returned.reason : 'unknown'}`,
        )
      : null;
  const needsPrivacy =
    status?.privacy === 'not_granted' || status?.privacy === 'not_huawei_user';
  const needsReconnect = linked && reconnect;

  return (
    <Screen edges={['left', 'right', 'bottom']}>
      <ScrollView contentContainerClassName="p-lg gap-lg pb-24">
        <View className="flex-row items-center gap-md">
          <View className="h-11 w-11 items-center justify-center rounded-xl bg-brand">
            <Ionicons name="fitness-outline" size={24} color="#fff" />
          </View>
          <View className="flex-1">
            <Text variant="title">{t('huawei.title')}</Text>
            <Text variant="caption" muted>
              {t('huawei.subtitle')}
            </Text>
          </View>
        </View>

        {returned?.status === 'connected' ? (
          <Banner tone="success" text={t('huawei.connectedBanner')} />
        ) : null}
        {returnedError ? <Banner tone="danger" text={returnedError} /> : null}
        {error ? <Banner tone="danger" text={error} /> : null}

        {loading && !status ? (
          <Text muted>{t('garmin.checking')}</Text>
        ) : status && !status.configured ? (
          <Card>
            <Text muted>{t('huawei.notConfigured')}</Text>
          </Card>
        ) : !linked ? (
          <View className="gap-md">
            <Card className="gap-sm">
              <Text variant="label">{t('huawei.whatWeImport')}</Text>
              <Text variant="caption" muted>
                {t('huawei.intro')}
              </Text>
              <View className="flex-row items-center gap-xs">
                <Ionicons name="lock-closed" size={14} color={palette.brand} />
                <Text variant="caption" muted className="flex-1">
                  {t('huawei.signInNote')}
                </Text>
              </View>
            </Card>
            <Button
              label={t('huawei.connect')}
              onPress={() => void onConnect()}
              loading={busy}
              disabled={busy || !status}
            />
          </View>
        ) : (
          <View className="gap-md">
            <Card className="gap-sm">
              <View className="flex-row items-center gap-sm">
                <View
                  className="h-2.5 w-2.5 rounded-full"
                  style={{
                    backgroundColor:
                      status?.status === 'active' ? palette.success : palette.warning,
                  }}
                />
                <Text variant="label">
                  {status?.status === 'active'
                    ? t('garmin.connected')
                    : t('huawei.reconnectTitle')}
                </Text>
              </View>
              <Text variant="caption" muted>
                {t('garmin.lastSync', { time: timeAgo(status?.lastSyncAt ?? null, t) })}
              </Text>
              {status?.lastError && status.status === 'error' ? (
                <Text variant="caption" className="text-warning">
                  {t('garmin.lastError', { error: status.lastError })}
                </Text>
              ) : null}
            </Card>

            {needsReconnect ? (
              <Card className="gap-sm">
                <Text variant="label">{t('huawei.reconnectTitle')}</Text>
                <Text variant="caption" muted>
                  {t('huawei.reconnectBody')}
                </Text>
                <Button
                  label={t('huawei.reconnect')}
                  onPress={() => void onConnect()}
                  loading={busy}
                  disabled={busy}
                />
              </Card>
            ) : (
              <>
                <Button
                  label={t('garmin.syncNow')}
                  onPress={() => void huaweiSync()}
                  loading={busy}
                  disabled={busy}
                />
                <Text variant="caption" muted className="text-center">
                  {t('garmin.syncNote')}
                </Text>
              </>
            )}

            {lastSync?.status === 'ok' ? (
              <Card className="gap-xs">
                <Text variant="label">{t('garmin.lastSyncLabel')}</Text>
                <Text variant="caption" muted>
                  {t('garmin.lastSyncResult', {
                    imported: lastSync.imported,
                    matched: lastSync.matched,
                    updated: lastSync.updated,
                  })}
                  {lastSync.skipped
                    ? t('garmin.skippedSuffix', { count: lastSync.skipped })
                    : ''}
                </Text>
              </Card>
            ) : null}
            {lastSync?.status === 'skipped' ? (
              <Text variant="caption" muted className="text-center">
                {t('garmin.syncedRecently')}
              </Text>
            ) : null}
          </View>
        )}

        {needsPrivacy ? (
          <Card className="gap-sm">
            <Text variant="label">{t('huawei.privacyTitle')}</Text>
            <Text variant="caption" muted>
              {t('huawei.privacyBody')}
            </Text>
            <Text variant="caption">{t('huawei.privacyAndroid')}</Text>
            <Text variant="caption">{t('huawei.privacyIos')}</Text>
          </Card>
        ) : null}

        {linked ? (
          <Button label={t('huawei.disconnect')} variant="ghost" onPress={onDisconnect} />
        ) : null}
      </ScrollView>
    </Screen>
  );
}

function Banner({ tone, text }: { tone: 'success' | 'danger'; text: string }) {
  const color = tone === 'success' ? palette.success : palette.danger;
  return (
    <View
      accessibilityRole="alert"
      className={`flex-row items-center gap-xs rounded-md px-md py-2 ${
        tone === 'success' ? 'bg-success/10' : 'bg-danger/10'
      }`}>
      <Ionicons
        name={tone === 'success' ? 'checkmark-circle' : 'alert-circle'}
        size={15}
        color={color}
      />
      <Text
        variant="caption"
        className={`flex-1 ${tone === 'success' ? 'text-success' : 'text-danger'}`}>
        {text}
      </Text>
    </View>
  );
}
