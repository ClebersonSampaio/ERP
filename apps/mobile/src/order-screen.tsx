import * as ImagePicker from 'expo-image-picker';
import { useCallback, useEffect, useState } from 'react';
import { Alert, Platform, ScrollView, Switch, Text, View } from 'react-native';
import { errorMessage, getClaims } from './api';
import {
  Badge,
  Btn,
  Card,
  Field,
  formatAddress,
  Muted,
  Notice,
  persistPhoto,
  RouteButton,
  SignaturePad,
  styles,
  Title,
  type SignatureResult,
} from './components';
import {
  addLocalAttachment,
  createLocalOrder,
  getChecklist,
  getCustomer,
  getLocation,
  getOrderByRef,
  listLocalAttachments,
  listLocationsForCustomer,
  saveLocalOrderEdit,
  saveLocalOrderStatus,
  type OrderEditInput,
} from './db';
import type { Nav } from './navigation';
import { AttachmentThumb } from './screens';
import { pullLocations, syncOutbox } from './sync';
import {
  DEFAULT_CHECKLIST,
  formatDate,
  isWarrantyActive,
  parseChecklist,
  STATUS_LABELS,
  STATUS_TRANSITIONS,
  type Asset,
  type AttachmentKind,
  type ChecklistEntry,
  type Customer,
  type LocalAttachment,
  type ServiceLocation,
  type ServiceOrder,
  type ServiceOrderStatus,
} from './types';

const KIND_LABELS: Record<AttachmentKind, string> = {
  before: 'Antes',
  after: 'Depois',
  signature: 'Assinatura',
  document: 'Documento',
};

function useLocations(customerId: string | null, online: boolean) {
  const [locations, setLocations] = useState<ServiceLocation[]>([]);
  useEffect(() => {
    if (!customerId) return;
    void (async () => {
      setLocations(await listLocationsForCustomer(customerId));
      if (online) {
        try {
          setLocations(await pullLocations(customerId));
        } catch {
          // segue com o cache
        }
      }
    })();
  }, [customerId, online]);
  return locations;
}

function ChecklistEditor({
  entries,
  onChange,
}: {
  entries: ChecklistEntry[];
  onChange: (entries: ChecklistEntry[]) => void;
}) {
  const update = (index: number, patch: Partial<ChecklistEntry>) =>
    onChange(entries.map((entry, i) => (i === index ? { ...entry, ...patch } : entry)));
  return (
    <View style={{ gap: 10 }}>
      {entries.map((entry, index) => (
        <View key={index} style={{ gap: 4 }}>
          <View style={styles.row}>
            <Switch value={entry.done} onValueChange={(done) => update(index, { done })} />
            <View style={{ flex: 1 }}>
              <Field
                label={`Item ${index + 1}`}
                value={entry.label}
                onChangeText={(label) => update(index, { label })}
              />
            </View>
          </View>
          <Field
            label="Observação"
            value={entry.notes}
            onChangeText={(notes) => update(index, { notes })}
            placeholder="Opcional"
          />
          <Btn
            label="Remover item"
            kind="secondary"
            onPress={() => onChange(entries.filter((_, i) => i !== index))}
          />
        </View>
      ))}
      <Btn
        label="Adicionar item ao checklist"
        kind="secondary"
        onPress={() => onChange([...entries, { label: '', done: false, notes: '', extra: {} }])}
      />
    </View>
  );
}

