import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type {
  AudioDeviceOption,
  BluetoothTelemetryData,
  ConnectedBluetoothDevice,
} from "../types";

// Extended optional methods from newer Web Bluetooth specs not always present in @types/web-bluetooth
type ExtendedBluetooth = Bluetooth & {
  getDevices?: () => Promise<BluetoothDevice[]>;
  getAvailability?: () => Promise<boolean>;
  addEventListener?: (type: "availabilitychanged", listener: EventListener) => void;
  removeEventListener?: (type: "availabilitychanged", listener: EventListener) => void;
};

type ExtendedBluetoothDevice = BluetoothDevice & {
  forget?: () => Promise<void>;
};

type ExtendedDocumentPolicy = Document & {
  permissionsPolicy?: { allowsFeature?: (name: string) => boolean };
  featurePolicy?: { allowsFeature?: (name: string) => boolean };
};

const BATTERY_SERVICE = 0x180f;
const BATTERY_LEVEL_CHAR = 0x2a19;
const DEVICE_INFO_SERVICE = 0x180a;
const MANUFACTURER_CHAR = 0x2a29;
const MODEL_CHAR = 0x2a24;
const HEART_RATE_SERVICE = 0x180d;
const HEART_RATE_CHAR = 0x2a37;
const ENV_SENSING_SERVICE = 0x181a;
const TEMP_CHAR = 0x2a6e;
const HUMIDITY_CHAR = 0x2a6f;
const PRESSURE_CHAR = 0x2a6d;
const LOCATION_NAV_SERVICE = 0x1819;
const HID_SERVICE = 0x1812;
const NORDIC_UART_SERVICE = "6e400001-b5a3-f393-e0a9-e50e24dcca9e";
const NORDIC_UART_RX_CHAR = "6e400002-b5a3-f393-e0a9-e50e24dcca9e";
const NORDIC_UART_TX_CHAR = "6e400003-b5a3-f393-e0a9-e50e24dcca9e";

const OPTIONAL_SERVICES: BluetoothServiceUUID[] = [
  "generic_access",
  "generic_attribute",
  BATTERY_SERVICE,
  DEVICE_INFO_SERVICE,
  HEART_RATE_SERVICE,
  ENV_SENSING_SERVICE,
  LOCATION_NAV_SERVICE,
  HID_SERVICE,
  NORDIC_UART_SERVICE,
];

const SERVICE_LABELS: Record<string, string> = {
  "0000180f-0000-1000-8000-00805f9b34fb": "Батарея",
  "0000180a-0000-1000-8000-00805f9b34fb": "Инфо устройства",
  "0000180d-0000-1000-8000-00805f9b34fb": "Пульс (HR)",
  "0000181a-0000-1000-8000-00805f9b34fb": "Сенсоры среды",
  "00001819-0000-1000-8000-00805f9b34fb": "Навигация",
  "00001812-0000-1000-8000-00805f9b34fb": "HID-контроллер",
  "00001800-0000-1000-8000-00805f9b34fb": "Доступ (GAP)",
  "00001801-0000-1000-8000-00805f9b34fb": "GATT",
  "6e400001-b5a3-f393-e0a9-e50e24dcca9e": "UART-сенсор",
};

const MAX_UART_BUFFER_CHARS = 512;

function formatServiceLabel(uuid: string): string {
  const lower = uuid.toLowerCase();
  if (SERVICE_LABELS[lower]) return SERVICE_LABELS[lower];
  if (lower.startsWith("0000") && lower.endsWith("-0000-1000-8000-00805f9b34fb")) {
    return `0x${lower.slice(4, 8).toUpperCase()}`;
  }
  return lower.slice(0, 8).toUpperCase();
}

function emptyTelemetry(): BluetoothTelemetryData {
  return {
    batteryPct: null,
    manufacturer: null,
    model: null,
    heartRateBpm: null,
    temperatureC: null,
    humidityPct: null,
    pressureHpa: null,
    distanceM: null,
    headingDeg: null,
    pitchDeg: null,
    rollDeg: null,
    obstacleAlert: false,
    lastUartText: null,
    updatedAtMs: Date.now(),
  };
}

function decodeText(view: DataView): string {
  try {
    const bytes = new Uint8Array(view.buffer, view.byteOffset, view.byteLength);
    return new TextDecoder("utf-8").decode(bytes).replace(/\0/g, "").trim();
  } catch {
    return "";
  }
}

function parseHeartRate(view: DataView): number | null {
  if (view.byteLength < 2) return null;
  const flags = view.getUint8(0);
  const is16Bit = (flags & 0x01) !== 0;
  if (is16Bit && view.byteLength >= 3) {
    return view.getUint16(1, true);
  }
  return view.getUint8(1);
}

