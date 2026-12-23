import { CameraView, useCameraPermissions } from 'expo-camera';
import { useCallback, useEffect, useRef, useState } from 'react';
import { Alert, Image, Platform, ScrollView, StyleSheet, Text, View } from 'react-native';
import { ApiError, API_URL, errorMessage, getClaims, getRoles, login, logout } from './api';
import {
  Badge,
  Btn,
  Card,
  Field,
  formatAddress,
  Muted,
  Notice,
  RouteButton,
  styles,
  Title,
} from './components';
import {
  getCustomer,
  getLocation,
  getMeta,
  listLocationsForCustomer,
  listOrders,
  listOrdersForAsset,
} from './db';
import type { Nav } from './navigation';
import { lookupByQrToken, pullBySerial, pullCache, pullLocations, syncOutbox, type QrLookup } from './sync';
import {
  formatDate,
  formatDateTime,
  isWarrantyActive,
  STATUS_LABELS,
  type Asset,
  type Customer,
  type ServiceLocation,
  type ServiceOrder,
  type WarrantyAlert,
} from './types';

// ---------------------------------------------------------------- /login
export function LoginScreen({ nav, onLoggedIn }: { nav: Nav; onLoggedIn: () => void }) {
  const [tenantSlug, setTenantSlug] = useState('');
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    void (async () => {
      setTenantSlug((await getMeta('erp.tenantSlug')) ?? '');
      setEmail((await getMeta('erp.email')) ?? '');
    })();
  }, []);

  const submit = async () => {
    setBusy(true);
    setError(null);
    try {
      await login({ tenantSlug: tenantSlug.trim(), email: email.trim(), password });
      if (!getRoles().some((role) => role !== 'customer')) {
        await logout();
        setError('Este usuário é cliente e não tem acesso ao app do técnico. Use o link/QR do equipamento.');
        return;
      }
      onLoggedIn();
      nav.go({ name: '/' });
      void syncOutbox({ force: true })
        .then(() => pullCache())
        .catch(() => undefined)
        .finally(() => nav.refreshBadges());
    } catch (err) {
      setError(
        err instanceof ApiError && err.status === 401
          ? 'Empresa, e-mail ou senha inválidos (ou usuário inativo). Confira e tente de novo.'
          : errorMessage(err),
      );
    } finally {
      setBusy(false);
    }
  };

  return (
    <ScrollView style={styles.screen} contentContainerStyle={styles.content}>
      <Title>ERP — App do Técnico</Title>
      <Muted>API: {API_URL}</Muted>
      <Card>
        <Field label="Empresa (tenantSlug)" value={tenantSlug} onChangeText={setTenantSlug} autoCapitalize="none" />
        <Field label="E-mail" value={email} onChangeText={setEmail} keyboardType="email-address" autoCapitalize="none" />
        <Field label="Senha" value={password} onChangeText={setPassword} secureTextEntry />
        {error && <Notice kind="error">{error}</Notice>}
        <Btn label={busy ? 'Entrando…' : 'Entrar'} disabled={busy} onPress={() => void submit()} />
      </Card>
      <Muted>
        Sem rede? Se já houve login neste aparelho, volte e trabalhe offline — a fila sincroniza
        quando a internet voltar.
      </Muted>
      <Btn label="Voltar (modo offline)" kind="secondary" onPress={nav.back} />
    </ScrollView>
  );
}

