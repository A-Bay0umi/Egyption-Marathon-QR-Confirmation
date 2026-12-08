import type {
  ActivityLog,
  ColumnMapping,
  ConflictDeliveryEntry,
  DeliverableItem,
  DeliveryConflict,
  DeliveryRecord,
  ItemProgressStat,
  MarathonEvent,
  Organizer,
  Participant,
} from './types';

const EASTERN_ARABIC_DIGITS = ['٠', '١', '٢', '٣', '٤', '٥', '٦', '٧', '٨', '٩'];
const PERSIAN_DIGITS = ['۰', '۱', '۲', '۳', '۴', '۵', '۶', '۷', '۸', '۹'];

export function toWesternDigits(input: string): string {
  let out = input;
  for (let i = 0; i < 10; i++) {
    out = out.replaceAll(EASTERN_ARABIC_DIGITS[i], String(i));
    out = out.replaceAll(PERSIAN_DIGITS[i], String(i));
  }
  return out;
}

export function normalizeBarcode(raw: string): string {
  const western = toWesternDigits(String(raw ?? ''));
  return western
    .trim()
    .replace(/[\u200B-\u200D\uFEFF]/g, '')
    .replace(/\s+/g, '-')
    .replace(/[^a-zA-Z0-9_\-]/g, '');
}

export function normalizeArabicText(raw: string): string {
  return toWesternDigits(String(raw ?? ''))
    .trim()
    .toLowerCase()
    .replace(/[أإآ]/g, 'ا')
    .replace(/ة/g, 'ه')
    .replace(/ى/g, 'ي')
    .replace(/[\u064B-\u065F\u0670]/g, '');
}

export function generateSearchKeywords(
  dynamicData: Record<string, string>,
  searchFields: string[],
  barcode: string
): string[] {
  const keywords = new Set<string>();
  const normBarcode = normalizeBarcode(barcode).toLowerCase();
  if (normBarcode) {
    keywords.add(normBarcode);
  }

  for (const field of searchFields) {
    const rawVal = String(dynamicData[field] ?? '').trim();
    if (!rawVal) continue;

    const normalized = normalizeArabicText(rawVal);
    if (!normalized) continue;

    keywords.add(normalized);

    const tokens = normalized.split(/[\s\-_/]+/).filter(Boolean);
    for (const token of tokens) {
      keywords.add(token);
      if (token.length >= 2) {
        for (let len = 2; len <= Math.min(token.length, 6); len++) {
          keywords.add(token.slice(0, len));
        }
      }
      // Phone number or numeric suffix matching (last 4 to 6 digits)
      const digitsOnly = token.replace(/\D/g, '');
      if (digitsOnly.length >= 4) {
        keywords.add(digitsOnly);
        keywords.add(digitsOnly.slice(-4));
        if (digitsOnly.length >= 6) {
          keywords.add(digitsOnly.slice(-6));
        }
      }
    }
  }

  return Array.from(keywords).slice(0, 60);
}

export function matchesSearchQuery(participant: Participant, rawQuery: string): boolean {
  const q = normalizeArabicText(rawQuery);
  if (!q) return false;

  const qBarcode = normalizeBarcode(rawQuery).toLowerCase();
  if (qBarcode && participant.barcode.toLowerCase().includes(qBarcode)) {
    return true;
  }

  for (const kw of participant.searchKeywords) {
    if (kw.includes(q) || q === kw) {
      return true;
    }
  }

  for (const val of Object.values(participant.dynamicData)) {
    if (normalizeArabicText(String(val)).includes(q)) {
      return true;
    }
  }

  return false;
}

export function getPrerequisiteItem(
  item: DeliverableItem,
  allItems: DeliverableItem[]
): DeliverableItem | null {
  if (!item.dependsOnItemId) return null;
  return allItems.find((i) => i.id === item.dependsOnItemId) ?? null;
}

export function isPrerequisiteMet(
  participant: Participant,
  item: DeliverableItem,
  allItems: DeliverableItem[]
): boolean {
  const prereq = getPrerequisiteItem(item, allItems);
  if (!prereq) return true;
  return participant.deliveries?.[prereq.id]?.status === 'delivered';
}