/**
 * Parses real text/JSON telemetry packets from BLE Nordic UART peripherals
 * such as ESP32 / Arduino ToF, LiDAR, ultrasonic rangefinders, or IMU head trackers.
 */
function parseUartTelemetry(
  raw: string,
  prev: BluetoothTelemetryData
): Partial<BluetoothTelemetryData> {
  const clean = raw.trim().slice(0, 180);
  if (!clean) return {};
  const patch: Partial<BluetoothTelemetryData> = {
    lastUartText: clean,
    updatedAtMs: Date.now(),
  };

  const applyKv = (keyRaw: string, valRaw: unknown) => {
    const k = keyRaw.toLowerCase();
    const num = typeof valRaw === "number" ? valRaw : Number(valRaw);
    if (k === "dist" || k === "distance" || k === "d" || k === "range") {
      if (Number.isFinite(num) && num >= 0 && num < 500) {
        patch.distanceM = Number(num.toFixed(2));
        patch.obstacleAlert = num > 0 && num < 1.2;
      }
    } else if (k === "dist_cm" || k === "cm") {
      if (Number.isFinite(num) && num >= 0 && num < 50000) {
        const m = num / 100;
        patch.distanceM = Number(m.toFixed(2));
        patch.obstacleAlert = m > 0 && m < 1.2;
      }
    } else if (k === "yaw" || k === "heading" || k === "bearing" || k === "az") {
      if (Number.isFinite(num)) patch.headingDeg = Math.round(((num % 360) + 360) % 360);
    } else if (k === "pitch") {
      if (Number.isFinite(num)) patch.pitchDeg = Math.round(Math.max(-90, Math.min(90, num)));
    } else if (k === "roll") {
      if (Number.isFinite(num)) patch.rollDeg = Math.round(Math.max(-180, Math.min(180, num)));
    } else if (k === "temp" || k === "t" || k === "temperature") {
      if (Number.isFinite(num) && num > -60 && num < 120) {
        patch.temperatureC = Number(num.toFixed(1));
      }
    } else if (k === "hum" || k === "h" || k === "humidity") {
      if (Number.isFinite(num) && num >= 0 && num <= 100) {
        patch.humidityPct = Math.round(num);
      }
    } else if (k === "press" || k === "pressure" || k === "hpa") {
      if (Number.isFinite(num) && num > 200 && num < 1500) {
        patch.pressureHpa = Math.round(num);
      }
    } else if (k === "hr" || k === "bpm") {
      if (Number.isFinite(num) && num > 20 && num < 260) {
        patch.heartRateBpm = Math.round(num);
      }
    } else if (k === "bat" || k === "battery") {
      if (Number.isFinite(num) && num >= 0 && num <= 100) {
        patch.batteryPct = Math.round(num);
      }
    } else if (k === "alert" || k === "obstacle") {
      if (typeof valRaw === "boolean") {
        patch.obstacleAlert = valRaw;
      } else {
        patch.obstacleAlert = valRaw === 1 || valRaw === "1" || valRaw === "true";
      }
    }
  };

  if (clean.startsWith("{") && clean.endsWith("}")) {
    try {
      const obj = JSON.parse(clean) as Record<string, unknown>;
      for (const [k, v] of Object.entries(obj)) {
        applyKv(k, v);
      }
      return patch;
    } catch {
      // fall through to key=value parser
    }
  }

  const pairs = clean.match(/[a-zA-Z_]+\s*[:=]\s*[-+]?\d+(?:\.\d+)?/g);
  if (pairs) {
    for (const pair of pairs) {
      const parts = pair.split(/[:=]/);
      if (parts.length === 2) {
        applyKv(parts[0].trim(), parts[1].trim());
      }
    }
  } else if (prev.distanceM !== null && /obstacle|alert|близко|препятств/i.test(clean)) {
    patch.obstacleAlert = true;
  }

  return patch;
}

function getBluetoothApi(): ExtendedBluetooth | null {
  if (typeof navigator === "undefined") return null;
  return (navigator.bluetooth as ExtendedBluetooth | undefined) ?? null;
}

function checkBlePolicyBlocked(): boolean {
  if (typeof document === "undefined") return false;
  const doc = document as ExtendedDocumentPolicy;
  try {
    if (typeof doc.permissionsPolicy?.allowsFeature === "function") {
      return !doc.permissionsPolicy.allowsFeature("bluetooth");
    }
    if (typeof doc.featurePolicy?.allowsFeature === "function") {
      return !doc.featurePolicy.allowsFeature("bluetooth");
    }
  } catch {
    // ignore policy API quirks
  }
  return false;
}