// ---------------------------------------------------------------- / (OS)
export function HomeScreen({ nav, session }: { nav: Nav; session: boolean }) {
  const [orders, setOrders] = useState<ServiceOrder[]>([]);
  const [message, setMessage] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const load = useCallback(async () => {
    setOrders(await listOrders());
  }, []);

  useEffect(() => {
    void load();
  }, [load, nav.pendingCount, nav.conflictCount]);

  const refresh = async () => {
    setBusy(true);
    setMessage(null);
    try {
      const summary = await syncOutbox({ force: true });
      if (nav.online && session) await pullCache();
      setMessage(summary.message);
    } catch (err) {
      setMessage(errorMessage(err));
    } finally {
      setBusy(false);
      await load();
      nav.refreshBadges();
    }
  };

  const claims = getClaims();
  return (
    <ScrollView style={styles.screen} contentContainerStyle={styles.content}>
      <Title>Ordens de serviço</Title>
      <View style={styles.row}>
        <Badge label={nav.online ? 'Online' : 'Offline'} tone={nav.online ? 'ok' : 'warn'} />
        {nav.pendingCount > 0 && <Badge label={`${nav.pendingCount} pendente(s)`} tone="warn" />}
        {nav.conflictCount > 0 && <Badge label={`${nav.conflictCount} conflito(s)`} tone="error" />}
        {claims && <Muted>{claims.roles.join(', ')}</Muted>}
      </View>
      {message && <Notice kind="ok">{message}</Notice>}
      <View style={styles.row}>
        <Btn label="Escanear QR (/scan)" onPress={() => nav.go({ name: '/scan' })} />
        <Btn label="Sincronização (/sync)" kind="secondary" onPress={() => nav.go({ name: '/sync' })} />
      </View>
      <View style={styles.row}>
        <Btn
          label={busy ? 'Atualizando…' : 'Sincronizar / atualizar'}
          kind="secondary"
          disabled={busy}
          onPress={() => void refresh()}
        />
        {session ? (
          <Btn
            label="Sair"
            kind="secondary"
            onPress={() => {
              const doLogout = () =>
                void logout().then(() => {
                  nav.refreshBadges();
                  nav.go({ name: '/login' });
                });
              const queued = nav.pendingCount + nav.conflictCount;
              if (queued > 0) {
                // Logout limpa so os tokens (SecureStore); cache/outbox ficam
                // no aparelho e sincronizam no proximo login.
                Alert.alert(
                  'Sair com fila pendente?',
                  `Há ${queued} item(ns) aguardando sincronização. Eles ficam salvos neste aparelho e serão enviados após o próximo login.`,
                  [
                    { text: 'Cancelar', style: 'cancel' },
                    { text: 'Sair mesmo assim', onPress: doLogout },
                  ],
                );
              } else {
                doLogout();
              }
            }}
          />
        ) : (
          <Btn label="Fazer login" kind="secondary" onPress={() => nav.go({ name: '/login' })} />
        )}
      </View>
      {orders.length === 0 && (
        <Card>
          <Muted>
            Nenhuma OS no cache local. Faça login online para baixar, ou escaneie o QR do
            equipamento.
          </Muted>
        </Card>
      )}
      {orders.map((order) => (
        <Card key={order.id}>
          <View style={styles.row}>
            <Text style={styles.subtitle}>
              {order.code ? `OS #${order.code}` : 'OS nova (offline)'}
            </Text>
            <Badge label={STATUS_LABELS[order.status]} tone="muted" />
            {order.dirty && <Badge label="não sincronizada" tone="warn" />}
          </View>
          <Text style={styles.text}>{order.customer_name ?? order.customer_id}</Text>
          <Muted>
            {order.asset_serial_number ? `Série ${order.asset_serial_number} · ` : ''}
            {order.reported_issue ?? 'Sem defeito relatado'}
          </Muted>
          <Muted>Aberta em {formatDateTime(order.opened_at)}</Muted>
          <Btn
            label="Executar / editar OS"
            kind="secondary"
            onPress={() => nav.go({ name: '/order', orderRef: order.id })}
          />
        </Card>
      ))}
    </ScrollView>
  );
}

