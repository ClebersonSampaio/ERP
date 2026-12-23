import * as FileSystem from 'expo-file-system';
import { useRef, useState, type ReactNode } from 'react';
import {
  Alert,
  Linking,
  PanResponder,
  Platform,
  Pressable,
  StyleSheet,
  Text,
  TextInput,
  View,
  type GestureResponderEvent,
} from 'react-native';
import { newId, type ServiceLocation } from './types';

export const colors = {
  bg: '#f4f6f8',
  card: '#ffffff',
  text: '#14202b',
  muted: '#5b6b7a',
  border: '#d7dee5',
  primary: '#0b5cad',
  danger: '#b42318',
  warnBg: '#fff4e0',
  okBg: '#e6f4ea',
  errorBg: '#fdecea',
};

export function Card({ children }: { children: ReactNode }) {
  return <View style={styles.card}>{children}</View>;
}

export function Title({ children }: { children: ReactNode }) {
  return <Text style={styles.title}>{children}</Text>;
}

export function Muted({ children }: { children: ReactNode }) {
  return <Text style={styles.muted}>{children}</Text>;
}

export function Notice({ kind, children }: { kind: 'ok' | 'warn' | 'error'; children: ReactNode }) {
  const bg = kind === 'ok' ? colors.okBg : kind === 'warn' ? colors.warnBg : colors.errorBg;
  return (
    <View style={[styles.notice, { backgroundColor: bg }]}>
      <Text style={styles.noticeText}>{children}</Text>
    </View>
  );
}

export function Btn({
  label,
  onPress,
  kind = 'primary',
  disabled,
}: {
  label: string;
  onPress: () => void;
  kind?: 'primary' | 'secondary' | 'danger';
  disabled?: boolean;
}) {
  return (
    <Pressable
      accessibilityRole="button"
      disabled={disabled}
      onPress={onPress}
      style={({ pressed }) => [
        styles.btn,
        kind === 'secondary' && styles.btnSecondary,
        kind === 'danger' && styles.btnDanger,
        (pressed || disabled) && styles.btnPressed,
      ]}
    >
      <Text style={[styles.btnText, kind === 'secondary' && styles.btnTextSecondary]}>
        {label}
      </Text>
    </Pressable>
  );
}

export function Field({
  label,
  value,
  onChangeText,
  placeholder,
  multiline,
  secureTextEntry,
  keyboardType,
  autoCapitalize,
}: {
  label: string;
  value: string;
  onChangeText: (value: string) => void;
  placeholder?: string;
  multiline?: boolean;
  secureTextEntry?: boolean;
  keyboardType?: 'default' | 'email-address';
  autoCapitalize?: 'none' | 'sentences';
}) {
  return (
    <View style={styles.field}>
      <Text style={styles.label}>{label}</Text>
      <TextInput
        value={value}
        onChangeText={onChangeText}
        placeholder={placeholder}
        multiline={multiline}
        secureTextEntry={secureTextEntry}
        keyboardType={keyboardType}
        autoCapitalize={autoCapitalize}
        style={[styles.input, multiline && styles.inputMultiline]}
      />
    </View>
  );
}

export function Badge({ label, tone }: { label: string; tone: 'ok' | 'warn' | 'error' | 'muted' }) {
  const bg =
    tone === 'ok' ? colors.okBg : tone === 'warn' ? colors.warnBg : tone === 'error' ? colors.errorBg : '#e8edf1';
  return (
    <View style={[styles.badge, { backgroundColor: bg }]}>
      <Text style={styles.badgeText}>{label}</Text>
    </View>
  );
}

export function formatAddress(location: ServiceLocation | null): string {
  if (!location) return '';
  return [
    location.street && `${location.street}${location.street_number ? `, ${location.street_number}` : ''}`,
    location.complement,
    location.neighborhood,
    location.city && `${location.city}${location.state ? `/${location.state}` : ''}`,
    location.zip_code,
  ]
    .filter(Boolean)
    .join(' · ');
}