function formatBleError(err: unknown): { isAbort: boolean; message: string } {
  const name = err instanceof Error ? err.name : "";
  const rawMsg = err instanceof Error ? err.message : String(err || "");

  if (
    name === "NotFoundError" &&
    (/cancel/i.test(rawMsg) || /user/i.test(rawMsg) || !rawMsg)
  ) {
    return { isAbort: true, message: "" };
  }
  if (name === "SecurityError" || /permissions policy|disallowed|secure context/i.test(rawMsg)) {
    return {
      isAbort: false,
      message:
        "Web Bluetooth заблокирован политикой окна (Permissions Policy). Откройте приложение в отдельной вкладке Chrome, Edge или Android по HTTPS.",
    };
  }
  if (name === "NotSupportedError" || /adapter not available|globally disabled/i.test(rawMsg)) {
    return {
      isAbort: false,
      message:
        "Bluetooth-адаптер выключен или недоступен. Включите Bluetooth на устройстве и повторите попытку.",
    };
  }
  if (name === "NetworkError" || /gatt server|disconnected|connection failed/i.test(rawMsg)) {
    return {
      isAbort: false,
      message:
        "Не удалось связаться с BLE-устройством. Убедитесь, что оно включено, рядом и не занято другим приложением.",
    };
  }
  if (name === "NotFoundError") {
    return {
      isAbort: false,
      message:
        "BLE-устройства не найдены. Переведите сенсор в режим сопряжения и повторите поиск.",
    };
  }
  return {
    isAbort: false,
    message: rawMsg || "Ошибка Bluetooth-соединения.",
  };
}

interface InternalDeviceEntry {
  device: ExtendedBluetoothDevice;
  uartRx: BluetoothRemoteGATTCharacteristic | null;
  uartBuffer: string;
  userDisconnected: boolean;
  reconnectTimer: number | null;
  reconnectAttempts: number;
  onDisconnected: (() => void) | null;
  cleanups: Array<() => void>;
}

interface UseBluetoothDevicesOptions {
  onNotice?: (text: string, kind?: "system" | "person" | "error") => void;
}

function runCleanups(entry: InternalDeviceEntry) {
  for (const fn of entry.cleanups) {
    try {
      fn();
    } catch {
      // ignore
    }
  }
  entry.cleanups = [];
  entry.uartRx = null;
}