export function countEligibleForItem(
  participants: Participant[],
  item: DeliverableItem,
  allItems: DeliverableItem[]
): { eligible: number; prerequisiteItem: DeliverableItem | null } {
  const prerequisiteItem = getPrerequisiteItem(item, allItems);
  if (!prerequisiteItem) {
    return { eligible: participants.length, prerequisiteItem: null };
  }
  let eligible = 0;
  for (const p of participants) {
    if (p.deliveries?.[prerequisiteItem.id]?.status === 'delivered') {
      eligible += 1;
    }
  }
  return { eligible, prerequisiteItem };
}

export function wouldCreateDependencyCycle(
  items: DeliverableItem[],
  itemId: string,
  candidatePrereqId: string
): boolean {
  if (!candidatePrereqId) return false;
  if (candidatePrereqId === itemId) return true;
  const map = new Map(items.map((i) => [i.id, i]));
  let cursor: string | undefined = candidatePrereqId;
  const visited = new Set<string>([itemId]);
  while (cursor) {
    if (visited.has(cursor)) return true;
    visited.add(cursor);
    cursor = map.get(cursor)?.dependsOnItemId;
  }
  return false;
}

export type DeliveryAttemptResult =
  | {
      ok: true;
      updatedParticipant: Participant;
      updatedOrganizer: Organizer;
      logEntry: ActivityLog;
      deliveryRecord: DeliveryRecord;
    }
  | {
      ok: false;
      reason:
        | 'organizer_frozen'
        | 'unauthorized_item'
        | 'already_delivered'
        | 'prerequisite_not_met';
      existingDelivery?: DeliveryRecord;
      missingItemId?: string;
      missingItemName?: string;
    };

export function extractParticipantDisplayName(
  participant: Participant,
  displayFields: string[],
  nameField?: string
): string {
  const explicitKey = nameField?.trim();
  const candidateKeys = [
    ...(explicitKey ? [explicitKey] : []),
    ...Object.keys(participant.dynamicData).filter(
      (k) => k !== explicitKey && /اسم|name|full|متسابق|مشترك/i.test(k)
    ),
    ...displayFields,
  ];

  for (const key of candidateKeys) {
    const val = participant.dynamicData[key];
    if (val && String(val).trim()) {
      return String(val).trim();
    }
  }
  return participant.barcode;
}

export function attemptLocalDelivery(params: {
  eventId: string;
  participant: Participant;
  organizer: Organizer;
  item: DeliverableItem;
  displayFields: string[];
  nameField?: string;
  allItems?: DeliverableItem[];
  nowIso?: string;
  viaOffline?: boolean;
  clientDeliveredAt?: string;
  deviceId?: string;
}): DeliveryAttemptResult {
  const {
    eventId,
    participant,
    organizer,
    item,
    displayFields,
    nameField,
    allItems,
    viaOffline,
    clientDeliveredAt,
    deviceId,
  } = params;
  const nowIso = params.nowIso ?? new Date().toISOString();

  if (!organizer.isActive) {
    return { ok: false, reason: 'organizer_frozen' };
  }

  if (!organizer.assignedItems.includes(item.id)) {
    return { ok: false, reason: 'unauthorized_item' };
  }

  if (item.dependsOnItemId) {
    const prereqItem = allItems?.find((i) => i.id === item.dependsOnItemId);
    const prereqValid = !allItems || Boolean(prereqItem);
    if (prereqValid && participant.deliveries?.[item.dependsOnItemId]?.status !== 'delivered') {
      return {
        ok: false,
        reason: 'prerequisite_not_met',
        missingItemId: item.dependsOnItemId,
        missingItemName: prereqItem?.name ?? 'الخطوة السابقة',
      };
    }
  }

  const existingDelivery = participant.deliveries?.[item.id];
  if (existingDelivery && existingDelivery.status === 'delivered') {
    return {
      ok: false,
      reason: 'already_delivered',
      existingDelivery,
    };
  }

  const deliveryRecord: DeliveryRecord = {
    status: 'delivered',
    deliveredByOrganizerId: organizer.id,
    deliveredByOrganizerName: organizer.name,
    deliveredAt: nowIso,
  };

  const updatedParticipant: Participant = {
    ...participant,
    deliveries: {
      ...participant.deliveries,
      [item.id]: deliveryRecord,
    },
  };

  const updatedOrganizer: Organizer = {
    ...organizer,
    deliveredCount: (organizer.deliveredCount || 0) + 1,
  };

  const logEntry: ActivityLog = {
    id: `log_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`,
    eventId,
    participantName: extractParticipantDisplayName(participant, displayFields, nameField),
    barcode: participant.barcode,
    itemId: item.id,
    itemName: item.name,
    organizerId: organizer.id,
    organizerName: organizer.name,
    action: 'delivered',
    timestamp: nowIso,
    viaOffline: Boolean(viaOffline),
    clientDeliveredAt: clientDeliveredAt ?? nowIso,
    ...(deviceId ? { deviceId } : {}),
  };

  return {
    ok: true,
    updatedParticipant,
    updatedOrganizer,
    logEntry,
    deliveryRecord,
  };
}