/** Rota: maps_url do local; fallback lat/lng, depois endereço (Google Maps/Waze/navegador). */
export async function openRoute(location: ServiceLocation | null): Promise<void> {
  const candidates: string[] = [];
  if (location?.maps_url) candidates.push(location.maps_url);
  const lat = location?.latitude != null ? Number(location.latitude) : null;
  const lng = location?.longitude != null ? Number(location.longitude) : null;
  if (lat !== null && lng !== null && !Number.isNaN(lat) && !Number.isNaN(lng)) {
    candidates.push(`https://www.google.com/maps/dir/?api=1&destination=${lat},${lng}`);
    candidates.push(`https://waze.com/ul?ll=${lat},${lng}&navigate=yes`);
  }
  const address = formatAddress(location);
  if (address) {
    candidates.push(
      `https://www.google.com/maps/dir/?api=1&destination=${encodeURIComponent(address)}`,
    );
  }
  for (const url of candidates) {
    try {
      await Linking.openURL(url);
      return;
    } catch {
      // tenta o próximo candidato
    }
  }
  Alert.alert('Rota', 'Local sem maps_url, coordenadas ou endereço cadastrado.');
}

export function RouteButton({ location }: { location: ServiceLocation | null }) {
  return (
    <Btn
      label="Abrir rota (Maps/Waze)"
      kind="secondary"
      onPress={() => void openRoute(location)}
    />
  );
}

// ---------------------------------------------------------------- arquivos locais
async function attachmentsDir(): Promise<string | null> {
  if (!FileSystem.documentDirectory) return null;
  const dir = `${FileSystem.documentDirectory}attachments/`;
  const info = await FileSystem.getInfoAsync(dir);
  if (!info.exists) await FileSystem.makeDirectoryAsync(dir, { intermediates: true });
  return dir;
}

/** Copia a foto p/ o diretório do app (cache do picker pode ser limpo offline). */
export async function persistPhoto(
  uri: string,
  fileName: string,
): Promise<{ uri: string; sizeBytes: number | null }> {
  const dir = await attachmentsDir();
  if (!dir || Platform.OS === 'web') {
    return { uri, sizeBytes: null };
  }
  const target = `${dir}${newId()}-${fileName.replace(/[^\w.-]+/g, '_')}`;
  await FileSystem.copyAsync({ from: uri, to: target });
  const info = await FileSystem.getInfoAsync(target);
  return { uri: target, sizeBytes: info.exists && 'size' in info ? info.size : null };
}

export interface SignatureResult {
  uri: string;
  fileName: string;
  contentType: string;
  sizeBytes: number | null;
}

interface Point {
  x: number;
  y: number;
}

/**
 * Assinatura digital: canvas de desenho próprio (PanResponder), salvo como
 * SVG (image/svg+xml — aceito pela API p/ kind=signature) no diretório do
 * app e enfileirado como anexo. Sem dependência pesada de canvas.
 */
