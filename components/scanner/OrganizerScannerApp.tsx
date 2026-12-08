'use client';

import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import Link from 'next/link';
import { useRouter, useSearchParams } from 'next/navigation';
import { motion, AnimatePresence } from 'motion/react';
import {
  AlertTriangle,
  ArrowRight,
  Camera,
  CheckCircle2,
  ChevronDown,
  ChevronLeft,
  ClipboardList,
  Clock,
  Link2,
  Lock,
  Moon,
  RotateCcw,
  Search,
  Shield,
  ShieldAlert,
  ShieldCheck,
  Smartphone,
  Sun,
  Wifi,
  WifiOff,
  X,
} from 'lucide-react';
import { BarcodeCamera, type BarcodeCameraHandle } from './BarcodeCamera';
import { BrandLogo } from '@/components/BrandLogo';
import { PWAInstallButton } from '@/components/PWAInstallButton';
import { useOnlineStatus } from '@/hooks/useOnlineStatus';
import { useWebAudio } from '@/hooks/useWebAudio';
import {
  clearOrganizerSessionLocally,
  isAdminSavedLocally,
  normalizeWhatsAppPhone,
  parseOrganizerMagicInput,
  readOrganizerSessionLocally,
  saveOrganizerSessionLocally,
  type SavedOrganizerSession,
} from '@/lib/admin-auth';
import { testFirestoreConnection } from '@/lib/firebase';
import {
  commitAtomicDelivery,
  commitOrganizerUndo,
  subscribeActiveEvent,
  subscribeEventOrganizers,
  subscribeEventParticipants,
  subscribeOrganizerByToken,
  subscribeSingleEvent,
  waitForFirestorePendingWrites,
} from '@/lib/firestore-store';
import {
  countEligibleForItem,
  extractParticipantDisplayName,
  formatArabicDateTime,
  formatArabicTime,
  getEventRegistrationState,
  getPrerequisiteItem,
  isPrerequisiteMet,
  matchesSearchQuery,
  normalizeBarcode,
  partitionParticipantDisplayFields,
} from '@/lib/marathon-logic';
import { postAppsScriptWebhookChunks } from '@/lib/sheets-sync';
import type { DeliverableItem, MarathonEvent, Organizer, Participant } from '@/lib/types';

const THEME_STORAGE_KEY = 'marathon_high_contrast_dark';
const UNDO_WINDOW_MS = 10_000;

interface JustDeliveredState {
  barcode: string;
  itemId: string;
  itemName: string;
  expiresAt: number;
  deliveredAtIso: string;
  viaOffline: boolean;
}