export function adminUndoDelivery(params: {
  eventId: string;
  participant: Participant;
  item: DeliverableItem;
  adminName: string;
  displayFields: string[];
  nameField?: string;
  nowIso?: string;
}): { updatedParticipant: Participant; logEntry: ActivityLog } {
  const { eventId, participant, item, adminName, displayFields, nameField } = params;
  const nowIso = params.nowIso ?? new Date().toISOString();

  const nextDeliveries = { ...participant.deliveries };
  delete nextDeliveries[item.id];

  const updatedParticipant: Participant = {
    ...participant,
    deliveries: nextDeliveries,
  };

  const logEntry: ActivityLog = {
    id: `log_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`,
    eventId,
    participantName: extractParticipantDisplayName(participant, displayFields, nameField),
    barcode: participant.barcode,
    itemId: item.id,
    itemName: item.name,
    organizerId: 'admin',
    organizerName: adminName,
    action: 'undone',
    timestamp: nowIso,
  };

  return { updatedParticipant, logEntry };
}

export type OrganizerUndoResult =
  | {
      ok: true;
      updatedParticipant: Participant;
      updatedOrganizer: Organizer;
      logEntry: ActivityLog;
    }
  | {
      ok: false;
      reason: 'organizer_frozen' | 'not_delivered';
    };

export function organizerUndoDelivery(params: {
  eventId: string;
  participant: Participant;
  organizer: Organizer;
  item: DeliverableItem;
  displayFields: string[];
  nameField?: string;
  nowIso?: string;
  viaOffline?: boolean;
  clientDeliveredAt?: string;
  deviceId?: string;
}): OrganizerUndoResult {
  const {
    eventId,
    participant,
    organizer,
    item,
    displayFields,
    nameField,
    viaOffline,
    clientDeliveredAt,
    deviceId,
  } = params;
  const nowIso = params.nowIso ?? new Date().toISOString();

  if (!organizer.isActive) {
    return { ok: false, reason: 'organizer_frozen' };
  }

  if (participant.deliveries?.[item.id]?.status !== 'delivered') {
    return { ok: false, reason: 'not_delivered' };
  }

  const nextDeliveries = { ...participant.deliveries };
  delete nextDeliveries[item.id];

  const updatedParticipant: Participant = {
    ...participant,
    deliveries: nextDeliveries,
  };

  const updatedOrganizer: Organizer = {
    ...organizer,
    deliveredCount: Math.max(0, (organizer.deliveredCount || 0) - 1),
  };

  const logEntry: ActivityLog = {
    id: `log_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`,
    eventId,
    participantName: extractParticipantDisplayName(participant, displayFields, nameField),
    barcode: participant.barcode,
    itemId: item.id,
    itemName: item.name,
    organizerId: organizer.id,
    organizerName: organizer.name,
    action: 'undone',
    timestamp: nowIso,
    viaOffline: Boolean(viaOffline),
    clientDeliveredAt: clientDeliveredAt ?? nowIso,
    ...(deviceId ? { deviceId } : {}),
  };

  return { ok: true, updatedParticipant, updatedOrganizer, logEntry };
}

export interface ParticipantFieldEntry {
  key: string;
  label: string;
  value: string;
  isHighlight: boolean;
}