// ---------------------------------------------------------------- /order-new
export function NewOrderScreen({ nav, asset }: { nav: Nav; asset: Asset }) {
  const [customer, setCustomer] = useState<Customer | null>(null);
  const [reportedIssue, setReportedIssue] = useState('');
  const [priority, setPriority] = useState('normal');
  const [checklist, setChecklist] = useState<ChecklistEntry[]>(DEFAULT_CHECKLIST);
  const [locationId, setLocationId] = useState<string | null>(asset.service_location_id);
  const [busy, setBusy] = useState(false);
  const locations = useLocations(asset.customer_id, nav.online);
  const location = locations.find((l) => l.id === locationId) ?? locations[0] ?? null;

  useEffect(() => {
    void getCustomer(asset.customer_id).then(setCustomer);
    if (!locationId && locations.length) {
      setLocationId((locations.find((l) => l.is_primary) ?? locations[0]).id);
    }
  }, [asset.customer_id, locationId, locations]);

  const create = async () => {
    setBusy(true);
    try {
      const claims = getClaims();
      const order = await createLocalOrder({
        customerId: asset.customer_id,
        customerName: customer?.name ?? null,
        assetId: asset.id,
        assetSerial: asset.serial_number,
        serviceLocationId: location?.id ?? null,
        // API exige papel technician p/ technicianId; outros papéis abrem sem técnico.
        technicianId: claims?.roles.includes('technician') ? claims.sub : null,
        priority,
        reportedIssue: reportedIssue.trim() || null,
        checklist,
      });
      nav.refreshBadges();
      if (nav.online) void syncOutbox({ force: true }).then(() => nav.refreshBadges());
      nav.go({ name: '/order', orderRef: order.id });
    } catch (err) {
      Alert.alert('Nova OS', errorMessage(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <ScrollView style={styles.screen} contentContainerStyle={styles.content}>
      <Title>Nova OS — {asset.serial_number}</Title>
      <View style={styles.row}>
        <Badge label={nav.online ? 'Online' : 'Offline — vai p/ a fila'} tone={nav.online ? 'ok' : 'warn'} />
        <Btn label="Voltar" kind="secondary" onPress={nav.back} />
      </View>
      <Card>
        <Text style={styles.text}>
          {[asset.brand, asset.model].filter(Boolean).join(' ') || 'Equipamento'} · Cliente:{' '}
          {customer?.name ?? asset.customer_id}
        </Text>
        {isWarrantyActive(asset.warranty_until) && (
          <Notice kind="ok">Equipamento em garantia até {formatDate(asset.warranty_until)}.</Notice>
        )}
        <Field
          label="Defeito relatado"
          value={reportedIssue}
          onChangeText={setReportedIssue}
          multiline
          placeholder="O que o cliente relatou"
        />
        <Text style={styles.label}>Prioridade</Text>
        <View style={styles.row}>
          {['baixa', 'normal', 'alta', 'urgente'].map((value) => (
            <Btn
              key={value}
              label={value}
              kind={priority === value ? 'primary' : 'secondary'}
              onPress={() => setPriority(value)}
            />
          ))}
        </View>
      </Card>
      <Card>
        <Text style={styles.subtitle}>Local de atendimento</Text>
        {locations.length === 0 && <Muted>Nenhum local no cache.</Muted>}
        {locations.map((loc) => (
          <Btn
            key={loc.id}
            label={`${loc.label ?? 'Local'} — ${formatAddress(loc) || 'sem endereço'}`}
            kind={location?.id === loc.id ? 'primary' : 'secondary'}
            onPress={() => setLocationId(loc.id)}
          />
        ))}
        <RouteButton location={location} />
      </Card>
      <Card>
        <Text style={styles.subtitle}>Checklist</Text>
        <ChecklistEditor entries={checklist} onChange={setChecklist} />
      </Card>
      <Btn
        label={busy ? 'Criando…' : 'Criar OS (salva offline + fila)'}
        disabled={busy}
        onPress={() => void create()}
      />
    </ScrollView>
  );
}

// ---------------------------------------------------------------- /order
export function OrderScreen({ nav, orderRef }: { nav: Nav; orderRef: string }) {
  const [order, setOrder] = useState<ServiceOrder | null>(null);
  const [reportedIssue, setReportedIssue] = useState('');
  const [foundIssue, setFoundIssue] = useState('');
  const [technicalReport, setTechnicalReport] = useState('');
  const [checklist, setChecklist] = useState<ChecklistEntry[]>([]);
  const [locationId, setLocationId] = useState<string | null>(null);
  const [attachments, setAttachments] = useState<LocalAttachment[]>([]);
  const [message, setMessage] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const locations = useLocations(order?.customer_id ?? null, nav.online);
  const [fallbackLocation, setFallbackLocation] = useState<ServiceLocation | null>(null);
  const location =
    locations.find((l) => l.id === locationId) ??
    (fallbackLocation?.id === locationId ? fallbackLocation : null);

  const load = useCallback(async () => {
    const found = await getOrderByRef(orderRef);
    setOrder(found);
    if (found) {
      setReportedIssue(found.reported_issue ?? '');
      setFoundIssue(found.found_issue ?? '');
      setTechnicalReport(found.technical_report ?? '');
      const stored = await getChecklist(found.id);
      const parsed = stored.length ? stored : parseChecklist(found.checklist);
      setChecklist(parsed.length ? parsed : DEFAULT_CHECKLIST);
      setLocationId(found.service_location_id);
      setFallbackLocation(await getLocation(found.service_location_id));
      setAttachments(await listLocalAttachments(found.id));
    }
  }, [orderRef]);

  // Só na abertura: recarregar em background apagaria edição em digitação.
  useEffect(() => {
    void load();
  }, [load]);

  if (!order) {
    return (
      <ScrollView style={styles.screen} contentContainerStyle={styles.content}>
        <Title>OS não encontrada no cache</Title>
        <Btn label="Voltar" kind="secondary" onPress={nav.back} />
      </ScrollView>
    );
  }

  const editInput = (): OrderEditInput => ({
    reportedIssue: reportedIssue.trim() || null,
    foundIssue: foundIssue.trim() || null,
    technicalReport: technicalReport.trim() || null,
    checklist,
    serviceLocationId: location?.id ?? locationId,
  });

  const afterSave = (text: string) => {
    setMessage(text);
    nav.refreshBadges();
    if (nav.online) {
      void syncOutbox({ force: true }).then(async (summary) => {
        setMessage(`${text} ${summary.message}`);
        nav.refreshBadges();
        const fresh = await getOrderByRef(order.id);
        if (fresh) setOrder(fresh);
        setAttachments(await listLocalAttachments(order.id));
      });
    }
  };

  const save = async () => {
    setBusy(true);
    try {
      setOrder(await saveLocalOrderEdit(order, editInput()));
      afterSave('Salvo no aparelho e enfileirado.');
    } catch (err) {
      Alert.alert('Salvar OS', errorMessage(err));
    } finally {
      setBusy(false);
    }
  };

  const changeStatus = async (status: ServiceOrderStatus) => {
    if (status === 'concluida' && !technicalReport.trim()) {
      Alert.alert('Concluir OS', 'Preencha o parecer técnico antes de concluir (exigência da API).');
      return;
    }
    if (status === 'aprovada') {
      Alert.alert(
        'Aprovação',
        'A API só aprova via aceite registrado (POST /approve, papéis admin/manager/attendant). Use o web/atendimento.',
      );
      return;
    }
    setBusy(true);
    try {
      setOrder(await saveLocalOrderStatus(order, status, editInput()));
      afterSave(`Status "${STATUS_LABELS[status]}" salvo offline e enfileirado.`);
    } catch (err) {
      Alert.alert('Status da OS', errorMessage(err));
    } finally {
      setBusy(false);
    }
  };

  const addPhoto = async (kind: 'before' | 'after', source: 'camera' | 'library') => {
    try {
      if (source === 'camera') {
        const permission = await ImagePicker.requestCameraPermissionsAsync();
        if (!permission.granted) {
          Alert.alert('Foto', 'Permissão de câmera negada. Use a galeria.');
          return;
        }
      } else {
        const permission = await ImagePicker.requestMediaLibraryPermissionsAsync();
        if (!permission.granted) {
          Alert.alert('Foto', 'Permissão de galeria negada.');
          return;
        }
      }
      const result =
        source === 'camera'
          ? await ImagePicker.launchCameraAsync({ mediaTypes: ['images'], quality: 0.8 })
          : await ImagePicker.launchImageLibraryAsync({ mediaTypes: ['images'], quality: 0.8 });
      if (result.canceled || !result.assets?.length) return;
      const picked = result.assets[0];
      const fileName = picked.fileName ?? `${kind}-${Date.now()}.jpg`;
      const contentType = picked.mimeType ?? 'image/jpeg';
      const persisted = await persistPhoto(picked.uri, fileName);
      await addLocalAttachment({
        serviceOrderId: order.id,
        kind,
        localUri: persisted.uri,
        fileName,
        contentType,
        sizeBytes: picked.fileSize ?? persisted.sizeBytes,
      });
      setAttachments(await listLocalAttachments(order.id));
      afterSave(`Foto "${KIND_LABELS[kind]}" salva offline e enfileirada p/ upload.`);
    } catch (err) {
      Alert.alert('Foto', errorMessage(err));
    }
  };

  const saveSignature = async (signature: SignatureResult) => {
    try {
      await addLocalAttachment({
        serviceOrderId: order.id,
        kind: 'signature',
        localUri: signature.uri,
        fileName: signature.fileName,
        contentType: signature.contentType,
        sizeBytes: signature.sizeBytes,
      });
      setAttachments(await listLocalAttachments(order.id));
      afterSave('Assinatura salva offline e enfileirada p/ upload.');
    } catch (err) {
      Alert.alert('Assinatura', errorMessage(err));
    }
  };

  const nextStatuses = STATUS_TRANSITIONS[order.status].filter((s) => s !== order.status);

  return (
    <ScrollView style={styles.screen} contentContainerStyle={styles.content}>
      <Title>{order.code ? `OS #${order.code}` : 'OS nova (offline)'}</Title>
      <View style={styles.row}>
        <Badge label={STATUS_LABELS[order.status]} tone="muted" />
        {order.dirty && <Badge label="não sincronizada" tone="warn" />}
        <Badge label={nav.online ? 'Online' : 'Offline'} tone={nav.online ? 'ok' : 'warn'} />
        <Btn label="Voltar" kind="secondary" onPress={nav.back} />
        <Btn label="/sync" kind="secondary" onPress={() => nav.go({ name: '/sync' })} />
      </View>
      {message && <Notice kind="ok">{message}</Notice>}
      <Card>
        <Text style={styles.text}>{order.customer_name ?? order.customer_id}</Text>
        <Muted>
          {order.asset_serial_number ? `Série ${order.asset_serial_number} · ` : ''}
          Prioridade {order.priority}
          {order.warranty_until ? ` · Garantia até ${formatDate(order.warranty_until)}` : ''}
        </Muted>
        {order.warranty_alert && (
          <Notice kind="ok">
            Retorno em garantia da OS #{order.warranty_alert.parent_code} (até{' '}
            {formatDate(order.warranty_alert.warranty_until)}).
          </Notice>
        )}
        <Field label="Defeito relatado" value={reportedIssue} onChangeText={setReportedIssue} multiline />
        <Field label="Defeito encontrado" value={foundIssue} onChangeText={setFoundIssue} multiline />
        <Field
          label="Parecer técnico"
          value={technicalReport}
          onChangeText={setTechnicalReport}
          multiline
          placeholder="Obrigatório p/ concluir a OS"
        />
      </Card>
      <Card>
        <Text style={styles.subtitle}>Local de atendimento / rota</Text>
        {locations.map((loc) => (
          <Btn
            key={loc.id}
            label={`${loc.label ?? 'Local'} — ${formatAddress(loc) || 'sem endereço'}`}
            kind={location?.id === loc.id ? 'primary' : 'secondary'}
            onPress={() => setLocationId(loc.id)}
          />
        ))}
        {locations.length === 0 && (
          <Muted>{location ? formatAddress(location) : 'Local não baixado no cache.'}</Muted>
        )}
        <RouteButton location={location} />
      </Card>
      <Card>
        <Text style={styles.subtitle}>Checklist</Text>
        <ChecklistEditor entries={checklist} onChange={setChecklist} />
      </Card>
      <Card>
        <Text style={styles.subtitle}>Fotos antes/depois</Text>
        <View style={styles.row}>
          <Btn label="Foto antes (câmera)" kind="secondary" onPress={() => void addPhoto('before', 'camera')} />
          <Btn label="Foto depois (câmera)" kind="secondary" onPress={() => void addPhoto('after', 'camera')} />
        </View>
        <View style={styles.row}>
          <Btn label="Antes (galeria)" kind="secondary" onPress={() => void addPhoto('before', 'library')} />
          <Btn label="Depois (galeria)" kind="secondary" onPress={() => void addPhoto('after', 'library')} />
        </View>
        {Platform.OS === 'web' && <Muted>Na web a câmera pode não estar disponível; use a galeria.</Muted>}
        {attachments.length === 0 && <Muted>Nenhum anexo local ainda.</Muted>}
        {attachments.map((attachment) => (
          <View key={attachment.id} style={styles.row}>
            {attachment.content_type.startsWith('image/') &&
              attachment.content_type !== 'image/svg+xml' && (
                <AttachmentThumb uri={attachment.local_uri} />
              )}
            <View style={{ flex: 1 }}>
              <Text style={styles.text}>
                {KIND_LABELS[attachment.kind]} · {attachment.file_name}
              </Text>
              <Muted>
                {attachment.status === 'uploaded'
                  ? 'Enviado'
                  : attachment.status === 'conflict'
                    ? 'Conflito no envio — ver /sync'
                    : 'Aguardando upload (fila)'}
              </Muted>
            </View>
            <Badge
              label={attachment.status}
              tone={attachment.status === 'uploaded' ? 'ok' : attachment.status === 'conflict' ? 'error' : 'warn'}
            />
          </View>
        ))}
      </Card>
      <Card>
        <Text style={styles.subtitle}>Assinatura digital do cliente</Text>
        <SignaturePad onSave={(signature) => void saveSignature(signature)} />
      </Card>
      <Btn label={busy ? 'Salvando…' : 'Salvar offline (fila de sincronização)'} disabled={busy} onPress={() => void save()} />
      <Card>
        <Text style={styles.subtitle}>Mudar status</Text>
        {nextStatuses.length === 0 && <Muted>Status terminal — sem transições.</Muted>}
        <View style={styles.row}>
          {nextStatuses.map((status) => (
            <Btn
              key={status}
              label={STATUS_LABELS[status]}
              kind={status === 'cancelada' ? 'danger' : 'secondary'}
              disabled={busy}
              onPress={() => void changeStatus(status)}
            />
          ))}
        </View>
        <Muted>Transições espelham a máquina de estados da API; inválida vira conflito em /sync.</Muted>
      </Card>
    </ScrollView>
  );
}