export function useBluetoothDevices({ onNotice }: UseBluetoothDevicesOptions = {}) {
  const isBleSupported = useMemo(() => Boolean(getBluetoothApi()), []);
  const isSecureContextOk = useMemo(
    () => (typeof window === "undefined" ? true : Boolean(window.isSecureContext)),
    []
  );
  const [isBlePolicyBlocked, setIsBlePolicyBlocked] = useState<boolean>(() =>
    checkBlePolicyBlocked()
  );
  const [isBleAvailable, setIsBleAvailable] = useState<boolean | null>(null);
  const [devices, setDevices] = useState<ConnectedBluetoothDevice[]>([]);
  const [audioInputs, setAudioInputs] = useState<AudioDeviceOption[]>([]);
  const [audioOutputs, setAudioOutputs] = useState<AudioDeviceOption[]>([]);
  const [audioLabelsHidden, setAudioLabelsHidden] = useState(false);
  const [isScanning, setIsScanning] = useState(false);
  const [lastError, setLastError] = useState<string | null>(null);

  const entriesRef = useRef<Map<string, InternalDeviceEntry>>(new Map());
  const onNoticeRef = useRef(onNotice);
  onNoticeRef.current = onNotice;

  const updateDeviceState = useCallback(
    (
      id: string,
      updater: (prev: ConnectedBluetoothDevice) => ConnectedBluetoothDevice
    ) => {
      setDevices((prev) =>
        prev.map((item) => (item.id === id ? updater(item) : item))
      );
    },
    []
  );

  const patchTelemetry = useCallback(
    (id: string, patch: Partial<BluetoothTelemetryData>) => {
      updateDeviceState(id, (prev) => ({
        ...prev,
        telemetry: {
          ...prev.telemetry,
          ...patch,
          updatedAtMs: Date.now(),
        },
      }));
    },
    [updateDeviceState]
  );

  const refreshAudioDevices = useCallback(async () => {
    if (typeof navigator === "undefined" || !navigator.mediaDevices?.enumerateDevices) {
      return;
    }
    try {
      const list = await navigator.mediaDevices.enumerateDevices();
      const inputs: AudioDeviceOption[] = [];
      const outputs: AudioDeviceOption[] = [];
      let inIdx = 1;
      let outIdx = 1;
      let hasHiddenLabel = false;
      for (const dev of list) {
        if (!dev.deviceId) continue;
        if (dev.kind === "audioinput") {
          const rawLabel = dev.label.trim();
          if (!rawLabel) hasHiddenLabel = true;
          inputs.push({
            deviceId: dev.deviceId,
            label: rawLabel || `Микрофон ${inIdx}`,
            kind: "audioinput",
          });
          inIdx += 1;
        } else if (dev.kind === "audiooutput") {
          const rawLabel = dev.label.trim();
          if (!rawLabel) hasHiddenLabel = true;
          outputs.push({
            deviceId: dev.deviceId,
            label: rawLabel || `Аудиовыход ${outIdx}`,
            kind: "audiooutput",
          });
          outIdx += 1;
        }
      }
      setAudioInputs(inputs);
      setAudioOutputs(outputs);
      setAudioLabelsHidden(hasHiddenLabel && (inputs.length > 0 || outputs.length > 0));
    } catch {
      // ignore enumeration errors prior to permission
    }
  }, []);

  const requestMicAndRefreshAudio = useCallback(async () => {
    if (typeof navigator === "undefined" || !navigator.mediaDevices?.getUserMedia) {
      return;
    }
    try {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      for (const track of stream.getTracks()) track.stop();
      await refreshAudioDevices();
      onNoticeRef.current?.("список гарнитур обновлён", "system");
    } catch {
      onNoticeRef.current?.("разрешите доступ к микрофону для имён устройств", "error");
    }
  }, [refreshAudioDevices]);

  // Monitor Bluetooth adapter availability and policy status
  useEffect(() => {
    setIsBlePolicyBlocked(checkBlePolicyBlocked());
    const bt = getBluetoothApi();
    if (!bt || checkBlePolicyBlocked()) return;

    let cancelled = false;
    if (typeof bt.getAvailability === "function") {
      bt.getAvailability()
        .then((avail) => {
          if (!cancelled) setIsBleAvailable(avail);
        })
        .catch(() => {
          if (!cancelled) setIsBleAvailable(null);
        });
    }

    const onAvailabilityChanged: EventListener = (ev) => {
      const value = (ev as Event & { value?: boolean }).value;
      if (typeof value === "boolean") setIsBleAvailable(value);
    };
    bt.addEventListener?.("availabilitychanged", onAvailabilityChanged);

    return () => {
      cancelled = true;
      bt.removeEventListener?.("availabilitychanged", onAvailabilityChanged);
    };
  }, []);

  // Load previously granted BLE devices (when supported by browser) without opening chooser
  useEffect(() => {
    const bt = getBluetoothApi();
    if (!bt || typeof bt.getDevices !== "function" || checkBlePolicyBlocked()) return;

    let cancelled = false;
    bt.getDevices()
      .then((granted) => {
        if (cancelled || !Array.isArray(granted) || granted.length === 0) return;
        setDevices((prev) => {
          const next = [...prev];
          for (const rawDev of granted) {
            const dev = rawDev as ExtendedBluetoothDevice;
            if (!entriesRef.current.has(dev.id)) {
              entriesRef.current.set(dev.id, {
                device: dev,
                uartRx: null,
                uartBuffer: "",
                userDisconnected: true,
                reconnectTimer: null,
                reconnectAttempts: 0,
                onDisconnected: null,
                cleanups: [],
              });
            }
            if (!next.some((d) => d.id === dev.id)) {
              next.push({
                id: dev.id,
                name: dev.name?.trim() || `BLE-${dev.id.slice(0, 6)}`,
                status: dev.gatt?.connected ? "connected" : "disconnected",
                services: [],
                hasUartWrite: false,
                hasUartNotify: false,
                telemetry: emptyTelemetry(),
                error: null,
              });
            }
          }
          return next;
        });
      })
      .catch(() => {
        // getDevices() may be blocked by permissions policy or browser flags
      });

    return () => {
      cancelled = true;
    };
  }, []);

  useEffect(() => {
    void refreshAudioDevices();
    const md = typeof navigator !== "undefined" ? navigator.mediaDevices : undefined;
    if (!md?.addEventListener) return;
    const onChange = () => void refreshAudioDevices();
    md.addEventListener("devicechange", onChange);
    return () => md.removeEventListener("devicechange", onChange);
  }, [refreshAudioDevices]);

  const attachGattSession = useCallback(
    async (entry: InternalDeviceEntry) => {
      const { device } = entry;
      runCleanups(entry);
      entry.uartBuffer = "";

      if (!device.gatt) {
        updateDeviceState(device.id, (prev) => ({
          ...prev,
          status: "disconnected",
          error: "Устройство не поддерживает GATT-сервисы.",
        }));
        return;
      }

      const server = await device.gatt.connect();
      if (entry.userDisconnected || !server.connected) return;

      const subscribeChar = async (
        ch: BluetoothRemoteGATTCharacteristic,
        handler: (dv: DataView) => void
      ) => {
        const onChange = (ev: Event) => {
          const target = ev.target as BluetoothRemoteGATTCharacteristic | null;
          if (target?.value) handler(target.value);
        };
        await ch.startNotifications();
        ch.addEventListener("characteristicvaluechanged", onChange);
        entry.cleanups.push(() => {
          ch.removeEventListener("characteristicvaluechanged", onChange);
          void ch.stopNotifications().catch(() => {});
        });
      };

      let serviceUuids: string[] = [];
      try {
        const services = await server.getPrimaryServices();
        serviceUuids = services.map((s) => formatServiceLabel(s.uuid));
      } catch {
        // Some BLE devices restrict full service enumeration
      }

      if (entry.userDisconnected || !server.connected) return;

      let hasUartWrite = false;
      let hasUartNotify = false;

      // Battery Level
      try {
        const svc = await server.getPrimaryService(BATTERY_SERVICE);
        const ch = await svc.getCharacteristic(BATTERY_LEVEL_CHAR);
        const readVal = (dv: DataView) => {
          if (dv.byteLength >= 1) {
            patchTelemetry(device.id, { batteryPct: dv.getUint8(0) });
          }
        };
        if (ch.properties.read) {
          readVal(await ch.readValue());
        }
        if (ch.properties.notify && !entry.userDisconnected && server.connected) {
          await subscribeChar(ch, readVal);
        }
      } catch {
        // optional
      }

      if (entry.userDisconnected || !server.connected) return;

      // Device Information
      try {
        const svc = await server.getPrimaryService(DEVICE_INFO_SERVICE);
        try {
          const mfgCh = await svc.getCharacteristic(MANUFACTURER_CHAR);
          if (mfgCh.properties.read) {
            const mfg = decodeText(await mfgCh.readValue());
            if (mfg) patchTelemetry(device.id, { manufacturer: mfg });
          }
        } catch {
          // optional
        }
        try {
          const modelCh = await svc.getCharacteristic(MODEL_CHAR);
          if (modelCh.properties.read) {
            const model = decodeText(await modelCh.readValue());
            if (model) patchTelemetry(device.id, { model });
          }
        } catch {
          // optional
        }
      } catch {
        // optional
      }

      if (entry.userDisconnected || !server.connected) return;

      // Heart Rate Monitor
      try {
        const svc = await server.getPrimaryService(HEART_RATE_SERVICE);
        const ch = await svc.getCharacteristic(HEART_RATE_CHAR);
        await subscribeChar(ch, (dv) => {
          const bpm = parseHeartRate(dv);
          if (bpm !== null && bpm > 0) {
            patchTelemetry(device.id, { heartRateBpm: bpm });
          }
        });
      } catch {
        // optional
      }

      if (entry.userDisconnected || !server.connected) return;

      // Environmental Sensing (temperature, humidity, pressure)
      try {
        const svc = await server.getPrimaryService(ENV_SENSING_SERVICE);
        try {
          const tempCh = await svc.getCharacteristic(TEMP_CHAR);
          const applyTemp = (dv: DataView) => {
            if (dv.byteLength >= 2) {
              const tempC = dv.getInt16(0, true) / 100;
              patchTelemetry(device.id, { temperatureC: Number(tempC.toFixed(1)) });
            }
          };
          if (tempCh.properties.read) {
            applyTemp(await tempCh.readValue());
          }
          if (tempCh.properties.notify && !entry.userDisconnected && server.connected) {
            await subscribeChar(tempCh, applyTemp);
          }
        } catch {
          // optional
        }
        try {
          const humCh = await svc.getCharacteristic(HUMIDITY_CHAR);
          const applyHum = (dv: DataView) => {
            if (dv.byteLength >= 2) {
              const hum = dv.getUint16(0, true) / 100;
              patchTelemetry(device.id, { humidityPct: Math.round(hum) });
            }
          };
          if (humCh.properties.read) {
            applyHum(await humCh.readValue());
          }
          if (humCh.properties.notify && !entry.userDisconnected && server.connected) {
            await subscribeChar(humCh, applyHum);
          }
        } catch {
          // optional
        }
        try {
          const pressCh = await svc.getCharacteristic(PRESSURE_CHAR);
          if (pressCh.properties.read) {
            const dv = await pressCh.readValue();
            if (dv.byteLength >= 4) {
              const hpa = dv.getUint32(0, true) / 1000;
              patchTelemetry(device.id, { pressureHpa: Math.round(hpa) });
            }
          }
        } catch {
          // optional
        }
      } catch {
        // optional
      }

      if (entry.userDisconnected || !server.connected) return;

      // Nordic UART Service (custom ToF/LiDAR/Ultrasonic/IMU/smart-glasses bridges)
      try {
        const uartSvc = await server.getPrimaryService(NORDIC_UART_SERVICE);
        try {
          const rxCh = await uartSvc.getCharacteristic(NORDIC_UART_RX_CHAR);
          entry.uartRx = rxCh;
          hasUartWrite = Boolean(rxCh.properties.write || rxCh.properties.writeWithoutResponse);
        } catch {
          // optional
        }
        try {
          const txCh = await uartSvc.getCharacteristic(NORDIC_UART_TX_CHAR);
          hasUartNotify = true;
          await subscribeChar(txCh, (dv) => {
            const chunk = decodeText(dv);
            if (!chunk) return;
            entry.uartBuffer += chunk;
            if (entry.uartBuffer.length > MAX_UART_BUFFER_CHARS) {
              entry.uartBuffer = entry.uartBuffer.slice(-MAX_UART_BUFFER_CHARS);
            }

            const toProcess: string[] = [];
            if (/[\r\n]/.test(entry.uartBuffer)) {
              const parts = entry.uartBuffer.split(/[\r\n]+/);
              entry.uartBuffer = parts.pop() ?? "";
              for (const p of parts) {
                if (p.trim()) toProcess.push(p);
              }
            } else {
              const trimmed = entry.uartBuffer.trim();
              if (trimmed.startsWith("{") && trimmed.endsWith("}")) {
                toProcess.push(trimmed);
                entry.uartBuffer = "";
              }
            }

            if (toProcess.length === 0) return;

            setDevices((prev) =>
              prev.map((item) => {
                if (item.id !== device.id) return item;
                let nextTelemetry = item.telemetry;
                for (const line of toProcess) {
                  nextTelemetry = {
                    ...nextTelemetry,
                    ...parseUartTelemetry(line, nextTelemetry),
                  };
                }
                return { ...item, telemetry: nextTelemetry };
              })
            );
          });
        } catch {
          // optional
        }
      } catch {
        // optional
      }

      if (entry.userDisconnected || !server.connected) return;

      entry.reconnectAttempts = 0;
      updateDeviceState(device.id, (prev) => ({
        ...prev,
        status: "connected",
        services: serviceUuids,
        hasUartWrite,
        hasUartNotify,
        error: null,
      }));
    },
    [patchTelemetry, updateDeviceState]
  );

  const scheduleReconnect = useCallback(
    (entry: InternalDeviceEntry) => {
      if (entry.userDisconnected) return;
      if (entry.reconnectTimer !== null) {
        window.clearTimeout(entry.reconnectTimer);
      }
      if (entry.reconnectAttempts >= 6) {
        updateDeviceState(entry.device.id, (prev) => ({
          ...prev,
          status: "disconnected",
          error: "Связь потеряна. Нажмите «Переподключить».",
        }));
        return;
      }
      const delay = Math.min(12_000, 1200 * Math.pow(1.6, entry.reconnectAttempts));
      entry.reconnectAttempts += 1;
      updateDeviceState(entry.device.id, (prev) => ({
        ...prev,
        status: "reconnecting",
      }));
      entry.reconnectTimer = window.setTimeout(() => {
        entry.reconnectTimer = null;
        if (entry.userDisconnected) return;
        void attachGattSession(entry).catch(() => {
          scheduleReconnect(entry);
        });
      }, delay);
    },
    [attachGattSession, updateDeviceState]
  );

  const bindAndConnectDevice = useCallback(
    async (bleDevice: ExtendedBluetoothDevice) => {
      const id = bleDevice.id;
      const name = bleDevice.name?.trim() || `BLE-${id.slice(0, 6)}`;

      const existing = entriesRef.current.get(id);
      if (existing) {
        existing.userDisconnected = false;
        existing.reconnectAttempts = 0;
        if (existing.reconnectTimer !== null) {
          window.clearTimeout(existing.reconnectTimer);
          existing.reconnectTimer = null;
        }
      }

      const entry: InternalDeviceEntry = existing ?? {
        device: bleDevice,
        uartRx: null,
        uartBuffer: "",
        userDisconnected: false,
        reconnectTimer: null,
        reconnectAttempts: 0,
        onDisconnected: null,
        cleanups: [],
      };
      entriesRef.current.set(id, entry);

      // Attach exactly one gattserverdisconnected listener per device entry
      if (!entry.onDisconnected) {
        const onDisconnected = () => {
          runCleanups(entry);
          if (entry.userDisconnected) {
            updateDeviceState(id, (prev) => ({
              ...prev,
              status: "disconnected",
              error: null,
            }));
            return;
          }
          scheduleReconnect(entry);
        };
        entry.onDisconnected = onDisconnected;
        bleDevice.addEventListener("gattserverdisconnected", onDisconnected);
      }

      setDevices((prev) => {
        if (prev.some((d) => d.id === id)) {
          return prev.map((d) =>
            d.id === id ? { ...d, status: "connecting", error: null } : d
          );
        }
        return [
          ...prev,
          {
            id,
            name,
            status: "connecting",
            services: [],
            hasUartWrite: false,
            hasUartNotify: false,
            telemetry: emptyTelemetry(),
            error: null,
          },
        ];
      });

      try {
        await attachGattSession(entry);
        setLastError(null);
        onNoticeRef.current?.(`bluetooth: ${name}`, "system");
      } catch (err) {
        const { message } = formatBleError(err);
        updateDeviceState(id, (prev) => ({
          ...prev,
          status: "disconnected",
          error: message,
        }));
        setLastError(message);
      }
    },
    [attachGattSession, scheduleReconnect, updateDeviceState]
  );

  const connectBluetoothDevice = useCallback(async () => {
    const bt = getBluetoothApi();
    if (!bt) {
      const msg =
        "Web Bluetooth не поддерживается в этом браузере. Используйте Chrome, Edge или Android; аудиогарнитуры доступны ниже.";
      setLastError(msg);
      onNoticeRef.current?.("bluetooth недоступен в браузере", "error");
      return;
    }
    if (!window.isSecureContext) {
      const msg =
        "Web Bluetooth работает только по защищённому соединению HTTPS (или localhost).";
      setLastError(msg);
      onNoticeRef.current?.("нужен HTTPS для bluetooth", "error");
      return;
    }
    if (checkBlePolicyBlocked()) {
      setIsBlePolicyBlocked(true);
      const msg =
        "Web Bluetooth заблокирован политикой встроенного окна. Откройте приложение в отдельной вкладке Chrome/Edge или на Android.";
      setLastError(msg);
      onNoticeRef.current?.("откройте в отдельной вкладке для bluetooth", "error");
      return;
    }

    setIsScanning(true);
    setLastError(null);
    try {
      const bleDevice = (await bt.requestDevice({
        acceptAllDevices: true,
        optionalServices: OPTIONAL_SERVICES,
      })) as ExtendedBluetoothDevice;
      await bindAndConnectDevice(bleDevice);
    } catch (err) {
      const { isAbort, message } = formatBleError(err);
      if (!isAbort) {
        if (/permissions policy/i.test(message)) {
          setIsBlePolicyBlocked(true);
        }
        setLastError(message);
        onNoticeRef.current?.("ошибка bluetooth", "error");
      }
    } finally {
      setIsScanning(false);
    }
  }, [bindAndConnectDevice]);

  const reconnectDevice = useCallback(
    async (deviceId: string) => {
      const entry = entriesRef.current.get(deviceId);
      if (!entry) return;
      await bindAndConnectDevice(entry.device);
    },
    [bindAndConnectDevice]
  );

  const disconnectDevice = useCallback((deviceId: string) => {
    const entry = entriesRef.current.get(deviceId);
    if (entry) {
      entry.userDisconnected = true;
      if (entry.reconnectTimer !== null) {
        window.clearTimeout(entry.reconnectTimer);
        entry.reconnectTimer = null;
      }
      runCleanups(entry);
      if (entry.onDisconnected) {
        try {
          entry.device.removeEventListener("gattserverdisconnected", entry.onDisconnected);
        } catch {
          // ignore
        }
        entry.onDisconnected = null;
      }
      try {
        if (entry.device.gatt?.connected) {
          entry.device.gatt.disconnect();
        }
      } catch {
        // ignore
      }
      if (typeof entry.device.forget === "function") {
        void entry.device.forget().catch(() => {});
      }
      entriesRef.current.delete(deviceId);
    }
    setDevices((prev) => prev.filter((d) => d.id !== deviceId));
  }, []);

  const sendUartCommand = useCallback(
    async (deviceId: string, command: string): Promise<boolean> => {
      const entry = entriesRef.current.get(deviceId);
      const rx = entry?.uartRx;
      if (!rx || !command.trim() || !entry?.device.gatt?.connected) return false;
      try {
        const payload = new TextEncoder().encode(`${command.trim()}\n`);
        if (rx.writeValueWithoutResponse && rx.properties.writeWithoutResponse) {
          await rx.writeValueWithoutResponse(payload);
        } else if (rx.writeValueWithResponse) {
          await rx.writeValueWithResponse(payload);
        } else {
          await rx.writeValue(payload);
        }
        return true;
      } catch {
        onNoticeRef.current?.("не удалось отправить BLE-команду", "error");
        return false;
      }
    },
    []
  );

  // Clean up all active BLE connections and event listeners on unmount
  useEffect(() => {
    const entries = entriesRef.current;
    return () => {
      for (const entry of entries.values()) {
        entry.userDisconnected = true;
        if (entry.reconnectTimer !== null) {
          window.clearTimeout(entry.reconnectTimer);
        }
        runCleanups(entry);
        if (entry.onDisconnected) {
          try {
            entry.device.removeEventListener(
              "gattserverdisconnected",
              entry.onDisconnected
            );
          } catch {
            // ignore
          }
          entry.onDisconnected = null;
        }
        try {
          if (entry.device.gatt?.connected) {
            entry.device.gatt.disconnect();
          }
        } catch {
          // ignore
        }
      }
      entries.clear();
    };
  }, []);

  const connectedDevices = useMemo(
    () => devices.filter((d) => d.status === "connected"),
    [devices]
  );

  // Compact HUD readout showing only real live telemetry from connected BLE devices
  const { hudReadingText, hasObstacleAlert, spatialContextSummary } = useMemo(() => {
    if (connectedDevices.length === 0) {
      return {
        hudReadingText: "",
        hasObstacleAlert: false,
        spatialContextSummary: "",
      };
    }

    const hudParts: string[] = [];
    const ctxLines: string[] = ["Подключённые Bluetooth-устройства и сенсоры:"];
    let obstacleAlert = false;

    for (const dev of connectedDevices) {
      const t = dev.telemetry;
      const details: string[] = [];
      if (t.distanceM !== null) {
        details.push(`дистанция ${t.distanceM}м`);
        if (hudParts.length < 3) hudParts.push(`${t.distanceM}м`);
      }
      if (t.obstacleAlert) {
        obstacleAlert = true;
        details.push("ПРЕПЯТСТВИЕ БЛИЗКО");
      }
      if (t.headingDeg !== null) {
        const ori = [
          `курс ${t.headingDeg}°`,
          t.pitchDeg !== null ? `тангаж ${t.pitchDeg}°` : "",
          t.rollDeg !== null ? `крен ${t.rollDeg}°` : "",
        ]
          .filter(Boolean)
          .join(", ");
        details.push(ori);
        if (hudParts.length < 3) hudParts.push(`${t.headingDeg}°`);
      }
      if (t.heartRateBpm !== null) {
        details.push(`пульс ${t.heartRateBpm} уд/мин`);
        if (hudParts.length < 3) hudParts.push(`${t.heartRateBpm}bpm`);
      }
      if (t.temperatureC !== null) {
        details.push(`температура ${t.temperatureC}°C`);
        if (hudParts.length < 3) hudParts.push(`${t.temperatureC}°C`);
      }
      if (t.humidityPct !== null) {
        details.push(`влажность ${t.humidityPct}%`);
      }
      if (t.pressureHpa !== null) {
        details.push(`давление ${t.pressureHpa} гПа`);
      }
      if (t.batteryPct !== null) {
        details.push(`заряд ${t.batteryPct}%`);
      }
      if (t.lastUartText && t.distanceM === null && t.headingDeg === null) {
        details.push(`данные: ${t.lastUartText}`);
      }
      const meta = [t.manufacturer, t.model].filter(Boolean).join(" ");
      ctxLines.push(
        `- ${dev.name}${meta ? ` (${meta})` : ""}: ${
          details.length > 0 ? details.join(", ") : "подключено"
        }`
      );
    }

    return {
      hudReadingText: hudParts.join(" · "),
      hasObstacleAlert: obstacleAlert,
      spatialContextSummary: ctxLines.join("\n"),
    };
  }, [connectedDevices]);

  return {
    isBleSupported,
    isSecureContextOk,
    isBlePolicyBlocked,
    isBleAvailable,
    devices,
    connectedCount: connectedDevices.length,
    audioInputs,
    audioOutputs,
    audioLabelsHidden,
    isScanning,
    lastError,
    hudReadingText,
    hasObstacleAlert,
    spatialContextSummary,
    connectBluetoothDevice,
    reconnectDevice,
    disconnectDevice,
    sendUartCommand,
    refreshAudioDevices,
    requestMicAndRefreshAudio,
  };
}