const PRIMARY_HINT_REGEX =
  /مقاس|size|t[\s\-_]*shirt|تيشيرت|صدر|bib|مسافة|distance|category|فئة|wave|مجموعة/i;

export function suggestDefaultPrimaryFields(fields: string[]): string[] {
  const hinted = fields.filter((f) => PRIMARY_HINT_REGEX.test(f));
  if (hinted.length > 0) {
    return hinted.slice(0, 3);
  }
  return fields.slice(0, 2);
}

export function partitionParticipantDisplayFields(
  participant: Participant,
  event: Pick<MarathonEvent, 'displayFields' | 'primaryDisplayFields' | 'displayLabels' | 'nameField'>
): {
  displayName: string;
  primaryFields: ParticipantFieldEntry[];
  extraFields: ParticipantFieldEntry[];
} {
  const displayName = extractParticipantDisplayName(
    participant,
    event.displayFields,
    event.nameField
  );

  const dynamicEntries = participant.dynamicData ?? {};
  const rawPool =
    event.displayFields.length > 0
      ? [...event.displayFields, ...(event.primaryDisplayFields ?? [])]
      : Object.keys(dynamicEntries);

  const seen = new Set<string>();
  const validKeys: string[] = [];
  for (const key of rawPool) {
    if (!key || seen.has(key)) continue;
    seen.add(key);
    const rawVal = dynamicEntries[key];
    const trimmed = rawVal !== undefined && rawVal !== null ? String(rawVal).trim() : '';
    if (!trimmed) continue;
    if (key === event.nameField || trimmed === displayName) continue;
    validKeys.push(key);
  }

  const primaryKeyList = Array.isArray(event.primaryDisplayFields)
    ? event.primaryDisplayFields
    : suggestDefaultPrimaryFields(validKeys);

  const primarySet = new Set(primaryKeyList);

  const toEntry = (key: string): ParticipantFieldEntry => ({
    key,
    label: event.displayLabels?.[key] || key,
    value: String(dynamicEntries[key]).trim(),
    isHighlight: /مقاس|size|t[\s\-_]*shirt|تيشيرت|صدر|bib/i.test(key),
  });

  const primaryFields = validKeys.filter((k) => primarySet.has(k)).map(toEntry);
  const extraFields = validKeys.filter((k) => !primarySet.has(k)).map(toEntry);

  return { displayName, primaryFields, extraFields };
}

function getEffectiveLogTimeMs(log: ActivityLog): number {
  const raw = log.clientDeliveredAt || log.timestamp;
  const ms = Date.parse(raw);
  if (!Number.isNaN(ms)) return ms;
  const fallbackMs = Date.parse(log.timestamp);
  return Number.isNaN(fallbackMs) ? 0 : fallbackMs;
}