export function SignaturePad({
  onSave,
  saving,
}: {
  onSave: (signature: SignatureResult) => void;
  saving?: boolean;
}) {
  const [strokes, setStrokes] = useState<Point[][]>([]);
  const [size, setSize] = useState({ width: 320, height: 180 });
  const current = useRef<Point[]>([]);

  const pointFromEvent = (event: GestureResponderEvent): Point => ({
    x: Math.round(event.nativeEvent.locationX),
    y: Math.round(event.nativeEvent.locationY),
  });

  const responder = useRef(
    PanResponder.create({
      onStartShouldSetPanResponder: () => true,
      onMoveShouldSetPanResponder: () => true,
      onPanResponderGrant: (event) => {
        current.current = [pointFromEvent(event)];
        setStrokes((prev) => [...prev, current.current]);
      },
      onPanResponderMove: (event) => {
        current.current = [...current.current, pointFromEvent(event)];
        setStrokes((prev) => [...prev.slice(0, -1), current.current]);
      },
      onPanResponderRelease: () => {
        current.current = [];
      },
    }),
  ).current;

  const save = async () => {
    const paths = strokes
      .filter((stroke) => stroke.length > 1)
      .map(
        (stroke) =>
          `<path d="M ${stroke.map((p) => `${p.x} ${p.y}`).join(' L ')}" fill="none" stroke="#14202b" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"/>`,
      )
      .join('');
    const svg =
      `<svg xmlns="http://www.w3.org/2000/svg" width="${size.width}" height="${size.height}" ` +
      `viewBox="0 0 ${size.width} ${size.height}"><rect width="100%" height="100%" fill="white"/>${paths}</svg>`;
    const fileName = `assinatura-${Date.now()}.svg`;
    const dir = await attachmentsDir();
    if (!dir) {
      // Web/sem diretório do app: data URI (fetch(uri).blob() no upload).
      onSave({
        uri: `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`,
        fileName,
        contentType: 'image/svg+xml',
        sizeBytes: svg.length,
      });
      setStrokes([]);
      return;
    }
    const uri = `${dir}${newId()}-${fileName}`;
    await FileSystem.writeAsStringAsync(uri, svg);
    const info = await FileSystem.getInfoAsync(uri);
    onSave({
      uri,
      fileName,
      contentType: 'image/svg+xml',
      sizeBytes: info.exists && 'size' in info ? info.size : svg.length,
    });
    setStrokes([]);
  };

  const hasDrawing = strokes.some((stroke) => stroke.length > 1);
  return (
    <View>
      <View
        style={styles.signaturePad}
        onLayout={(event) =>
          setSize({
            width: Math.round(event.nativeEvent.layout.width),
            height: Math.round(event.nativeEvent.layout.height),
          })
        }
        {...responder.panHandlers}
      >
        {strokes.flatMap((stroke, strokeIndex) =>
          stroke.map((point, pointIndex) => (
            <View
              key={`${strokeIndex}-${pointIndex}`}
              style={[styles.signatureDot, { left: point.x - 1.5, top: point.y - 1.5 }]}
            />
          )),
        )}
        {!hasDrawing && <Text style={styles.signatureHint}>Assine aqui com o dedo</Text>}
      </View>
      <View style={styles.row}>
        <Btn label="Limpar" kind="secondary" onPress={() => setStrokes([])} />
        <Btn
          label={saving ? 'Salvando…' : 'Salvar assinatura'}
          disabled={!hasDrawing || saving}
          onPress={() => void save()}
        />
      </View>
    </View>
  );
}

export const styles = StyleSheet.create({
  screen: { flex: 1, backgroundColor: colors.bg },
  content: { padding: 16, gap: 12, paddingBottom: 40 },
  card: {
    backgroundColor: colors.card,
    borderColor: colors.border,
    borderWidth: 1,
    borderRadius: 12,
    padding: 14,
    gap: 8,
  },
  title: { fontSize: 20, fontWeight: '700', color: colors.text },
  subtitle: { fontSize: 16, fontWeight: '600', color: colors.text },
  text: { fontSize: 15, color: colors.text },
  muted: { fontSize: 13, color: colors.muted },
  label: { fontSize: 13, fontWeight: '600', color: colors.text },
  field: { gap: 4 },
  input: {
    borderColor: colors.border,
    borderWidth: 1,
    borderRadius: 8,
    paddingHorizontal: 10,
    paddingVertical: 9,
    fontSize: 15,
    color: colors.text,
    backgroundColor: colors.card,
  },
  inputMultiline: { minHeight: 72, textAlignVertical: 'top' },
  btn: {
    backgroundColor: colors.primary,
    borderRadius: 8,
    paddingHorizontal: 14,
    paddingVertical: 11,
    alignItems: 'center',
  },
  btnSecondary: { backgroundColor: colors.card, borderColor: colors.border, borderWidth: 1 },
  btnDanger: { backgroundColor: colors.danger },
  btnPressed: { opacity: 0.6 },
  btnText: { color: '#ffffff', fontWeight: '600', fontSize: 15 },
  btnTextSecondary: { color: colors.text },
  row: { flexDirection: 'row', gap: 8, flexWrap: 'wrap', alignItems: 'center' },
  notice: { borderRadius: 8, padding: 10 },
  noticeText: { fontSize: 14, color: colors.text },
  badge: { borderRadius: 999, paddingHorizontal: 8, paddingVertical: 3, alignSelf: 'flex-start' },
  badgeText: { fontSize: 12, fontWeight: '600', color: colors.text },
  signaturePad: {
    height: 180,
    borderColor: colors.border,
    borderWidth: 1,
    borderRadius: 8,
    backgroundColor: '#ffffff',
    overflow: 'hidden',
    alignItems: 'center',
    justifyContent: 'center',
  },
  signatureDot: {
    position: 'absolute',
    width: 3,
    height: 3,
    borderRadius: 2,
    backgroundColor: colors.text,
  },
  signatureHint: { color: colors.muted, fontSize: 14 },
});