// ---------------------------------------------------------------- /scan
export function ScanScreen({ nav }: { nav: Nav }) {
  const [permission, requestPermission] = useCameraPermissions();
  const [manualToken, setManualToken] = useState('');
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState<QrLookup | null>(null);
  const scannedRef = useRef<string | null>(null);
  const cameraAvailable = Platform.OS !== 'web';

  const lookup = useCallback(async (token: string) => {
    const clean = token.trim();
    if (!clean || busy) return;
    setBusy(true);
    try {
      const found = await lookupByQrToken(clean);
      if (!found.asset) scannedRef.current = null;
      setResult(found);
      if (found.asset) {
        nav.go({ name: '/asset', asset: found.asset, warrantyAlert: found.warrantyAlert });
      }
    } finally {
      setBusy(false);
    }
  }, [busy, nav]);

  return (
    <ScrollView style={styles.screen} contentContainerStyle={styles.content}>
      <Title>Escanear QR do equipamento</Title>
      <View style={styles.row}>
        <Badge label={nav.online ? 'Online' : 'Offline — busca no cache'} tone={nav.online ? 'ok' : 'warn'} />
        <Btn label="Voltar" kind="secondary" onPress={nav.back} />
      </View>
      {cameraAvailable && permission?.granted ? (
        <View style={localStyles.cameraBox}>
          <CameraView
            style={localStyles.camera}
            facing="back"
            barcodeScannerSettings={{ barcodeTypes: ['qr'] }}
            onBarcodeScanned={({ data }) => {
              if (scannedRef.current === data) return;
              scannedRef.current = data;
              void lookup(data);
            }}
          />
        </View>
      ) : (
        <Card>
          <Muted>
            {cameraAvailable
              ? 'Permita a câmera para ler o QR Code do equipamento.'
              : 'Câmera indisponível neste ambiente — use a entrada manual.'}
          </Muted>
          {cameraAvailable && (
            <Btn label="Permitir câmera" onPress={() => void requestPermission()} />
          )}
        </Card>
      )}
      <Card>
        <Field
          label="qr_token (entrada manual)"
          value={manualToken}
          onChangeText={setManualToken}
          placeholder="Cole o token opaco do QR"
          autoCapitalize="none"
        />
        <Btn
          label={busy ? 'Buscando…' : 'Buscar equipamento'}
          disabled={busy || !manualToken.trim()}
          onPress={() => void lookup(manualToken)}
        />
      </Card>
      {result?.error && <Notice kind="error">{result.error}</Notice>}
      {result?.publicInfo && (
        <Card>
          <Text style={styles.subtitle}>Equipamento identificado (dados mascarados)</Text>
          <Text style={styles.text}>
            {[result.publicInfo.asset.brand, result.publicInfo.asset.model]
              .filter(Boolean)
              .join(' ') || result.publicInfo.asset.category || 'Equipamento'}
          </Text>
          <Muted>
            Série {result.publicInfo.asset.serial_number_masked} · Cliente{' '}
            {result.publicInfo.customer.name_masked} · {result.publicInfo.tenant.name}
          </Muted>
          <Notice kind="warn">
            Este equipamento ainda não está no cache do aparelho. Faça login e sincronize para
            baixar o cadastro e poder abrir a OS.
          </Notice>
          <Btn label="Fazer login" onPress={() => nav.go({ name: '/login' })} />
        </Card>
      )}
    </ScrollView>
  );
}