export function detectDeliveryConflicts(
  logs: ActivityLog[],
  organizers?: Organizer[]
): DeliveryConflict[] {
  const boothByOrgId = new Map<string, string>();
  if (organizers) {
    for (const org of organizers) {
      if (org.boothName) {
        boothByOrgId.set(org.id, org.boothName);
      }
    }
  }

  const groups = new Map<string, ActivityLog[]>();
  for (const log of logs) {
    const itemKey = log.itemId || log.itemName;
    if (!log.barcode || !itemKey) continue;
    const key = `${log.barcode}__${itemKey}`;
    const bucket = groups.get(key);
    if (bucket) {
      bucket.push(log);
    } else {
      groups.set(key, [log]);
    }
  }

  const conflicts: DeliveryConflict[] = [];

  for (const [conflictKey, groupLogs] of groups.entries()) {
    const sorted = [...groupLogs].sort((a, b) => {
      const diff = getEffectiveLogTimeMs(a) - getEffectiveLogTimeMs(b);
      if (diff !== 0) return diff;
      const serverDiff = (Date.parse(a.timestamp) || 0) - (Date.parse(b.timestamp) || 0);
      if (serverDiff !== 0) return serverDiff;
      return a.id.localeCompare(b.id);
    });

    let state: 'none' | 'delivered' = 'none';
    let currentDeliveries: ActivityLog[] = [];
    let hasConflict = false;

    for (const entry of sorted) {
      if (entry.action === 'delivered') {
        if (state === 'delivered') {
          hasConflict = true;
        }
        state = 'delivered';
        currentDeliveries.push(entry);
      } else if (entry.action === 'undone') {
        state = 'none';
        currentDeliveries = [];
        hasConflict = false;
      }
    }

    if (hasConflict && currentDeliveries.length >= 2) {
      const latestLog = currentDeliveries[currentDeliveries.length - 1];
      const deliveries: ConflictDeliveryEntry[] = currentDeliveries.map((d) => ({
        logId: d.id,
        organizerId: d.organizerId,
        organizerName: d.organizerName,
        boothName: boothByOrgId.get(d.organizerId) || undefined,
        timestamp: d.clientDeliveredAt || d.timestamp,
        clientDeliveredAt: d.clientDeliveredAt,
        viaOffline: Boolean(d.viaOffline),
        deviceId: d.deviceId,
      }));

      conflicts.push({
        conflictKey,
        barcode: latestLog.barcode,
        participantName: latestLog.participantName || latestLog.barcode,
        itemId: latestLog.itemId || latestLog.itemName,
        itemName: latestLog.itemName,
        deliveries,
      });
    }
  }

  return conflicts.sort((a, b) => {
    const aLast = Date.parse(a.deliveries[a.deliveries.length - 1]?.timestamp ?? '') || 0;
    const bLast = Date.parse(b.deliveries[b.deliveries.length - 1]?.timestamp ?? '') || 0;
    return bLast - aLast;
  });
}

export function computeEventStats(
  participants: Participant[],
  deliverableItems: DeliverableItem[]
): ItemProgressStat[] {
  const totalParticipants = participants.length;
  return deliverableItems.map((item) => {
    let delivered = 0;
    for (const p of participants) {
      if (p.deliveries?.[item.id]?.status === 'delivered') {
        delivered += 1;
      }
    }
    const { eligible, prerequisiteItem } = countEligibleForItem(
      participants,
      item,
      deliverableItems
    );
    const percentage = eligible > 0 ? Math.min(100, Math.round((delivered / eligible) * 100)) : 0;
    return {
      itemId: item.id,
      itemName: item.name,
      delivered,
      total: eligible,
      totalParticipants,
      prerequisiteName: prerequisiteItem?.name,
      percentage,
    };
  });
}

export function autoSuggestColumnMapping(headers: string[]): ColumnMapping {
  const cleanHeaders = headers.filter((h) => String(h).trim().length > 0);
  const barcodeField =
    cleanHeaders.find((h) => /barcode|باركود|كود|id|code|qr/i.test(h)) ??
    cleanHeaders.find((h) => /bib|صدر|رقم/i.test(h)) ??
    cleanHeaders[0] ??
    '';

  const nameField =
    cleanHeaders.find(
      (h) =>
        h !== barcodeField &&
        /^(?:الاسم|اسم|name|full\s*name|participant\s*name|runner\s*name|اسم\s*المتسابق|الاسم\s*الكامل)$/i.test(
          h.trim()
        )
    ) ??
    cleanHeaders.find(
      (h) => h !== barcodeField && /اسم|name|full|متسابق|مشترك/i.test(h)
    ) ??
    '';

  const searchFields = cleanHeaders.filter((h) =>
    /اسم|name|موبايل|هاتف|جوال|phone|mobile|bib|صدر|barcode|باركود/i.test(h)
  );

  const displayFields = cleanHeaders.filter(
    (h) =>
      h !== barcodeField &&
      /اسم|name|مقاس|size|tshirt|تيشيرت|bib|صدر|فئة|category|سباق|مسافة|distance|wave|مجموعة/i.test(h)
  );

  const fallbackDisplay =
    displayFields.length > 0
      ? displayFields
      : cleanHeaders.filter((h) => h !== barcodeField).slice(0, 4);

  const displayLabels: Record<string, string> = {};
  for (const field of fallbackDisplay) {
    displayLabels[field] = field;
  }

  const nonNameDisplay = fallbackDisplay.filter((f) => f !== nameField);
  const primaryDisplayFields = suggestDefaultPrimaryFields(nonNameDisplay);

  return {
    barcodeField,
    nameField,
    searchFields: searchFields.length > 0 ? searchFields : cleanHeaders.slice(0, 3),
    displayFields: fallbackDisplay,
    primaryDisplayFields,
    displayLabels,
  };
}

