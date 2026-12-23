import { useCallback, useEffect, useState } from 'react';
import { ScrollView, Text, View } from 'react-native';
import { Badge, Btn, Card, Muted, Notice, styles, Title } from './components';
import { getMeta, listOutbox, requeueMutation } from './db';
import type { Nav } from './navigation';
import { onSyncChange, pullCache, syncOutbox } from './sync';
import {
  formatDateTime,
  OUTBOX_LABELS,
  type OutboxMutation,
  type OutboxStatus,
} from './types';

const STATUS_LABELS: Record<OutboxStatus, string> = {
  pending: 'Pendentes',
  syncing: 'Enviando',
  synced: 'Enviados',
  conflict: 'Com conflito',
};

function MutationCard({
  mutation,
  onResend,
}: {
  mutation: OutboxMutation;
  onResend: (mutation: OutboxMutation) => void;
}) {
  const payloadHint =
    typeof mutation.payload.fileName === 'string'
      ? mutation.payload.fileName
      : typeof (mutation.payload.body as Record<string, unknown> | undefined)?.status === 'string'
        ? `status → ${String((mutation.payload.body as Record<string, unknown>).status)}`
        : mutation.entity_id.slice(0, 8);
  return (
    <Card>
      <View style={styles.row}>
        <Text style={styles.subtitle}>{OUTBOX_LABELS[mutation.type]}</Text>
        <Badge
          label={mutation.status}
          tone={
            mutation.status === 'synced'
              ? 'ok'
              : mutation.status === 'conflict'
                ? 'error'
                : 'warn'
          }
        />
      </View>
      <Muted>
        {payloadHint} · tentativas {mutation.attempts} · criado em{' '}
        {formatDateTime(mutation.created_at)}
      </Muted>
      <Muted>client_mutation_id: {mutation.client_mutation_id}</Muted>
      {mutation.next_retry_at && mutation.status === 'pending' && (
        <Muted>Próximo retry automático: {formatDateTime(mutation.next_retry_at)}</Muted>
      )}
      {mutation.last_error && <Notice kind="error">{mutation.last_error}</Notice>}
      {(mutation.status === 'conflict' || mutation.status === 'pending') && (
        <Btn label="Reenviar agora" kind="secondary" onPress={() => onResend(mutation)} />
      )}
    </Card>
  );
}

// ---------------------------------------------------------------- /sync
export function SyncScreen({ nav, session }: { nav: Nav; session: boolean }) {
  const [mutations, setMutations] = useState<OutboxMutation[]>([]);
  const [message, setMessage] = useState<string | null>(null);
  const [lastSyncAt, setLastSyncAt] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const load = useCallback(async () => {
    setMutations(await listOutbox());
    setLastSyncAt(await getMeta('erp.lastSyncAt'));
  }, []);

  useEffect(() => {
    void load();
    return onSyncChange(() => void load());
  }, [load]);

  const runSync = async () => {
    setBusy(true);
    setMessage(null);
    try {
      const summary = await syncOutbox({ force: true });
      setMessage(summary.message);
      if (summary.authRequired) nav.go({ name: '/login' });
      else if (nav.online && session) await pullCache().catch(() => undefined);
    } finally {
      setBusy(false);
      await load();
      nav.refreshBadges();
    }
  };

  const resend = async (mutation: OutboxMutation) => {
    await requeueMutation(mutation.client_mutation_id);
    await load();
    nav.refreshBadges();
    await runSync();
  };

  const groups: OutboxStatus[] = ['conflict', 'pending', 'syncing', 'synced'];
  const counts = groups.map((status) => ({
    status,
    total: mutations.filter((m) => m.status === status).length,
  }));

  return (
    <ScrollView style={styles.screen} contentContainerStyle={styles.content}>
      <Title>Status de sincronização</Title>
      <View style={styles.row}>
        <Badge label={nav.online ? 'Online' : 'Offline'} tone={nav.online ? 'ok' : 'warn'} />
        {counts.map(({ status, total }) => (
          <Badge
            key={status}
            label={`${STATUS_LABELS[status]}: ${total}`}
            tone={status === 'conflict' && total > 0 ? 'error' : status === 'synced' ? 'ok' : 'warn'}
          />
        ))}
        <Btn label="Voltar" kind="secondary" onPress={nav.back} />
      </View>
      {lastSyncAt && <Muted>Última sincronização: {formatDateTime(lastSyncAt)}</Muted>}
      {message && <Notice kind="ok">{message}</Notice>}
      {!session && (
        <Notice kind="warn">Sem sessão: faça login para enviar a fila. Nada é perdido offline.</Notice>
      )}
      <Btn
        label={busy ? 'Sincronizando…' : 'Sincronizar agora'}
        disabled={busy}
        onPress={() => void runSync()}
      />
      {mutations.length === 0 && (
        <Card>
          <Muted>Fila vazia — nenhuma mutation local registrada.</Muted>
        </Card>
      )}
      {groups.map((status) => {
        const items = mutations.filter((m) => m.status === status);
        if (!items.length) return null;
        const shown = status === 'synced' ? [...items].reverse().slice(0, 20) : items;
        return (
          <View key={status} style={{ gap: 12 }}>
            <Text style={styles.subtitle}>
              {STATUS_LABELS[status]} ({items.length})
            </Text>
            {shown.map((mutation) => (
              <MutationCard
                key={mutation.client_mutation_id}
                mutation={mutation}
                onResend={(m) => void resend(m)}
              />
            ))}
            {status === 'synced' && items.length > shown.length && (
              <Muted>Mostrando os {shown.length} enviados mais recentes.</Muted>
            )}
          </View>
        );
      })}
    </ScrollView>
  );
}