// ---------------------------------------------------------------- /asset
export function AssetScreen({
  nav,
  asset,
  warrantyAlert,
}: {
  nav: Nav;
  asset: Asset;
  warrantyAlert: WarrantyAlert | null;
}) {
  const [history, setHistory] = useState<ServiceOrder[]>([]);
  const [customer, setCustomer] = useState<Customer | null>(null);
  const [location, setLocation] = useState<ServiceLocation | null>(null);
  const [alert, setAlert] = useState<WarrantyAlert | null>(warrantyAlert);

  const load = useCallback(async () => {
    setHistory(await listOrdersForAsset(asset.id));
    setCustomer(await getCustomer(asset.customer_id));
    let loc = await getLocation(asset.service_location_id);
    if (!loc) {
      const locations = await listLocationsForCustomer(asset.customer_id);
      loc = locations.find((l) => l.is_primary) ?? locations[0] ?? null;
    }
    setLocation(loc);
  }, [asset]);

  useEffect(() => {
    void load();
    if (nav.online) {
      void (async () => {
        try {
          const data = await pullBySerial(asset.serial_number);
          setAlert(data.warranty_alert);
          await pullLocations(asset.customer_id).catch(() => []);
          await load();
        } catch {
          // offline/erro: segue com o cache
        }
      })();
    }
  }, [asset.id]);

  const openOrder = history.find(
    (order) => !['concluida', 'entregue', 'cancelada'].includes(order.status),
  );
  const assetWarranty = isWarrantyActive(asset.warranty_until);

  return (
    <ScrollView style={styles.screen} contentContainerStyle={styles.content}>
      <Title>{[asset.brand, asset.model].filter(Boolean).join(' ') || 'Equipamento'}</Title>
      <View style={styles.row}>
        <Badge label={asset.status} tone="muted" />
        {alert && <Badge label="Garantia de OS ativa" tone="ok" />}
        {assetWarranty && <Badge label="Garantia do equipamento ativa" tone="ok" />}
        <Btn label="Voltar" kind="secondary" onPress={nav.back} />
      </View>
      <Card>
        <Text style={styles.text}>Série: {asset.serial_number}</Text>
        {asset.category && <Muted>Categoria: {asset.category}</Muted>}
        {asset.description && <Muted>{asset.description}</Muted>}
        <Muted>Cliente: {customer?.name ?? asset.customer_id}</Muted>
        {asset.warranty_until && (
          <Muted>Garantia do equipamento até {formatDate(asset.warranty_until)}</Muted>
        )}
        {alert && (
          <Notice kind="ok">
            Retorno em garantia: OS #{alert.parent_code} concluída em{' '}
            {formatDate(alert.completed_at)}, garantia até {formatDate(alert.warranty_until)}.
            A nova OS será vinculada automaticamente ao sincronizar.
          </Notice>
        )}
      </Card>
      <Card>
        <Text style={styles.subtitle}>Local de atendimento</Text>
        <Muted>{location ? formatAddress(location) || location.label || 'Sem endereço' : 'Local não baixado no cache.'}</Muted>
        <RouteButton location={location} />
      </Card>
      <View style={styles.row}>
        <Btn label="Iniciar nova OS" onPress={() => nav.go({ name: '/order-new', asset })} />
        {openOrder && (
          <Btn
            label={`Editar OS aberta${openOrder.code ? ` #${openOrder.code}` : ''}`}
            kind="secondary"
            onPress={() => nav.go({ name: '/order', orderRef: openOrder.id })}
          />
        )}
      </View>
      <Text style={styles.subtitle}>Histórico de OS</Text>
      {history.length === 0 && <Muted>Nenhuma OS no cache para este equipamento.</Muted>}
      {history.map((order) => (
        <Card key={order.id}>
          <View style={styles.row}>
            <Text style={styles.subtitle}>{order.code ? `OS #${order.code}` : 'OS offline'}</Text>
            <Badge label={STATUS_LABELS[order.status]} tone="muted" />
            {order.dirty && <Badge label="não sincronizada" tone="warn" />}
            {isWarrantyActive(order.warranty_until) && <Badge label="em garantia" tone="ok" />}
          </View>
          <Muted>
            {formatDateTime(order.opened_at)} · {order.reported_issue ?? '—'}
          </Muted>
          {order.technical_report && <Muted>Parecer: {order.technical_report}</Muted>}
          <Btn
            label="Abrir OS"
            kind="secondary"
            onPress={() => nav.go({ name: '/order', orderRef: order.id })}
          />
        </Card>
      ))}
    </ScrollView>
  );
}

export function AttachmentThumb({ uri }: { uri: string }) {
  return <Image source={{ uri }} style={localStyles.thumb} resizeMode="cover" />;
}

const localStyles = StyleSheet.create({
  cameraBox: { height: 320, borderRadius: 12, overflow: 'hidden' },
  camera: { flex: 1 },
  thumb: { width: 72, height: 72, borderRadius: 8 },
});