export function formatArabicTime(iso: string): string {
  try {
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) return iso;
    return new Intl.DateTimeFormat('ar-EG', {
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
    }).format(d);
  } catch {
    return iso;
  }
}

export function formatRelativeArabicTime(iso: string, nowMs = Date.now()): string {
  try {
    const t = new Date(iso).getTime();
    if (Number.isNaN(t)) return '';
    const diffSec = Math.max(0, Math.floor((nowMs - t) / 1000));
    if (diffSec < 30) return 'منذ لحظات';
    if (diffSec < 60) return `منذ ${diffSec} ثانية`;
    const diffMin = Math.floor(diffSec / 60);
    if (diffMin < 60) return `منذ ${diffMin} دقيقة`;
    const diffHr = Math.floor(diffMin / 60);
    if (diffHr < 24) return `منذ ${diffHr} ساعة`;
    return formatArabicTime(iso);
  } catch {
    return '';
  }
}

export interface EventRegistrationState {
  isOpen: boolean;
  reason: 'open' | 'inactive' | 'manual_closed' | 'not_opened_yet' | 'ended';
  label: string;
  opensAtMs?: number;
  closesAtMs?: number;
}

export function getEventRegistrationState(
  event: Pick<
    MarathonEvent,
    'isActive' | 'registrationStatus' | 'registrationOpensAt' | 'registrationClosesAt'
  >,
  nowMs = Date.now()
): EventRegistrationState {
  const opensAtRaw = event.registrationOpensAt ? Date.parse(event.registrationOpensAt) : NaN;
  const closesAtRaw = event.registrationClosesAt ? Date.parse(event.registrationClosesAt) : NaN;
  const opensAtMs = Number.isNaN(opensAtRaw) ? undefined : opensAtRaw;
  const closesAtMs = Number.isNaN(closesAtRaw) ? undefined : closesAtRaw;

  if (!event.isActive) {
    return {
      isOpen: false,
      reason: 'inactive',
      label: 'الإيفنت غير مفعّل حالياً',
      opensAtMs,
      closesAtMs,
    };
  }

  if (event.registrationStatus === 'closed') {
    return {
      isOpen: false,
      reason: 'manual_closed',
      label: 'التسجيل مغلق حالياً',
      opensAtMs,
      closesAtMs,
    };
  }

  if (event.registrationStatus === 'open') {
    return {
      isOpen: true,
      reason: 'open',
      label: 'التسجيل مفتوح الآن',
      opensAtMs,
      closesAtMs,
    };
  }

  if (opensAtMs !== undefined && nowMs < opensAtMs) {
    return {
      isOpen: false,
      reason: 'not_opened_yet',
      label: 'لم يفتح التسجيل بعد',
      opensAtMs,
      closesAtMs,
    };
  }

  if (closesAtMs !== undefined && nowMs > closesAtMs) {
    return {
      isOpen: false,
      reason: 'ended',
      label: 'تم إغلاق التسجيل',
      opensAtMs,
      closesAtMs,
    };
  }

  return {
    isOpen: true,
    reason: 'open',
    label: 'التسجيل مفتوح الآن',
    opensAtMs,
    closesAtMs,
  };
}

export function formatArabicDateTime(iso?: string): string {
  if (!iso) return '';
  try {
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) return iso;
    return new Intl.DateTimeFormat('ar-EG', {
      year: 'numeric',
      month: 'short',
      day: 'numeric',
      hour: '2-digit',
      minute: '2-digit',
    }).format(d);
  } catch {
    return iso;
  }
}

export function toDateTimeLocalValue(iso?: string): string {
  if (!iso) return '';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '';
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

export function fromDateTimeLocalValue(localStr: string): string {
  const clean = localStr.trim();
  if (!clean) return '';
  const d = new Date(clean);
  if (Number.isNaN(d.getTime())) return '';
  return d.toISOString();
}
