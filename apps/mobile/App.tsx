import NetInfo from '@react-native-community/netinfo';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { ActivityIndicator, AppState, Text, View } from 'react-native';
import { hasSession, loadTokens } from './src/api';
import { styles } from './src/components';
import { openDatabase, outboxCounts } from './src/db';
import type { Nav, Route } from './src/navigation';
import { NewOrderScreen, OrderScreen } from './src/order-screen';
import { AssetScreen, HomeScreen, LoginScreen, ScanScreen } from './src/screens';
import { onSyncChange, pullCache, syncOutbox } from './src/sync';
import { SyncScreen } from './src/sync-screen';

/**
 * App Técnico Offline-First (F7). Navegação interna por rotas nomeadas
 * (/login, /, /scan, /asset, /order-new, /order, /sync), sem expo-router.
 * Sessão/cache no SQLite permitem abrir e trabalhar sem rede; ao voltar a
 * conectividade o outbox sincroniza (retry exponencial) e o cache atualiza.
 */
export default function App() {
  const [ready, setReady] = useState(false);
  const [session, setSession] = useState(false);
  const [online, setOnline] = useState(false);
  const [stack, setStack] = useState<Route[]>([{ name: '/' }]);
  const [pendingCount, setPendingCount] = useState(0);
  const [conflictCount, setConflictCount] = useState(0);
  const wasOnline = useRef(false);
  const route = stack[stack.length - 1];

  const refreshBadges = useCallback(() => {
    void outboxCounts().then((counts) => {
      setPendingCount(counts.pending + counts.syncing);
      setConflictCount(counts.conflict);
    });
    setSession(hasSession());
  }, []);

  useEffect(() => {
    void (async () => {
      await openDatabase();
      const hadSession = await loadTokens();
      setSession(hadSession);
      setReady(true);
      refreshBadges();
      const state = await NetInfo.fetch();
      const isOnline = !!state.isConnected && state.isInternetReachable !== false;
      setOnline(isOnline);
      wasOnline.current = isOnline;
      if (isOnline && hadSession) {
        void syncOutbox({ force: true })
          .then(() => pullCache())
          .catch(() => undefined)
          .finally(refreshBadges);
      }
    })();
  }, [refreshBadges]);

  useEffect(() => onSyncChange(refreshBadges), [refreshBadges]);

  useEffect(() => {
    const unsubscribe = NetInfo.addEventListener((state) => {
      const isOnline = !!state.isConnected && state.isInternetReachable !== false;
      setOnline(isOnline);
      if (isOnline && !wasOnline.current && hasSession()) {
        // Internet voltou: força a fila (ignora backoff) e atualiza o cache.
        void syncOutbox({ force: true })
          .then(() => pullCache())
          .catch(() => undefined)
          .finally(refreshBadges);
      }
      wasOnline.current = isOnline;
    });
    return unsubscribe;
  }, [refreshBadges]);

  useEffect(() => {
    // Retries vencidos (next_retry_at) enquanto o app está aberto/online.
    const timer = setInterval(() => {
      if (wasOnline.current && hasSession()) {
        void syncOutbox().then(refreshBadges);
      }
    }, 30_000);
    const subscription = AppState.addEventListener('change', (state) => {
      if (state === 'active' && wasOnline.current && hasSession()) {
        void syncOutbox().then(refreshBadges);
      }
    });
    return () => {
      clearInterval(timer);
      subscription.remove();
    };
  }, [refreshBadges]);

  const nav = useMemo<Nav>(
    () => ({
      go: (next) => setStack((prev) => [...prev, next]),
      back: () => setStack((prev) => (prev.length > 1 ? prev.slice(0, -1) : prev)),
      online,
      pendingCount,
      conflictCount,
      refreshBadges,
    }),
    [online, pendingCount, conflictCount, refreshBadges],
  );

  if (!ready) {
    return (
      <View style={[styles.screen, { alignItems: 'center', justifyContent: 'center', gap: 12 }]}>
        <ActivityIndicator />
        <Text style={styles.text}>Abrindo banco local…</Text>
      </View>
    );
  }

  switch (route.name) {
    case '/login':
      return <LoginScreen nav={nav} onLoggedIn={() => setSession(true)} />;
    case '/scan':
      return <ScanScreen nav={nav} />;
    case '/sync':
      return <SyncScreen nav={nav} session={session} />;
    case '/asset':
      return <AssetScreen nav={nav} asset={route.asset} warrantyAlert={route.warrantyAlert} />;
    case '/order-new':
      return <NewOrderScreen nav={nav} asset={route.asset} />;
    case '/order':
      return <OrderScreen nav={nav} orderRef={route.orderRef} />;
    default:
      return <HomeScreen nav={nav} session={session} />;
  }
}