export const OrganizerScannerApp: React.FC = () => {
  const router = useRouter();
  const searchParams = useSearchParams();
  const isOnline = useOnlineStatus();
  const {
    unlockAudio,
    vibrateLight,
    playSuccessSound,
    playDuplicateAlertSound,
    playNotFoundSound,
  } = useWebAudio();
  const cameraRef = useRef<BarcodeCameraHandle | null>(null);

  const [sessionReady, setSessionReady] = useState(false);
  const [session, setSession] = useState<SavedOrganizerSession | null>(null);
  const [adminLoggedIn, setAdminLoggedIn] = useState(false);
  const [darkMode, setDarkMode] = useState(false);

  // Manual link/code activation inside standalone installed PWA
  const [invitePasteInput, setInvitePasteInput] = useState('');
  const [invitePasteError, setInvitePasteError] = useState<string | null>(null);

  // Hidden Admin shortcut gesture state (5 rapid taps OR 1.5s long-press — zero visible UI/hints)
  const tapCountRef = useRef(0);
  const lastTapAtRef = useRef(0);
  const longPressTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  // Live Firestore data for the organizer's assigned event & current active event
  const [activeEvent, setActiveEvent] = useState<MarathonEvent | null>(null);
  const [nowMs, setNowMs] = useState(() => Date.now());
  const [eventData, setEventData] = useState<MarathonEvent | null>(null);
  const [eventLoaded, setEventLoaded] = useState(false);
  const [organizer, setOrganizer] = useState<Organizer | null>(null);
  const [allOrganizers, setAllOrganizers] = useState<Organizer[]>([]);
  const [organizerLoaded, setOrganizerLoaded] = useState(false);
  const [participants, setParticipants] = useState<Participant[]>([]);
  const [participantPendingWrites, setParticipantPendingWrites] = useState(false);
  const [waitPendingSync, setWaitPendingSync] = useState(false);
  const wasPendingWritesRef = useRef(false);

  // Selected task state (null prompts task picker when organizer has multiple tasks)
  const [selectedRoleId, setSelectedRoleId] = useState<string | null>(null);

  // Scanner & Search UI state
  const [searchQuery, setSearchQuery] = useState('');
  const [selectedBarcode, setSelectedBarcode] = useState<string | null>(null);
  const [deliveringId, setDeliveringId] = useState<string | null>(null);
  const [undoingId, setUndoingId] = useState<string | null>(null);
  const [justDelivered, setJustDelivered] = useState<JustDeliveredState | null>(null);
  const [undoNowMs, setUndoNowMs] = useState(() => Date.now());
  const [extraInfoOpen, setExtraInfoOpen] = useState(false);
  const scanLockRef = useRef(false);
  const [feedbackBanner, setFeedbackBanner] = useState<{
    type: 'success' | 'warning' | 'error';
    text: string;
  } | null>(null);

  // Hydrate theme, admin local flag, and last opened event/token session
  useEffect(() => {
    void testFirestoreConnection();

    const urlEventId = searchParams.get('event')?.trim() ?? '';
    const urlToken = searchParams.get('token')?.trim() ?? '';

    queueMicrotask(() => {
      const savedDark = window.localStorage.getItem(THEME_STORAGE_KEY) === 'true';
      setDarkMode(savedDark);
      document.documentElement.classList.toggle('dark', savedDark);
      setAdminLoggedIn(isAdminSavedLocally());

      if (urlEventId && urlToken) {
        const nextSession: SavedOrganizerSession = { eventId: urlEventId, token: urlToken };
        saveOrganizerSessionLocally(nextSession);
        setSession(nextSession);
      } else {
        const saved = readOrganizerSessionLocally();
        setSession(saved);
      }
      setSessionReady(true);
    });
  }, [searchParams]);

  // Refresh local clock every 15s so scheduled open/close windows apply automatically
  useEffect(() => {
    const timer = setInterval(() => {
      setNowMs(Date.now());
    }, 15000);
    return () => clearInterval(timer);
  }, []);

  // Tick every 250ms while the 10-second cancel-delivery window is open
  useEffect(() => {
    if (!justDelivered) return;
    const interval = setInterval(() => {
      setUndoNowMs(Date.now());
    }, 250);
    return () => clearInterval(interval);
  }, [justDelivered]);

  // Always track which marathon event is currently marked active ("شغال الآن")
  useEffect(() => {
    if (!sessionReady) return;
    const unsub = subscribeActiveEvent((ev) => {
      setActiveEvent(ev);
    });
    return () => unsub();
  }, [sessionReady]);

  // Subscribe to Firebase Firestore for this specific event & organizer token
  const sessionEventId = session?.eventId ?? '';
  const sessionToken = session?.token ?? '';

  useEffect(() => {
    if (!sessionEventId || !sessionToken) return;

    const persistProfileLocally = (org: Organizer) => {
      saveOrganizerSessionLocally({
        eventId: sessionEventId,
        token: sessionToken,
        orgName: org.name,
        whatsappPhone: org.whatsappPhone,
      });
    };

    const unsubEvent = subscribeSingleEvent(sessionEventId, (ev) => {
      setEventData(ev);
      setEventLoaded(true);
    });

    const unsubOrg = subscribeOrganizerByToken(sessionEventId, sessionToken, (org) => {
      setOrganizer(org);
      setOrganizerLoaded(true);
      if (org) persistProfileLocally(org);
    });

    const unsubOrgFallback = subscribeEventOrganizers(sessionEventId, (list) => {
      setAllOrganizers(list);
      const found = list.find((o) => o.magicToken === sessionToken) ?? null;
      if (found) {
        setOrganizer(found);
        setOrganizerLoaded(true);
        persistProfileLocally(found);
      }
    });

    const unsubParticipants = subscribeEventParticipants(
      sessionEventId,
      setParticipants,
      undefined,
      setParticipantPendingWrites
    );

    return () => {
      unsubEvent();
      unsubOrg();
      unsubOrgFallback();
      unsubParticipants();
    };
  }, [sessionEventId, sessionToken]);

  // Trigger full sheet wipe-and-rewrite once offline writes finish syncing back to Firestore
  useEffect(() => {
    if (participantPendingWrites) {
      wasPendingWritesRef.current = true;
      return;
    }
    if (
      wasPendingWritesRef.current &&
      isOnline &&
      eventData?.sheetsWebhookUrl &&
      eventData.sheetsAutoSync !== false &&
      participants.length > 0
    ) {
      wasPendingWritesRef.current = false;
      void postAppsScriptWebhookChunks({
        webhookUrl: eventData.sheetsWebhookUrl,
        event: eventData,
        organizers: allOrganizers.length > 0 ? allOrganizers : organizer ? [organizer] : [],
        participants,
        mode: 'full',
      }).catch(() => {});
    }
  }, [participantPendingWrites, isOnline, eventData, allOrganizers, organizer, participants]);

  // Auto-route organizer into the currently active event ("شغال الآن") whenever it switches
  const activeEventId = activeEvent?.id ?? '';
  const savedOrgName = organizer?.name ?? session?.orgName ?? '';
  const savedOrgPhone = organizer?.whatsappPhone ?? session?.whatsappPhone ?? '';

  useEffect(() => {
    if (!activeEventId || !sessionEventId || activeEventId === sessionEventId) {
      return;
    }

    const unsub = subscribeEventOrganizers(activeEventId, (activeOrgs) => {
      let matchedOrg = activeOrgs.find((o) => o.magicToken === sessionToken);

      if (!matchedOrg && savedOrgPhone) {
        const cleanPhone = normalizeWhatsAppPhone(savedOrgPhone);
        if (cleanPhone) {
          matchedOrg = activeOrgs.find(
            (o) => normalizeWhatsAppPhone(o.whatsappPhone || '') === cleanPhone
          );
        }
      }

      if (!matchedOrg && savedOrgName.trim()) {
        const cleanName = savedOrgName.trim();
        const byName = activeOrgs.filter((o) => o.name.trim() === cleanName);
        if (byName.length === 1) {
          matchedOrg = byName[0];
        }
      }

      if (matchedOrg) {
        const nextSession: SavedOrganizerSession = {
          eventId: activeEventId,
          token: matchedOrg.magicToken,
          orgName: matchedOrg.name,
          whatsappPhone: matchedOrg.whatsappPhone,
        };
        saveOrganizerSessionLocally(nextSession);
        setEventLoaded(false);
        setOrganizerLoaded(false);
        setSelectedRoleId(null);
        setSelectedBarcode(null);
        setFeedbackBanner(null);
        setSearchQuery('');
        setSession(nextSession);
        if (typeof window !== 'undefined' && window.location.search) {
          window.history.replaceState({}, '', '/');
        }
      }
    });

    return () => unsub();
  }, [activeEventId, sessionEventId, sessionToken, savedOrgName, savedOrgPhone]);

  const regState = useMemo(() => {
    if (!eventData) return null;
    return getEventRegistrationState(eventData, nowMs);
  }, [eventData, nowMs]);

  const activeEventRegState = useMemo(() => {
    if (!activeEvent) return null;
    return getEventRegistrationState(activeEvent, nowMs);
  }, [activeEvent, nowMs]);

  const isEventRegOpen = regState ? regState.isOpen : true;
  useEffect(() => {
    if (!isEventRegOpen) {
      void cameraRef.current?.stopCamera();
    }
  }, [isEventRegOpen]);

  const handleSecretAdminTap = useCallback(() => {
    const now = Date.now();
    if (now - lastTapAtRef.current > 2000) {
      tapCountRef.current = 0;
    }
    lastTapAtRef.current = now;
    tapCountRef.current += 1;
    if (tapCountRef.current >= 5) {
      tapCountRef.current = 0;
      router.push('/admin');
    }
  }, [router]);

  const handleSecretLongPressStart = useCallback(() => {
    if (longPressTimerRef.current) clearTimeout(longPressTimerRef.current);
    longPressTimerRef.current = setTimeout(() => {
      router.push('/admin');
    }, 1500);
  }, [router]);

  const handleSecretLongPressEnd = useCallback(() => {
    if (longPressTimerRef.current) {
      clearTimeout(longPressTimerRef.current);
      longPressTimerRef.current = null;
    }
  }, []);

  const handleActivatePastedInvite = (e: React.FormEvent) => {
    e.preventDefault();
    unlockAudio();
    const parsed = parseOrganizerMagicInput(invitePasteInput);
    if (!parsed) {
      setInvitePasteError(
        'لم يتم التعرف على رابط أو كود التفعيل. الصق رابط الدعوة أو رسالة الواتساب كاملة.'
      );
      return;
    }
    setInvitePasteError(null);
    saveOrganizerSessionLocally(parsed);
    setEventLoaded(false);
    setOrganizerLoaded(false);
    setSession(parsed);
    setInvitePasteInput('');
  };

  const assignedDeliverables: DeliverableItem[] = useMemo(() => {
    if (!eventData || !organizer) return [];
    return eventData.deliverableItems.filter((item) =>
      organizer.assignedItems.includes(item.id)
    );
  }, [eventData, organizer]);

  // Active single deliverable based on organizer's chosen task
  const activeRoleItems: DeliverableItem[] = useMemo(() => {
    if (assignedDeliverables.length === 0) return [];
    if (assignedDeliverables.length === 1) return assignedDeliverables;
    if (!selectedRoleId) return [];
    const match = assignedDeliverables.find((i) => i.id === selectedRoleId);
    return match ? [match] : [];
  }, [assignedDeliverables, selectedRoleId]);

  const needsRolePicker = assignedDeliverables.length > 1 && activeRoleItems.length === 0;

  // Chained counters per assigned role (based on prerequisite completions)
  const roleStatsMap = useMemo(() => {
    const map = new Map<
      string,
      {
        deliveredByMe: number;
        totalDelivered: number;
        eligible: number;
        prerequisiteName: string | null;
      }
    >();
    if (!eventData || !organizer) return map;

    for (const item of assignedDeliverables) {
      let deliveredByMe = 0;
      let totalDelivered = 0;
      for (const p of participants) {
        const rec = p.deliveries?.[item.id];
        if (rec?.status === 'delivered') {
          totalDelivered += 1;
          if (rec.deliveredByOrganizerId === organizer.id) {
            deliveredByMe += 1;
          }
        }
      }
      const { eligible, prerequisiteItem } = countEligibleForItem(
        participants,
        item,
        eventData.deliverableItems
      );
      map.set(item.id, {
        deliveredByMe,
        totalDelivered,
        eligible,
        prerequisiteName: prerequisiteItem?.name ?? null,
      });
    }
    return map;
  }, [assignedDeliverables, eventData, organizer, participants]);

  // Header counter: counts strictly against active task's prerequisite
  const headerProgress = useMemo(() => {
    if (!eventData || !organizer) {
      return { count: 0, target: 0, prereqName: null as string | null };
    }
    if (activeRoleItems.length === 1) {
      const stat = roleStatsMap.get(activeRoleItems[0].id);
      if (stat) {
        return {
          count: stat.deliveredByMe,
          target: stat.eligible,
          prereqName: stat.prerequisiteName,
        };
      }
    }
    return {
      count: organizer.deliveredCount,
      target: eventData.totalParticipants || participants.length,
      prereqName: null as string | null,
    };
  }, [activeRoleItems, eventData, organizer, participants.length, roleStatsMap]);

  const selectedParticipant = useMemo(() => {
    if (!selectedBarcode) return null;
    return participants.find((p) => p.barcode === selectedBarcode) ?? null;
  }, [participants, selectedBarcode]);

  const searchResults = useMemo(() => {
    const q = searchQuery.trim();
    if (!q) return [];
    return participants.filter((p) => matchesSearchQuery(p, q)).slice(0, 8);
  }, [participants, searchQuery]);

  const toggleDarkMode = () => {
    const next = !darkMode;
    setDarkMode(next);
    window.localStorage.setItem(THEME_STORAGE_KEY, String(next));
    document.documentElement.classList.toggle('dark', next);
  };

  const syncParticipantSheetsInBackground = useCallback(
    (updatedParticipant: Participant) => {
      if (!isOnline || !eventData?.sheetsWebhookUrl || eventData.sheetsAutoSync === false || !organizer) {
        return;
      }
      const exists = participants.some((p) => p.barcode === updatedParticipant.barcode);
      const fullParticipants = exists
        ? participants.map((p) =>
            p.barcode === updatedParticipant.barcode ? updatedParticipant : p
          )
        : [...participants, updatedParticipant];

      void postAppsScriptWebhookChunks({
        webhookUrl: eventData.sheetsWebhookUrl,
        event: eventData,
        organizers: allOrganizers.length > 0 ? allOrganizers : [organizer],
        participants: fullParticipants,
        mode: 'full',
      }).catch(() => {});
    },
    [allOrganizers, eventData, isOnline, organizer, participants]
  );

  const performDelivery = useCallback(
    async (participant: Participant, item: DeliverableItem) => {
      if (!eventData || !organizer) return;
      setDeliveringId(item.id);
      try {
        const result = await commitAtomicDelivery({
          eventId: eventData.id,
          participant,
          organizer,
          item,
          displayFields: eventData.displayFields,
          nameField: eventData.nameField,
          allItems: eventData.deliverableItems,
          isOnline,
        });

        if (result.ok) {
          playSuccessSound();
          const deliveredOffline = !isOnline || Boolean(result.logEntry.viaOffline);
          const now = Date.now();
          setJustDelivered({
            barcode: participant.barcode,
            itemId: item.id,
            itemName: item.name,
            expiresAt: now + UNDO_WINDOW_MS,
            deliveredAtIso: result.deliveryRecord.deliveredAt,
            viaOffline: deliveredOffline,
          });
          setUndoNowMs(now);

          if (deliveredOffline) {
            setWaitPendingSync(true);
            void waitForFirestorePendingWrites()
              .then(() => setWaitPendingSync(false))
              .catch(() => setWaitPendingSync(false));
          } else {
            syncParticipantSheetsInBackground(result.updatedParticipant);
          }
        } else if (result.reason === 'prerequisite_not_met') {
          playDuplicateAlertSound();
          setFeedbackBanner({
            type: 'warning',
            text: `لا يمكن تسليم "${item.name}" قبل "${result.missingItemName ?? 'الخطوة السابقة'}"`,
          });
        } else if (result.reason === 'already_delivered') {
          playDuplicateAlertSound();
        } else if (result.reason === 'organizer_frozen') {
          playNotFoundSound();
        }
      } finally {
        setDeliveringId(null);
      }
    },
    [
      eventData,
      isOnline,
      organizer,
      playDuplicateAlertSound,
      playNotFoundSound,
      playSuccessSound,
      syncParticipantSheetsInBackground,
    ]
  );

  const handleSelectParticipant = useCallback(
    (participant: Participant) => {
      void cameraRef.current?.stopCamera();
      setSelectedBarcode(participant.barcode);
      setJustDelivered(null);
      setExtraInfoOpen(false);
      setSearchQuery('');
      setFeedbackBanner(null);

      const allItems = eventData?.deliverableItems ?? [];
      const hasBlockOrDuplicate = activeRoleItems.some((item) => {
        const already = participant.deliveries?.[item.id]?.status === 'delivered';
        const missingPrereq = !isPrerequisiteMet(participant, item, allItems);
        return already || missingPrereq;
      });
      if (hasBlockOrDuplicate) {
        playDuplicateAlertSound();
      } else {
        vibrateLight();
      }
    },
    [activeRoleItems, eventData?.deliverableItems, playDuplicateAlertSound, vibrateLight]
  );

  const handleBarcodeScanned = useCallback(
    async (rawCode: string) => {
      if (scanLockRef.current) return;
      scanLockRef.current = true;
      try {
        vibrateLight();
        const normalized = normalizeBarcode(rawCode);
        const match =
          participants.find((p) => p.barcode.toUpperCase() === normalized.toUpperCase()) ??
          participants.find((p) => matchesSearchQuery(p, rawCode));

        if (!match) {
          playNotFoundSound();
          setSelectedBarcode(null);
          setJustDelivered(null);
          setExtraInfoOpen(false);
          setFeedbackBanner({
            type: 'error',
            text: `لم يتم العثور على متسابق بالباركود: ${rawCode}`,
          });
          return;
        }

        setSelectedBarcode(match.barcode);
        setJustDelivered(null);
        setExtraInfoOpen(false);
        setSearchQuery('');
        setFeedbackBanner(null);

        // Auto-deliver immediately if active role item is eligible
        const allItems = eventData?.deliverableItems ?? [];
        const targetItem = activeRoleItems[0];
        if (!targetItem) return;

        const alreadyDelivered = match.deliveries?.[targetItem.id]?.status === 'delivered';
        const prereqMet = isPrerequisiteMet(match, targetItem, allItems);

        if (alreadyDelivered || !prereqMet) {
          playDuplicateAlertSound();
          return;
        }

        await performDelivery(match, targetItem);
      } finally {
        setTimeout(() => {
          scanLockRef.current = false;
        }, 450);
      }
    },
    [
      activeRoleItems,
      eventData?.deliverableItems,
      participants,
      performDelivery,
      playDuplicateAlertSound,
      playNotFoundSound,
      vibrateLight,
    ]
  );

  const handleUndoDelivery = async (item: DeliverableItem) => {
    if (!eventData || !organizer || !selectedParticipant) return;
    unlockAudio();
    vibrateLight();
    setUndoingId(item.id);
    try {
      const result = await commitOrganizerUndo({
        eventId: eventData.id,
        participant: selectedParticipant,
        organizer,
        item,
        displayFields: eventData.displayFields,
        nameField: eventData.nameField,
        isOnline,
      });

      if (result.ok) {
        setJustDelivered(null);
        if (!isOnline || result.logEntry.viaOffline) {
          setWaitPendingSync(true);
          void waitForFirestorePendingWrites()
            .then(() => setWaitPendingSync(false))
            .catch(() => setWaitPendingSync(false));
        } else {
          syncParticipantSheetsInBackground(result.updatedParticipant);
        }
        setFeedbackBanner({
          type: 'warning',
          text: `تم إلغاء تسليم "${item.name}"`,
        });
      }
    } finally {
      setUndoingId(null);
    }
  };

  const handleReopenCamera = useCallback(() => {
    unlockAudio();
    vibrateLight();
    setSelectedBarcode(null);
    setJustDelivered(null);
    setExtraInfoOpen(false);
    setFeedbackBanner(null);
    void cameraRef.current?.startCamera();
  }, [unlockAudio, vibrateLight]);

  const handleBackToSearch = useCallback(() => {
    setSelectedBarcode(null);
    setJustDelivered(null);
    setExtraInfoOpen(false);
    setFeedbackBanner(null);
  }, []);

  const handleConfirmDelivery = async (item: DeliverableItem) => {
    if (!selectedParticipant) return;
    unlockAudio();
    setFeedbackBanner(null);
    await performDelivery(selectedParticipant, item);
  };

  const handleSelectRole = useCallback(
    (roleId: string) => {
      unlockAudio();
      vibrateLight();
      setSelectedRoleId(roleId);
      setSelectedBarcode(null);
      setJustDelivered(null);
      setExtraInfoOpen(false);
      setFeedbackBanner(null);
      setSearchQuery('');
    },
    [unlockAudio, vibrateLight]
  );

  const handleReturnToRolePicker = useCallback(() => {
    void cameraRef.current?.stopCamera();
    setSelectedRoleId(null);
    setSelectedBarcode(null);
    setJustDelivered(null);
    setExtraInfoOpen(false);
    setFeedbackBanner(null);
    setSearchQuery('');
  }, []);

  const handleClearSession = () => {
    clearOrganizerSessionLocally();
    setSession(null);
    setEventData(null);
    setOrganizer(null);
    setEventLoaded(false);
    setOrganizerLoaded(false);
    setParticipants([]);
    setSelectedRoleId(null);
    setSelectedBarcode(null);
    setJustDelivered(null);
    setExtraInfoOpen(false);
    setFeedbackBanner(null);
    if (window.location.search) {
      window.history.replaceState({}, '', '/');
    }
  };

  if (!sessionReady) {
    return (
      <div className="min-h-screen flex items-center justify-center bg-slate-50 dark:bg-black">
        <span className="text-sm font-semibold text-slate-600 dark:text-neutral-300">
          جاري التحميل...
        </span>
      </div>
    );
  }

  // Strictly Locked Gate when no magic link has been opened / pasted in this app container
  if (!session) {
    return (
      <div className="min-h-screen bg-slate-50 dark:bg-black flex flex-col justify-between p-4 sm:p-6">
        <header className="max-w-lg w-full mx-auto flex items-center justify-between gap-3 py-2">
          <button
            type="button"
            aria-label="EM QR"
            onClick={handleSecretAdminTap}
            onTouchStart={handleSecretLongPressStart}
            onTouchEnd={handleSecretLongPressEnd}
            onMouseDown={handleSecretLongPressStart}
            onMouseUp={handleSecretLongPressEnd}
            onMouseLeave={handleSecretLongPressEnd}
            className="select-none text-right cursor-default"
          >
            <BrandLogo size={40} showSubtitle />
          </button>
          <div className="flex items-center gap-2">
            <PWAInstallButton compact />
            {adminLoggedIn && (
              <Link
                href="/admin"
                className="inline-flex items-center gap-1.5 rounded-xl bg-slate-900 dark:bg-white text-white dark:text-black px-3.5 py-2 text-xs font-bold min-h-[42px]"
              >
                <Shield className="w-3.5 h-3.5" />
                <span>لوحة الإدارة</span>
              </Link>
            )}
            <button
              type="button"
              onClick={toggleDarkMode}
              aria-label="تبديل تباين الشمس"
              className="p-2.5 rounded-xl border border-slate-200 dark:border-neutral-800 bg-white dark:bg-neutral-950 text-slate-800 dark:text-white min-h-[44px] min-w-[44px] flex items-center justify-center"
            >
              {darkMode ? <Sun className="w-5 h-5 text-amber-400" /> : <Moon className="w-5 h-5" />}
            </button>
          </div>
        </header>

        <main className="max-w-lg w-full mx-auto my-auto py-6">
          <div className="rounded-3xl border border-slate-200 dark:border-neutral-800 bg-white dark:bg-neutral-950 p-6 sm:p-8 shadow-sm text-center space-y-5">
            <div>
              <div className="flex justify-center mb-4">
                <BrandLogo size={64} showText={false} />
              </div>
              <h1 className="text-2xl font-bold text-slate-900 dark:text-white">
                EM QR — دخول المنظمين
              </h1>
              <p className="mt-1 text-xs font-semibold text-emerald-700 dark:text-emerald-400" dir="ltr">
                Egyptian Marathon QR
              </p>
              <p className="mt-2.5 text-sm text-slate-600 dark:text-neutral-300 leading-relaxed">
                افتح الرابط المرسل لك على واتساب، أو الصق الرابط / كود التفعيل هنا إذا قمت بتثبيت التطبيق على هاتفك.
              </p>
              {activeEvent && activeEventRegState && (
                <div
                  className={`mt-3 rounded-xl border px-3.5 py-2 text-xs font-bold ${
                    activeEventRegState.isOpen
                      ? 'border-emerald-200 dark:border-emerald-900 bg-emerald-50/70 dark:bg-emerald-950/30 text-emerald-800 dark:text-emerald-300'
                      : 'border-amber-200 dark:border-amber-900 bg-amber-50/70 dark:bg-amber-950/30 text-amber-800 dark:text-amber-300'
                  }`}
                >
                  الإيفنت الشغال الآن: {activeEvent.name} · {activeEventRegState.label}
                </div>
              )}
            </div>

            {/* Paste WhatsApp link or activation code inside standalone installed PWA */}
            <form onSubmit={handleActivatePastedInvite} className="space-y-2.5 text-right">
              <label
                htmlFor="paste-invite-input"
                className="block text-xs font-bold text-slate-700 dark:text-neutral-300"
              >
                تفعيل سريع داخل التطبيق (الصق الرابط أو رسالة الواتساب):
              </label>
              <div className="flex flex-col sm:flex-row gap-2 min-w-0">
                <input
                  id="paste-invite-input"
                  type="text"
                  dir="ltr"
                  value={invitePasteInput}
                  onChange={(e) => {
                    setInvitePasteInput(e.target.value);
                    setInvitePasteError(null);
                  }}
                  placeholder="https://.../?event=...&token=..."
                  className="flex-1 min-w-0 w-full rounded-xl border border-slate-300 dark:border-neutral-700 bg-slate-50 dark:bg-black px-3.5 py-2.5 text-xs sm:text-sm font-ascii-mono text-slate-900 dark:text-white min-h-[46px]"
                />
                <button
                  type="submit"
                  className="rounded-xl bg-emerald-600 hover:bg-emerald-700 text-white font-bold px-5 py-2.5 text-sm min-h-[46px] whitespace-nowrap"
                >
                  تفعيل الدخول
                </button>
              </div>
              {invitePasteError && (
                <p className="text-xs font-semibold text-red-600">{invitePasteError}</p>
              )}
            </form>

            <div className="rounded-2xl border border-emerald-200 dark:border-emerald-900 bg-emerald-50/70 dark:bg-emerald-950/40 p-4 text-right flex items-start gap-3">
              <Smartphone className="w-5 h-5 text-emerald-700 dark:text-emerald-400 shrink-0 mt-0.5" />
              <div className="text-xs sm:text-sm text-emerald-950 dark:text-emerald-200 leading-relaxed">
                <strong>حفظ تلقائي لآخر إيفنت:</strong> بمجرد تفعيل الرابط، يُحفظ الإيفنت وتفاصيل بوثك تلقائياً على هاتفك للعمل فوراً حتى عند انقطاع الإنترنت.
              </div>
            </div>
          </div>
        </main>

        <footer
          onClick={handleSecretAdminTap}
          className="max-w-lg w-full mx-auto text-center text-xs text-slate-500 dark:text-neutral-500 py-2 select-none"
        >
          مقيد بروابط الدعوة المعتمدة
        </footer>
      </div>
    );
  }

  // Loading Firebase state for this saved session
  if (!eventLoaded || !organizerLoaded) {
    return (
      <div className="min-h-screen flex items-center justify-center bg-slate-50 dark:bg-black">
        <div className="text-sm font-semibold text-slate-600 dark:text-neutral-300">
          جاري تحميل بيانات الإيفنت من Firebase...
        </div>
      </div>
    );
  }

  // Kill-Switch, Deleted Event, or Invalid Token Lock Screen
  if (!eventData || !organizer || !organizer.isActive) {
    const isFrozen = Boolean(organizer && !organizer.isActive);
    return (
      <div className="min-h-screen flex items-center justify-center bg-red-950 text-white p-6">
        <div className="max-w-md w-full rounded-3xl border border-red-700 bg-black/70 p-8 text-center shadow-2xl">
          <ShieldAlert className="w-16 h-16 text-red-400 mx-auto mb-4" />
          <h1 className="text-2xl font-bold leading-snug">
            {isFrozen
              ? '⛔ تم إيقاف هذا الرابط من قِبل الإدارة'
              : '⛔ رابط الدخول غير صالح أو تم حذف الإيفنت'}
          </h1>
          <p className="mt-3 text-sm text-red-200 leading-relaxed">
            {isFrozen
              ? 'تم تجميد صلاحيات هذا المنظم مؤقتاً من لوحة تحكم الإدارة. يرجى مراجعة المشرف لإعادة التفعيل.'
              : 'يرجى طلب رابط محدث للإيفنت الحالي من مدير السباق عبر واتساب.'}
          </p>
          <div className="mt-6 flex flex-col gap-3">
            <button
              type="button"
              onClick={handleClearSession}
              className="w-full rounded-xl bg-white text-slate-900 font-bold py-3 px-4 min-h-[48px] hover:bg-slate-100"
            >
              مسح الجلسة المحفوظة من الهاتف
            </button>
            {adminLoggedIn && (
              <Link
                href="/admin"
                className="text-xs text-red-200 underline underline-offset-4 py-2"
              >
                لوحة الإدارة
              </Link>
            )}
          </div>
        </div>
      </div>
    );
  }

  // Event Registration Schedule / Closed Gate
  if (regState && !regState.isOpen) {
    const isScheduledWaiting = regState.reason === 'not_opened_yet';
    const isEnded = regState.reason === 'ended';
    const switchedNotice =
      regState.reason === 'inactive' && activeEvent && activeEvent.id !== eventData.id;

    return (
      <div
        data-testid="event-closed-gate"
        className="min-h-screen bg-slate-50 dark:bg-black flex flex-col justify-between p-4 sm:p-6"
      >
        <header className="max-w-lg w-full mx-auto flex items-center justify-between gap-3 py-2">
          <button
            type="button"
            aria-label="EM QR"
            onClick={handleSecretAdminTap}
            onTouchStart={handleSecretLongPressStart}
            onTouchEnd={handleSecretLongPressEnd}
            onMouseDown={handleSecretLongPressStart}
            onMouseUp={handleSecretLongPressEnd}
            onMouseLeave={handleSecretLongPressEnd}
            className="select-none text-right cursor-default"
          >
            <BrandLogo size={40} showSubtitle />
          </button>
          <div className="flex items-center gap-2">
            {adminLoggedIn && (
              <Link
                href="/admin"
                className="inline-flex items-center gap-1.5 rounded-xl bg-slate-900 dark:bg-white text-white dark:text-black px-3.5 py-2 text-xs font-bold min-h-[42px]"
              >
                <Shield className="w-3.5 h-3.5" />
                <span>لوحة الإدارة</span>
              </Link>
            )}
            <button
              type="button"
              onClick={toggleDarkMode}
              aria-label="تبديل تباين الشمس"
              className="p-2.5 rounded-xl border border-slate-200 dark:border-neutral-800 bg-white dark:bg-neutral-950 text-slate-800 dark:text-white min-h-[44px] min-w-[44px] flex items-center justify-center"
            >
              {darkMode ? <Sun className="w-5 h-5 text-amber-400" /> : <Moon className="w-5 h-5" />}
            </button>
          </div>
        </header>

        <main className="max-w-lg w-full mx-auto my-auto py-6">
          <div className="rounded-3xl border border-slate-200 dark:border-neutral-800 bg-white dark:bg-neutral-950 p-6 sm:p-8 shadow-sm text-center space-y-5">
            <div
              className={`w-16 h-16 rounded-2xl flex items-center justify-center mx-auto ${
                isScheduledWaiting
                  ? 'bg-amber-100 dark:bg-amber-950/60 text-amber-700 dark:text-amber-400'
                  : 'bg-red-100 dark:bg-red-950/60 text-red-700 dark:text-red-400'
              }`}
            >
              {isScheduledWaiting ? <Clock className="w-8 h-8" /> : <Lock className="w-8 h-8" />}
            </div>

            <div className="space-y-2">
              <div className="text-xs font-bold text-emerald-700 dark:text-emerald-400">
                {eventData.name} · {organizer.name}
              </div>
              <h1 className="text-2xl font-bold text-slate-900 dark:text-white leading-snug">
                {isEnded ? 'تم إغلاق التسجيل' : 'لم يفتح التسجيل بعد'}
              </h1>
              <p className="text-sm text-slate-600 dark:text-neutral-300 leading-relaxed">
                {isScheduledWaiting
                  ? 'تسجيل هذا الإيفنت لم يفتح بعد حسب الموعد المحدد من الإدارة، وستفتح شاشة المسح تلقائياً بمجرد بدء الموعد.'
                  : isEnded
                  ? 'انتهى الوقت المحدد لاستقبال وتسليم المتسابقين في هذا الإيفنت.'
                  : switchedNotice
                  ? `الإيفنت الشغال حالياً هو "${activeEvent.name}". إذا لم ينتقل حسابك تلقائياً فاطلب رابط الإيفنت الجديد من المشرف.`
                  : 'التسجيل مغلق مؤقتاً من قِبل الإدارة — لم يفتح التسجيل بعد.'}
              </p>
            </div>

            {(eventData.registrationOpensAt || eventData.registrationClosesAt) && (
              <div className="rounded-2xl border border-slate-200 dark:border-neutral-800 bg-slate-50 dark:bg-black p-4 text-xs sm:text-sm space-y-1.5 text-slate-700 dark:text-neutral-200">
                {eventData.registrationOpensAt && (
                  <div>
                    <span className="font-bold">موعد الفتح: </span>
                    <span>{formatArabicDateTime(eventData.registrationOpensAt)}</span>
                  </div>
                )}
                {eventData.registrationClosesAt && (
                  <div>
                    <span className="font-bold">موعد الإغلاق: </span>
                    <span>{formatArabicDateTime(eventData.registrationClosesAt)}</span>
                  </div>
                )}
              </div>
            )}

            <button
              type="button"
              onClick={handleClearSession}
              className="w-full rounded-xl border border-slate-300 dark:border-neutral-700 bg-slate-50 dark:bg-neutral-900 hover:bg-slate-100 dark:hover:bg-neutral-800 text-slate-800 dark:text-white font-bold py-3 px-4 min-h-[48px] text-sm"
            >
              مسح الجلسة المحفوظة من الهاتف
            </button>
          </div>
        </main>

        <footer
          onClick={handleSecretAdminTap}
          className="max-w-lg w-full mx-auto text-center text-xs text-slate-500 dark:text-neutral-500 py-2 select-none"
        >
          تتحدث الحالة تلقائياً عند فتح التسجيل
        </footer>
      </div>
    );
  }

  return (
    <div className="min-h-screen bg-slate-50 dark:bg-black text-slate-900 dark:text-white flex flex-col">
      {/* Minimal Single-Row Header (<= 56px) */}
      <header className="sticky top-0 z-30 border-b border-slate-200/80 dark:border-neutral-800 bg-white/95 dark:bg-black/95 backdrop-blur-md">
        <div className="max-w-lg mx-auto px-3 h-14 flex items-center justify-between gap-2">
          <div className="flex items-center gap-2 min-w-0">
            {assignedDeliverables.length > 1 && activeRoleItems[0] && !needsRolePicker ? (
              <button
                type="button"
                data-testid="switch-role-back-btn"
                onClick={handleReturnToRolePicker}
                aria-label="رجوع للمهام"
                className="w-10 h-10 rounded-xl bg-slate-100 dark:bg-neutral-900 hover:bg-slate-200 dark:hover:bg-neutral-800 text-slate-800 dark:text-white flex items-center justify-center shrink-0"
              >
                <ArrowRight className="w-5 h-5" />
              </button>
            ) : (
              <BrandLogo size={32} showText={false} />
            )}

            <div className="min-w-0">
              <div className="flex items-center gap-1.5 text-sm font-bold text-slate-900 dark:text-white truncate">
                <button
                  type="button"
                  onClick={handleSecretAdminTap}
                  onTouchStart={handleSecretLongPressStart}
                  onTouchEnd={handleSecretLongPressEnd}
                  onMouseDown={handleSecretLongPressStart}
                  onMouseUp={handleSecretLongPressEnd}
                  onMouseLeave={handleSecretLongPressEnd}
                  className="truncate text-right select-none cursor-default"
                >
                  {activeRoleItems[0]?.name ?? organizer.name}
                </button>
                <span aria-hidden="true" className="text-slate-300 dark:text-neutral-700">·</span>
                <span
                  data-testid="organizer-chained-counter"
                  className="text-xs font-bold text-emerald-700 dark:text-emerald-400 font-mono-num whitespace-nowrap"
                >
                  {headerProgress.count} / {headerProgress.target}
                </span>
              </div>
              {(participantPendingWrites || waitPendingSync || !isOnline) && (
                <div className="flex items-center gap-1.5 text-[11px] text-amber-600 dark:text-amber-400 font-semibold truncate">
                  {!isOnline ? (
                    <>
                      <WifiOff className="w-3 h-3 shrink-0" />
                      <span>أوفلاين</span>
                    </>
                  ) : (
                    <>
                      <Clock className="w-3 h-3 shrink-0" />
                      <span>جاري المزامنة</span>
                    </>
                  )}
                </div>
              )}
            </div>
          </div>

          <div className="flex items-center gap-1.5 shrink-0">
            <span
              title={isOnline ? 'متصل' : 'أوفلاين'}
              className={`w-8 h-8 rounded-lg flex items-center justify-center ${
                isOnline
                  ? 'text-emerald-600 dark:text-emerald-400'
                  : 'text-amber-600 dark:text-amber-400'
              }`}
            >
              {isOnline ? <Wifi className="w-4 h-4" /> : <WifiOff className="w-4 h-4" />}
            </span>
            <PWAInstallButton compact />
            {adminLoggedIn && (
              <Link
                href="/admin"
                className="inline-flex items-center justify-center gap-1 rounded-xl bg-slate-900 dark:bg-white text-white dark:text-black px-2.5 py-1.5 text-xs font-bold min-h-[38px] whitespace-nowrap"
              >
                <Shield className="w-3.5 h-3.5" />
                <span>الإدارة</span>
              </Link>
            )}
            <button
              type="button"
              onClick={toggleDarkMode}
              aria-label="الوضع الليلي"
              className="inline-flex items-center justify-center rounded-xl border border-slate-200 dark:border-neutral-800 bg-white dark:bg-neutral-950 text-slate-800 dark:text-white min-h-[38px] min-w-[38px]"
            >
              {darkMode ? (
                <Sun className="w-4 h-4 text-amber-400" />
              ) : (
                <Moon className="w-4 h-4 text-slate-700" />
              )}
            </button>
          </div>
        </div>
      </header>

      <main className="max-w-lg w-full mx-auto px-3 sm:px-4 pt-5 pb-10 flex-1 flex flex-col">
        {needsRolePicker ? (
          <section
            data-testid="role-picker-screen"
            aria-label="اختيار المهمة"
            className="space-y-4 my-auto py-4"
          >
            <div className="flex items-center justify-between px-1">
              <div className="flex items-center gap-2">
                <ClipboardList className="w-5 h-5 text-emerald-600" />
                <h1 className="text-lg font-bold text-slate-900 dark:text-white">
                  اختر المهمة
                </h1>
              </div>
              <span className="text-xs font-semibold text-slate-500 dark:text-neutral-400 truncate max-w-[160px]">
                {organizer.name}
              </span>
            </div>

            <div className="space-y-2.5">
              {assignedDeliverables.map((role) => {
                const stat = roleStatsMap.get(role.id);
                const total = stat?.eligible ?? 0;
                const done = stat?.totalDelivered ?? 0;

                return (
                  <button
                    key={role.id}
                    type="button"
                    data-testid={`pick-role-${role.id}`}
                    onClick={() => handleSelectRole(role.id)}
                    className="w-full rounded-2xl border border-slate-200 dark:border-neutral-800 hover:border-emerald-500 dark:hover:border-emerald-500 bg-white dark:bg-neutral-950 p-4 text-right transition-all active:scale-[0.99] flex items-center justify-between gap-3 min-h-[72px]"
                  >
                    <div className="min-w-0">
                      <h2 className="text-base sm:text-lg font-bold text-slate-900 dark:text-white truncate">
                        {role.name}
                      </h2>
                      <div className="text-xs font-semibold text-slate-500 dark:text-neutral-400 font-mono-num mt-0.5">
                        {done} / {total}
                        {stat?.prerequisiteName ? ` · بعد ${stat.prerequisiteName}` : ''}
                      </div>
                    </div>
                    <span className="w-10 h-10 rounded-xl bg-emerald-600 text-white flex items-center justify-center shrink-0">
                      <ChevronLeft className="w-5 h-5" />
                    </span>
                  </button>
                );
              })}
            </div>

            <div className="text-center pt-4">
              <button
                type="button"
                onClick={handleClearSession}
                className="text-xs text-slate-400 dark:text-neutral-500 underline underline-offset-4 py-2"
              >
                تسجيل خروج / تغيير الرابط
              </button>
            </div>
          </section>
        ) : (
          <div className="space-y-4 flex-1 flex flex-col">
            {/* Compact Status Notice (only when relevant) */}
            {feedbackBanner && (
              <div
                role="status"
                className={`rounded-2xl px-4 py-3 text-sm font-bold flex items-center justify-between gap-2.5 border ${
                  feedbackBanner.type === 'success'
                    ? 'bg-emerald-50 dark:bg-emerald-950/60 text-emerald-900 dark:text-emerald-200 border-emerald-200 dark:border-emerald-800'
                    : feedbackBanner.type === 'warning'
                    ? 'bg-amber-50 dark:bg-amber-950/60 text-amber-900 dark:text-amber-200 border-amber-200 dark:border-amber-800'
                    : 'bg-red-50 dark:bg-red-950/60 text-red-900 dark:text-red-200 border-red-200 dark:border-red-800'
                }`}
              >
                <div className="flex items-center gap-2 min-w-0">
                  {feedbackBanner.type === 'success' ? (
                    <CheckCircle2 className="w-5 h-5 shrink-0" />
                  ) : (
                    <AlertTriangle className="w-5 h-5 shrink-0" />
                  )}
                  <span className="truncate">{feedbackBanner.text}</span>
                </div>
                <button
                  type="button"
                  aria-label="إغلاق التنبيه"
                  onClick={() => setFeedbackBanner(null)}
                  className="p-1.5 rounded-lg opacity-70 hover:opacity-100 shrink-0"
                >
                  <X className="w-4 h-4" />
                </button>
              </div>
            )}

            {/* Idle Workspace: Clean 2-Element Focus (Large Camera Button + Search Input) — CSS hidden when card is open so cameraRef & videoRef remain mounted for instant Safari-safe restart */}
            <div
              className={
                selectedParticipant
                  ? 'hidden'
                  : 'space-y-4 flex-1 flex flex-col justify-between'
              }
            >
              <div className="space-y-4">
                <BarcodeCamera
                  ref={cameraRef}
                  heroMode
                  onScan={(code) => void handleBarcodeScanned(code)}
                  autoStopOnScan
                  onUserGesture={unlockAudio}
                />

                {/* Search Input */}
                <div className="relative">
                  <Search className="w-5 h-5 text-slate-400 absolute right-4 top-1/2 -translate-y-1/2 pointer-events-none" />
                  <input
                    id="fallback-search-input"
                    data-testid="organizer-search-input"
                    type="search"
                    value={searchQuery}
                    onChange={(e) => setSearchQuery(e.target.value)}
                    placeholder="بحث بالاسم، الباركود، أو رقم الصدر..."
                    className="w-full rounded-2xl border border-slate-200 dark:border-neutral-800 bg-white dark:bg-neutral-950 pr-12 pl-11 py-3.5 text-base text-slate-900 dark:text-white placeholder:text-slate-400 dark:placeholder:text-neutral-500 focus:outline-none focus:ring-2 focus:ring-emerald-600 min-h-[54px] shadow-sm"
                  />
                  {searchQuery && (
                    <button
                      type="button"
                      aria-label="مسح البحث"
                      onClick={() => setSearchQuery('')}
                      className="absolute left-2.5 top-1/2 -translate-y-1/2 p-2 text-slate-400 hover:text-slate-700 dark:hover:text-white"
                    >
                      <X className="w-4 h-4" />
                    </button>
                  )}
                </div>

                {/* Clean Search Results Dropdown */}
                {searchQuery.trim().length > 0 && (
                  <div className="divide-y divide-slate-100 dark:divide-neutral-800 rounded-2xl border border-slate-200 dark:border-neutral-800 bg-white dark:bg-neutral-950 overflow-hidden shadow-sm">
                    {searchResults.length === 0 ? (
                      <div className="p-4 text-center text-sm text-slate-500 dark:text-neutral-400">
                        لا توجد نتائج مطابقة
                      </div>
                    ) : (
                      searchResults.map((p) => {
                        const displayName = extractParticipantDisplayName(
                          p,
                          eventData.displayFields,
                          eventData.nameField
                        );
                        const sizeVal =
                          p.dynamicData['مقاس التيشيرت'] ||
                          p.dynamicData['T-Shirt Size'] ||
                          p.dynamicData['Size'] ||
                          '';
                        const bibVal =
                          p.dynamicData['رقم الصدر'] ||
                          p.dynamicData['Bib Num'] ||
                          p.dynamicData['Bib'] ||
                          '';
                        return (
                          <button
                            key={p.barcode}
                            type="button"
                            onClick={() => {
                              unlockAudio();
                              handleSelectParticipant(p);
                            }}
                            className="w-full text-right px-4 py-3.5 hover:bg-emerald-50 dark:hover:bg-neutral-900 transition-colors flex items-center justify-between gap-3 min-h-[56px]"
                          >
                            <div className="min-w-0 flex-1">
                              <div className="text-sm font-bold text-slate-900 dark:text-white overflow-x-auto whitespace-nowrap">
                                {displayName}
                              </div>
                              <div className="text-xs text-slate-500 dark:text-neutral-400 font-mono-num mt-0.5 overflow-x-auto whitespace-nowrap">
                                <span dir="ltr" className="font-ascii-mono">
                                  {p.barcode}
                                </span>
                                {bibVal ? ` · ${bibVal}` : ''}
                              </div>
                            </div>
                            {sizeVal && (
                              <span className="text-sm font-bold font-ascii-mono text-emerald-700 dark:text-emerald-400 shrink-0">
                                {sizeVal}
                              </span>
                            )}
                          </button>
                        );
                      })
                    )}
                  </div>
                )}
              </div>

              {/* Quiet Footer */}
              <div className="text-center pt-6">
                <button
                  type="button"
                  onClick={handleClearSession}
                  className="text-xs text-slate-400 dark:text-neutral-600 hover:text-slate-600 dark:hover:text-neutral-400 py-2"
                >
                  تغيير الرابط
                </button>
              </div>
            </div>

            {/* Post-Scan / Post-Search Clean Participant Card */}
            <AnimatePresence mode="wait">
              {selectedParticipant &&
                (() => {
                  const { displayName, primaryFields, extraFields } =
                    partitionParticipantDisplayFields(selectedParticipant, eventData);
                  const targetItem = activeRoleItems[0];

                  return (
                    <motion.div
                      key={selectedParticipant.barcode}
                      initial={{ opacity: 0, y: 8 }}
                      animate={{ opacity: 1, y: 0 }}
                      exit={{ opacity: 0, y: -6 }}
                      transition={{ duration: 0.15 }}
                      data-testid="participant-full-card"
                      className="min-w-0 space-y-4"
                    >
                      <div className="rounded-3xl border border-slate-200 dark:border-neutral-800 bg-white dark:bg-neutral-950 p-4 sm:p-5 shadow-sm space-y-4 min-w-0 overflow-hidden">
                        {/* Runner Name + Quiet Barcode */}
                        <div className="flex items-start justify-between gap-3 min-w-0">
                          <div className="min-w-0 flex-1">
                            <h2 className="text-2xl font-bold text-slate-900 dark:text-white leading-tight overflow-x-auto whitespace-nowrap">
                              {displayName}
                            </h2>
                            <div
                              dir="ltr"
                              className="text-xs font-ascii-mono text-slate-500 dark:text-neutral-400 mt-1 text-right"
                            >
                              {selectedParticipant.barcode}
                            </div>
                          </div>
                          <button
                            type="button"
                            onClick={handleBackToSearch}
                            aria-label="إغلاق"
                            className="w-10 h-10 rounded-xl bg-slate-100 dark:bg-neutral-900 text-slate-600 dark:text-neutral-300 hover:bg-slate-200 dark:hover:bg-neutral-800 flex items-center justify-center shrink-0"
                          >
                            <X className="w-5 h-5" />
                          </button>
                        </div>

                        {/* Delivery Status / Auto-Deliver 10s Undo Banner */}
                        {!targetItem ? (
                          <div className="rounded-2xl border border-slate-200 dark:border-neutral-800 p-4 text-sm text-slate-500 dark:text-neutral-400">
                            لم يتم تعيين مهمة لهذا المنظم.
                          </div>
                        ) : (() => {
                          const isThisJustDelivered =
                            justDelivered !== null &&
                            justDelivered.barcode === selectedParticipant.barcode &&
                            justDelivered.itemId === targetItem.id;
                          const remainingMs = isThisJustDelivered
                            ? Math.max(0, justDelivered.expiresAt - undoNowMs)
                            : 0;
                          const remainingSec = Math.ceil(remainingMs / 1000);
                          const canUndoNow = isThisJustDelivered && remainingMs > 0;

                          if (isThisJustDelivered) {
                            return (
                              <div
                                data-testid={`auto-delivered-${targetItem.id}`}
                                className="rounded-2xl border border-emerald-300 dark:border-emerald-700 bg-emerald-50 dark:bg-emerald-950/60 p-3.5 space-y-3"
                              >
                                <div className="flex items-center justify-between gap-2">
                                  <div className="flex items-center gap-2 text-emerald-900 dark:text-emerald-200 font-bold text-base">
                                    <CheckCircle2 className="w-5 h-5 text-emerald-600 dark:text-emerald-400 shrink-0" />
                                    <span>
                                      {justDelivered.viaOffline
                                        ? `تم تسليم ${targetItem.name} (أوفلاين)`
                                        : `تم تسليم ${targetItem.name}`}
                                    </span>
                                  </div>
                                  {canUndoNow && (
                                    <span className="text-xs font-bold font-mono-num text-emerald-700 dark:text-emerald-300 whitespace-nowrap">
                                      {remainingSec} ث
                                    </span>
                                  )}
                                </div>

                                {canUndoNow && (
                                  <button
                                    type="button"
                                    data-testid="cancel-delivery-btn"
                                    disabled={undoingId === targetItem.id}
                                    onClick={() => void handleUndoDelivery(targetItem)}
                                    className="w-full rounded-xl border border-red-300 dark:border-red-700 bg-white dark:bg-neutral-900 hover:bg-red-50 dark:hover:bg-red-950/60 text-red-700 dark:text-red-300 font-bold text-sm py-2.5 px-4 min-h-[46px] flex items-center justify-center gap-2 transition-colors disabled:opacity-50"
                                  >
                                    <RotateCcw className="w-4 h-4 shrink-0" />
                                    <span>
                                      {undoingId === targetItem.id
                                        ? 'جاري الإلغاء...'
                                        : `إلغاء التسليم (${remainingSec})`}
                                    </span>
                                  </button>
                                )}
                              </div>
                            );
                          }

                          const delivered = selectedParticipant.deliveries?.[targetItem.id];
                          if (delivered && delivered.status === 'delivered') {
                            return (
                              <div
                                data-testid={`locked-item-${targetItem.id}`}
                                className="rounded-2xl border-2 border-red-500 dark:border-red-600 bg-red-50 dark:bg-red-950/70 p-3.5 text-red-950 dark:text-red-100"
                              >
                                <div className="flex items-center gap-2 text-base font-bold">
                                  <AlertTriangle className="w-5 h-5 text-red-600 dark:text-red-400 shrink-0" />
                                  <span>تم تسليم {targetItem.name} مسبقاً</span>
                                </div>
                                <div className="mt-1 text-xs font-semibold text-red-800 dark:text-red-200 font-mono-num">
                                  {delivered.deliveredByOrganizerName} ·{' '}
                                  {formatArabicTime(delivered.deliveredAt)}
                                </div>
                              </div>
                            );
                          }

                          const prereqItem = getPrerequisiteItem(
                            targetItem,
                            eventData.deliverableItems
                          );
                          const prereqOk = isPrerequisiteMet(
                            selectedParticipant,
                            targetItem,
                            eventData.deliverableItems
                          );

                          if (prereqItem && !prereqOk) {
                            return (
                              <div
                                data-testid={`prereq-blocked-${targetItem.id}`}
                                className="rounded-2xl border border-amber-400 dark:border-amber-600 bg-amber-50 dark:bg-amber-950/60 p-3.5 text-amber-950 dark:text-amber-100"
                              >
                                <div className="flex items-center gap-2 text-sm font-bold">
                                  <Link2 className="w-4 h-4 text-amber-700 dark:text-amber-400 shrink-0" />
                                  <span>يجب تسليم &quot;{prereqItem.name}&quot; أولاً</span>
                                </div>
                              </div>
                            );
                          }

                          return (
                            <button
                              type="button"
                              disabled={deliveringId === targetItem.id}
                              data-testid={`deliver-btn-${targetItem.id}`}
                              onClick={() => void handleConfirmDelivery(targetItem)}
                              className="w-full rounded-2xl bg-emerald-600 hover:bg-emerald-700 active:scale-[0.99] text-white font-bold text-base py-3.5 px-5 min-h-[54px] flex items-center justify-center gap-2 shadow-sm transition-all disabled:opacity-60"
                            >
                              <ShieldCheck className="w-5 h-5 shrink-0" />
                              <span>
                                {deliveringId === targetItem.id
                                  ? 'جاري التسليم...'
                                  : `تأكيد تسليم ${targetItem.name}`}
                              </span>
                            </button>
                          );
                        })()}

                        {/* Basic / Primary Participant Info */}
                        {primaryFields.length > 0 && (
                          <div
                            data-testid="primary-fields-grid"
                            className="grid grid-cols-2 gap-2.5 pt-1"
                          >
                            {primaryFields.map((entry) => (
                              <div
                                key={entry.key}
                                className={`rounded-2xl p-3 border min-w-0 overflow-hidden ${
                                  entry.isHighlight
                                    ? 'bg-slate-900 dark:bg-neutral-900 text-white border-slate-800 dark:border-neutral-700'
                                    : 'bg-slate-50 dark:bg-black text-slate-900 dark:text-white border-slate-200 dark:border-neutral-800'
                                }`}
                              >
                                <div
                                  className={`text-xs font-semibold overflow-x-auto whitespace-nowrap ${
                                    entry.isHighlight
                                      ? 'text-slate-300 dark:text-neutral-400'
                                      : 'text-slate-500 dark:text-neutral-400'
                                  }`}
                                >
                                  {entry.label}
                                </div>
                                <div
                                  className={`mt-1 font-bold overflow-x-auto whitespace-nowrap ${
                                    entry.isHighlight
                                      ? 'text-xl font-mono-num text-emerald-400'
                                      : 'text-sm font-mono-num'
                                  }`}
                                >
                                  {entry.value}
                                </div>
                              </div>
                            ))}
                          </div>
                        )}

                        {/* Tidy Expandable Extra Info Button & Grid */}
                        {extraFields.length > 0 && (
                          <div className="pt-1 space-y-2.5">
                            <button
                              type="button"
                              data-testid="toggle-extra-info-btn"
                              onClick={() => setExtraInfoOpen((prev) => !prev)}
                              className="w-full rounded-xl border border-slate-200 dark:border-neutral-800 bg-slate-50 dark:bg-black hover:bg-slate-100 dark:hover:bg-neutral-900 px-3.5 py-2.5 text-xs font-bold text-slate-700 dark:text-neutral-300 flex items-center justify-between min-h-[44px] transition-colors"
                            >
                              <span>معلومات إضافية ({extraFields.length})</span>
                              <ChevronDown
                                className={`w-4 h-4 transition-transform ${
                                  extraInfoOpen ? 'rotate-180' : ''
                                }`}
                              />
                            </button>

                            {extraInfoOpen && (
                              <div
                                data-testid="extra-fields-grid"
                                className="grid grid-cols-2 gap-2.5"
                              >
                                {extraFields.map((entry) => (
                                  <div
                                    key={entry.key}
                                    className="rounded-xl p-3 border border-slate-200 dark:border-neutral-800 bg-slate-50/70 dark:bg-black min-w-0 overflow-hidden"
                                  >
                                    <div className="text-[11px] font-semibold text-slate-500 dark:text-neutral-400 overflow-x-auto whitespace-nowrap">
                                      {entry.label}
                                    </div>
                                    <div className="mt-0.5 text-sm font-bold font-mono-num text-slate-900 dark:text-white overflow-x-auto whitespace-nowrap">
                                      {entry.value}
                                    </div>
                                  </div>
                                ))}
                              </div>
                            )}
                          </div>
                        )}
                      </div>

                      {/* Fast Bottom Thumb-Zone Action Bar */}
                      <div
                        data-testid="post-scan-top-bar"
                        className="flex items-center gap-2.5"
                      >
                        <button
                          type="button"
                          data-testid="reopen-camera-btn"
                          onClick={handleReopenCamera}
                          className="flex-1 inline-flex items-center justify-center gap-2 rounded-2xl bg-emerald-600 hover:bg-emerald-700 active:scale-[0.985] text-white font-bold text-base py-3.5 px-5 min-h-[54px] shadow-sm transition-all"
                        >
                          <Camera className="w-5 h-5 shrink-0" />
                          <span>فتح الكاميرا للمتسابق التالي</span>
                        </button>
                        <button
                          type="button"
                          data-testid="back-to-search-btn"
                          onClick={handleBackToSearch}
                          aria-label="رجوع للبحث"
                          className="inline-flex items-center justify-center gap-1.5 rounded-2xl border border-slate-200 dark:border-neutral-800 bg-white dark:bg-neutral-950 hover:bg-slate-100 dark:hover:bg-neutral-900 text-slate-800 dark:text-neutral-100 font-bold text-sm py-3.5 px-4 min-h-[54px] shrink-0"
                        >
                          <Search className="w-4 h-4 shrink-0" />
                          <span>بحث</span>
                        </button>
                      </div>
                    </motion.div>
                  );
                })()}
            </AnimatePresence>
          </div>
        )}
      </main>
    </div>
  );
};
